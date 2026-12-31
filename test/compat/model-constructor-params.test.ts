import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { classifySymbolChanges } from '../../src/compat/classify.js';
import type { ClassifiedChange } from '../../src/compat/classify.js';
import { severityMeetsThreshold } from '../../src/compat/config.js';
import { diffSnapshots } from '../../src/compat/differ.js';
import type { CompatDiffResult } from '../../src/compat/differ.js';
import { registerExtractor } from '../../src/compat/extractor-registry.js';
import { apiSurfaceToSnapshot } from '../../src/compat/ir.js';
import type { CompatSnapshot, CompatSymbol } from '../../src/compat/ir.js';
import {
  applyCompatFailPolicy,
  getDefaultPolicy,
  mergePolicy,
  resolveCompatFailPolicy,
  withCompatPolicy,
} from '../../src/compat/policy.js';
import { formatHumanSummary } from '../../src/compat/report.js';
import { COMPAT_SCHEMA_VERSION } from '../../src/compat/schema.js';
import { declaredTypes, inputTypes, isModelConstructor } from '../../src/compat/type-graph.js';
import type { ApiInterface, ApiParam, ApiSurface, Extractor } from '../../src/compat/types.js';
import { dotnetExtractor } from '../../src/compat/extractors/dotnet.js';
import { elixirExtractor } from '../../src/compat/extractors/elixir.js';
import { goExtractor } from '../../src/compat/extractors/go.js';
import { iosExtractor } from '../../src/compat/extractors/ios.js';
import { kotlinExtractor } from '../../src/compat/extractors/kotlin.js';
import { phpExtractor } from '../../src/compat/extractors/php.js';
import { pythonExtractor } from '../../src/compat/extractors/python.js';
import { rubyExtractor } from '../../src/compat/extractors/ruby.js';
import { rustExtractor } from '../../src/compat/extractors/rust.js';
import type { ApiSpec } from '../../src/ir/types.js';
import { runCompatCheck } from '../../src/verify/run-compat-check.js';

/**
 * #897: the Kotlin, Python, Swift and PHP extractors record the constructor
 * of a model (`ApiInterface.constructorParams`), and the compat snapshot did
 * not keep it. A required parameter added to the constructor of a model was
 * one additive `symbol_added` for the new field, and two parameters that
 * changed places were no change, while each call of the constructor written
 * for the old SDK stops compiling or binds another value.
 *
 * The snapshot now has a `constructor` symbol below the model, with the
 * parameters. The differ classifies it as it classifies the constructor of a
 * class, compares it where the two snapshots record it, and reports one
 * change of a member one time.
 */

// ---------------------------------------------------------------------------
// SDKs on disk, through the extractors
// ---------------------------------------------------------------------------

type Files = Record<string, string>;
const roots: string[] = [];

function writeSdk(files: Files): string {
  const root = mkdtempSync(join(tmpdir(), 'oagen-897-'));
  roots.push(root);
  for (const [path, source] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), source);
  }
  return root;
}

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

type Language = 'kotlin' | 'python' | 'ios' | 'php';
const LANGUAGES: Language[] = ['kotlin', 'python', 'ios', 'php'];
const EXTRACTORS: Record<Language, Extractor> = {
  kotlin: kotlinExtractor,
  python: pythonExtractor,
  ios: iosExtractor,
  php: phpExtractor,
};

/** A parameter of a model's constructor, and the field that it sets. */
interface Param {
  name: string;
  /** Whether the parameter has a default value. */
  optional?: boolean;
  /** `text` (the default), `number`, `map`, or the name of a model of the SDK. */
  type?: string;
  /** Kotlin only: the `@JsonProperty` name of the property. */
  wire?: string;
  /** Kotlin only: a nullable type. A nullable parameter without a default is still required. */
  nullable?: boolean;
}

const p = (name: string, options: Omit<Param, 'name'> = {}): Param => ({ name, ...options });
const optional = (name: string, options: Omit<Param, 'name' | 'optional'> = {}): Param =>
  p(name, { ...options, optional: true });

/** The type text and the default value text of a plain type, for each language. */
const PLAIN: Record<Language, Record<string, [type: string, fallback: string]>> = {
  kotlin: { text: ['String', '""'], number: ['Int', '0'], map: ['Map<String, String>', 'emptyMap()'] },
  python: { text: ['str', '""'], number: ['int', '0'], map: ['dict[str, str]', 'None'] },
  ios: { text: ['String', '""'], number: ['Int', '0'], map: ['[String: String]', '[:]'] },
  php: { text: ['string', "''"], number: ['int', '0'], map: ['array', '[]'] },
};

/** The type text and the default value text of a parameter. A model is nullable when it is optional. */
function typed(language: Language, param: Param): { type: string; fallback: string } {
  const plain = PLAIN[language][param.type ?? 'text'];
  if (plain) {
    const [type, fallback] = plain;
    return { type: param.nullable ? `${type}?` : type, fallback };
  }
  const model = param.type!;
  if (!param.optional) return { type: model, fallback: '' };
  switch (language) {
    case 'kotlin':
      return { type: `${model}?`, fallback: 'null' };
    case 'python':
      return { type: `${model} | None`, fallback: 'None' };
    case 'ios':
      return { type: `${model}?`, fallback: 'nil' };
    case 'php':
      return { type: `?${model}`, fallback: 'null' };
  }
}

/** What the SDK declares beside its models. */
interface Client {
  /** A method of a client class takes this model. */
  takes?: string;
  /** A method of a client class returns this model. */
  returns?: string;
}

const MODEL: Record<Language, (name: string, params: Param[]) => string> = {
  kotlin: (name, params) =>
    `data class ${name}(\n${params
      .map((param) => {
        const { type, fallback } = typed('kotlin', param);
        const wire = param.wire ? `@JsonProperty("${param.wire}") ` : '';
        return `    ${wire}val ${param.name}: ${type}${param.optional ? ` = ${fallback}` : ''}`;
      })
      .join(',\n')}\n)\n`,
  python: (name, params) =>
    `@dataclass\nclass ${name}:\n${params
      .map((param) => {
        const { type, fallback } = typed('python', param);
        return `    ${param.name}: ${type}${param.optional ? ` = ${fallback}` : ''}\n`;
      })
      .join('')}`,
  ios: (name, params) =>
    `public struct ${name}: Codable, Sendable {\n${params
      .map((param) => `    public let ${param.name}: ${typed('ios', param).type}\n`)
      .join('')}\n    public init(${params
      .map((param) => {
        const { type, fallback } = typed('ios', param);
        return `${param.name}: ${type}${param.optional ? ` = ${fallback}` : ''}`;
      })
      .join(', ')}) {\n${params.map((param) => `        self.${param.name} = ${param.name}\n`).join('')}    }\n}\n`,
  php: (name, params) =>
    `<?php\n\ndeclare(strict_types=1);\n\nnamespace Acme;\n\nfinal class ${name}\n{\n    public function __construct(\n${params
      .map((param) => {
        const { type, fallback } = typed('php', param);
        return `        public readonly ${type} $${param.name}${param.optional ? ` = ${fallback}` : ''},\n`;
      })
      .join('')}    ) {}\n}\n`,
};

/** An SDK with these models, in the order given, and a client class where `client` asks for one. */
function sdk(language: Language, models: Record<string, Param[]>, client: Client = {}): Files {
  const entries = Object.entries(models);
  const taken = client.takes;
  const returned = client.returns;
  switch (language) {
    case 'kotlin': {
      const methods = [
        taken ? `    fun create(value: ${taken}): String {\n        throw NotImplementedError()\n    }\n` : '',
        returned ? `    fun get(id: String): ${returned} {\n        throw NotImplementedError()\n    }\n` : '',
      ].join('');
      return {
        'src/main/kotlin/com/acme/Models.kt': `package com.acme\n\n${entries
          .map(([name, params]) => MODEL.kotlin(name, params))
          .join('\n')}${methods ? `\nclass PetsApi(private val client: Any) {\n${methods}}\n` : ''}`,
      };
    }
    case 'python': {
      const methods = [
        taken ? `    def create(self, value: ${taken}) -> str:\n        raise NotImplementedError\n` : '',
        returned ? `    def get(self, id: str) -> ${returned}:\n        raise NotImplementedError\n` : '',
      ].join('\n');
      return {
        'src/acme/__init__.py': `from .models import *\n${methods ? 'from .client import *\n' : ''}`,
        'src/acme/models.py': `from dataclasses import dataclass\n\n\n${entries
          .map(([name, params]) => MODEL.python(name, params))
          .join('\n\n')}`,
        ...(methods
          ? {
              'src/acme/client.py': `from .models import ${[...new Set([taken, returned].filter(Boolean))].join(', ')}\n\n\nclass PetsClient:\n${methods}`,
            }
          : {}),
      };
    }
    case 'ios': {
      const methods = [
        taken ? `    public func create(value: ${taken}) async throws -> String {\n        fatalError()\n    }\n` : '',
        returned ? `    public func get(id: String) async throws -> ${returned} {\n        fatalError()\n    }\n` : '',
      ].join('\n');
      return {
        'Sources/Acme/Models/Models.swift': `import Foundation\n\n${entries
          .map(([name, params]) => MODEL.ios(name, params))
          .join('\n')}`,
        ...(methods
          ? {
              'Sources/Acme/Resources/Pets.swift': `import Foundation\n\npublic struct Pets: Sendable {\n    let transport: Transport\n\n${methods}}\n`,
            }
          : {}),
      };
    }
    case 'php': {
      const methods = [
        taken
          ? `    public function create(${taken} $value): string\n    {\n        throw new \\RuntimeException('not implemented');\n    }\n`
          : '',
        returned
          ? `    public function get(string $id): ${returned}\n    {\n        throw new \\RuntimeException('not implemented');\n    }\n`
          : '',
      ].join('\n');
      return {
        ...Object.fromEntries(entries.map(([name, params]) => [`lib/${name}.php`, MODEL.php(name, params)])),
        ...(methods
          ? {
              'lib/PetsClient.php': `<?php\n\ndeclare(strict_types=1);\n\nnamespace Acme;\n\nfinal class PetsClient\n{\n${methods}}\n`,
            }
          : {}),
      };
    }
  }
}

/** One extract for each set of files: many cases have one old SDK. */
const surfaces = new Map<string, Promise<ApiSurface>>();
function surfaceOf(language: Language, files: Files): Promise<ApiSurface> {
  const key = `${language}\n${JSON.stringify(files)}`;
  let surface = surfaces.get(key);
  if (!surface) {
    surface = EXTRACTORS[language].extract(writeSdk(files));
    surfaces.set(key, surface);
  }
  return surface;
}

const snapshotOf = async (language: Language, files: Files): Promise<CompatSnapshot> =>
  apiSurfaceToSnapshot(await surfaceOf(language, files));

/** One line for each change, as `oagen compat-diff` classifies it. */
const lines = (diff: CompatDiffResult): string[] =>
  diff.changes.map((change) => `${change.severity} ${change.category} ${change.symbol}`);

const exitCode = (diff: CompatDiffResult): number =>
  diff.changes.some((change) => severityMeetsThreshold(change.severity, 'breaking')) ? 1 : 0;

/** A change of a constructor: its severity, its category, the parameter and the two positions. */
function parameterRow(change: ClassifiedChange): string {
  const names = [change.old.parameter, change.new.parameter].filter((name) => name !== undefined);
  const parameter = names[0] === names[1] ? names[0] : names.join(' → ');
  const moved =
    change.old.position !== undefined || change.new.position !== undefined
      ? ` @${change.old.position ?? ''}→${change.new.position ?? ''}`
      : '';
  return `${change.severity} ${change.category} ${parameter}${moved}`;
}

/** `oagen compat-extract` on the two SDKs, then `oagen compat-diff`. */
async function compatDiff(language: Language, oldFiles: Files, newFiles: Files) {
  const baseline = await snapshotOf(language, oldFiles);
  const candidate = await snapshotOf(language, newFiles);
  const diff = diffSnapshots(baseline, candidate);
  return { baseline, candidate, diff, lines: lines(diff), report: formatHumanSummary(diff), exitCode: exitCode(diff) };
}

/** The two SDKs of a change of `Pet`, with the same client on each side. */
const petDiff = (language: Language, oldParams: Param[], newParams: Param[], client: Client = {}) =>
  compatDiff(language, sdk(language, { Pet: oldParams }, client), sdk(language, { Pet: newParams }, client));

/** A snapshot as one written before a model's constructor carried parameters. */
const writtenBefore = (snapshot: CompatSnapshot): CompatSnapshot => {
  const types = declaredTypes(snapshot);
  return { ...snapshot, symbols: snapshot.symbols.filter((symbol) => !isModelConstructor(symbol, types)) };
};

const constructorOf = (snapshot: CompatSnapshot, model = 'Pet'): CompatSymbol | undefined =>
  snapshot.symbols.find((symbol) => symbol.kind === 'constructor' && symbol.ownerFqName === model);

const ID = p('id');
const NAME = p('name');
const OWNER = p('owner');

// ---------------------------------------------------------------------------
// The issue's SDKs
// ---------------------------------------------------------------------------

describe("#897 the issue's SDKs", () => {
  it('Kotlin: a required parameter between two others is breaking, and compat-diff exits 1', async () => {
    // `data class Pet(val id: String, val name: String)` →
    // `data class Pet(val id: String, val owner: String, val name: String)`.
    const { report, exitCode: exit, baseline } = await petDiff('kotlin', [ID, NAME], [ID, OWNER, NAME]);
    expect(report).toMatchInlineSnapshot(`
      "Compat report:
        1 breaking, 1 soft-risk, 1 additive

        Breaking:
          [parameter_requiredness_increased] Pet.constructor — Required parameter \`owner\` added to \`new Pet\`

        Soft-risk:
          [constructor_reordered_named_friendly] Pet.constructor — Parameter \`name\` reordered on \`new Pet\` (named-friendly language)

        Additive: 1 new symbol(s)"
    `);
    expect(exit).toBe(1);

    // "The constructor parameters of a model are in the snapshot … on a
    // `constructor` symbol under the model, as a class's are."
    expect(constructorOf(baseline)).toMatchInlineSnapshot(`
      {
        "displayName": "new Pet",
        "fqName": "Pet.constructor",
        "id": "ctor:Pet",
        "kind": "constructor",
        "ownerFqName": "Pet",
        "parameters": [
          {
            "hasDefault": false,
            "nullable": false,
            "passing": "named",
            "position": 0,
            "publicName": "id",
            "required": true,
            "sensitivity": {
              "order": false,
              "publicName": true,
              "requiredness": true,
              "type": true,
            },
            "type": {
              "name": "String",
            },
          },
          {
            "hasDefault": false,
            "nullable": false,
            "passing": "named",
            "position": 1,
            "publicName": "name",
            "required": true,
            "sensitivity": {
              "order": false,
              "publicName": true,
              "requiredness": true,
              "type": true,
            },
            "type": {
              "name": "String",
            },
          },
        ],
        "sourceFile": "src/main/kotlin/com/acme/Models.kt",
        "sourceKind": "generated_resource_constructor",
        "stability": "stable",
        "visibility": "public",
      }
    `);
  });

  it('Python: a `@dataclass` with `owner: str` between `id: str` and `name: str` is breaking too', async () => {
    const { lines: reported, exitCode: exit } = await petDiff('python', [ID, NAME], [ID, OWNER, NAME]);
    expect(reported).toEqual([
      'breaking constructor_position_changed_order_sensitive Pet.constructor',
      'breaking parameter_requiredness_increased Pet.constructor',
      'additive symbol_added Pet.owner',
    ]);
    expect(exit).toBe(1);
  });

  it('reports two parameters that changed places', async () => {
    // `data class Pet(val name: String, val id: String)`: no field changed.
    const kotlin = await petDiff('kotlin', [ID, NAME], [NAME, ID]);
    expect(kotlin.diff.changes.map(parameterRow)).toEqual([
      'soft-risk constructor_reordered_named_friendly id @0→1',
      'soft-risk constructor_reordered_named_friendly name @1→0',
    ]);
    expect(kotlin.exitCode).toBe(0);

    const python = await petDiff('python', [ID, NAME], [NAME, ID]);
    expect(python.diff.changes.map(parameterRow)).toEqual([
      'breaking constructor_position_changed_order_sensitive id @0→1',
      'breaking constructor_position_changed_order_sensitive name @1→0',
    ]);
    expect(python.exitCode).toBe(1);
  });

  it.each(LANGUAGES)('%s: an optional parameter added at the end stays additive', async (language) => {
    const { lines: reported, exitCode: exit } = await petDiff(language, [ID, NAME], [ID, NAME, optional('owner')]);
    expect(reported).toEqual([
      'additive parameter_added_optional_terminal Pet.constructor',
      'additive symbol_added Pet.owner',
    ]);
    expect(exit).toBe(0);
  });

  it.each(LANGUAGES)('%s: a required parameter is breaking wherever it is added', async (language) => {
    for (const added of [
      [OWNER, ID, NAME],
      [ID, OWNER, NAME],
      [ID, NAME, OWNER],
    ]) {
      const { diff, exitCode: exit } = await petDiff(language, [ID, NAME], added);
      expect(diff.changes.map(parameterRow)).toContain(
        `breaking parameter_requiredness_increased (absent) → owner @→${added.indexOf(OWNER)}`,
      );
      expect(exit).toBe(1);
    }
  });
});

// ---------------------------------------------------------------------------
// The class twin: a class with the same constructor
// ---------------------------------------------------------------------------

/** Each change of a constructor: its name, the old list and the new list. */
const CHANGES: [string, Param[], Param[]][] = [
  ['required added at the end', [ID, NAME], [ID, NAME, OWNER]],
  ['required added in the middle', [ID, NAME], [ID, OWNER, NAME]],
  ['optional added at the end', [ID, NAME], [ID, NAME, optional('owner')]],
  ['optional added in the middle', [ID, optional('name')], [ID, optional('owner'), optional('name')]],
  ['removed at the end', [ID, NAME], [ID]],
  ['removed at the start', [ID, NAME], [NAME]],
  ['made required', [ID, optional('name')], [ID, NAME]],
  ['made optional', [ID, NAME], [ID, optional('name')]],
  ['two swapped', [ID, NAME], [NAME, ID]],
  ['renamed', [ID, NAME], [ID, p('title')]],
  ['retyped', [ID, NAME], [ID, p('name', { type: 'number' })]],
  ['not changed', [ID, NAME], [ID, NAME]],
];

/** The `constructor` symbol that the bridge writes for a class with the constructor of `Pet`. */
function classTwin(surface: ApiSurface): CompatSymbol {
  const model = surface.interfaces.Pet;
  const snapshot = apiSurfaceToSnapshot({
    ...surface,
    classes: {
      Pet: { name: 'Pet', methods: {}, properties: {}, constructorParams: model.constructorParams! },
    },
    interfaces: {},
    typeAliases: {},
    enums: {},
    exports: {},
  });
  return snapshot.symbols.find((symbol) => symbol.kind === 'constructor')!;
}

describe('#897 the constructor of a model is classified as the constructor of a class', () => {
  it('each change has the category and the severity of the class twin, in each language', async () => {
    // One table for each language, and the languages with one table together.
    const tables = new Map<string, Language[]>();
    for (const language of LANGUAGES) {
      const policy = getDefaultPolicy(language);
      const table: string[] = [];
      for (const [name, oldParams, newParams] of CHANGES) {
        const oldSurface = await surfaceOf(language, sdk(language, { Pet: oldParams }));
        const newSurface = await surfaceOf(language, sdk(language, { Pet: newParams }));
        // The class twin: `diffSnapshots` does not compare the constructor of
        // a class, so the classifier is asked.
        const twin = classifySymbolChanges(classTwin(oldSurface), classTwin(newSurface), policy, language).map(
          parameterRow,
        );
        const diff = diffSnapshots(apiSurfaceToSnapshot(oldSurface), apiSurfaceToSnapshot(newSurface));
        const model = diff.changes.filter((change) => change.symbol === 'Pet.constructor').map(parameterRow);
        const fields = diff.changes.filter((change) => change.symbol !== 'Pet.constructor');
        // The one difference: the field reports a retype, and the constructor
        // does not report it again.
        const retype = twin.filter((line) => line.includes(' parameter_type_narrowed '));
        expect(retype, `${language}: ${name}`).toEqual(
          name === 'retyped' ? ['breaking parameter_type_narrowed name'] : [],
        );
        expect(model, `${language}: ${name}`).toEqual(twin.filter((line) => !retype.includes(line)));
        table.push(`  ${name}:`, ...(model.length > 0 ? model : ['(no change)']).map((line) => `    ${line}`));
        table.push(...lines({ ...diff, changes: fields }).map((line) => `    the fields: ${line}`));
      }
      const text = table.join('\n');
      tables.set(text, [...(tables.get(text) ?? []), language]);
    }
    expect(`\n${[...tables].map(([text, languages]) => `${languages.join(', ')}\n${text}`).join('\n')}\n`)
      .toMatchInlineSnapshot(`
        "
        kotlin
          required added at the end:
            breaking parameter_requiredness_increased (absent) → owner @→2
            the fields: additive symbol_added Pet.owner
          required added in the middle:
            soft-risk constructor_reordered_named_friendly name @1→2
            breaking parameter_requiredness_increased (absent) → owner @→1
            the fields: additive symbol_added Pet.owner
          optional added at the end:
            additive parameter_added_optional_terminal (absent) → owner @→2
            the fields: additive symbol_added Pet.owner
          optional added in the middle:
            soft-risk constructor_reordered_named_friendly name @1→2
            soft-risk parameter_added_non_terminal_optional (absent) → owner @→1
            the fields: additive symbol_added Pet.owner
          removed at the end:
            breaking parameter_removed name → (removed)
            the fields: breaking symbol_removed Pet.name
          removed at the start:
            breaking parameter_removed id → (removed)
            soft-risk constructor_reordered_named_friendly name @1→0
            the fields: breaking symbol_removed Pet.id
          made required:
            breaking parameter_requiredness_increased name
          made optional:
            (no change)
          two swapped:
            soft-risk constructor_reordered_named_friendly id @0→1
            soft-risk constructor_reordered_named_friendly name @1→0
          renamed:
            breaking parameter_renamed name → title
            the fields: breaking symbol_removed Pet.name
            the fields: additive symbol_added Pet.title
          retyped:
            (no change)
            the fields: breaking field_type_changed Pet.name
          not changed:
            (no change)
        python, ios, php
          required added at the end:
            breaking parameter_requiredness_increased (absent) → owner @→2
            the fields: additive symbol_added Pet.owner
          required added in the middle:
            breaking constructor_position_changed_order_sensitive name @1→2
            breaking parameter_requiredness_increased (absent) → owner @→1
            the fields: additive symbol_added Pet.owner
          optional added at the end:
            additive parameter_added_optional_terminal (absent) → owner @→2
            the fields: additive symbol_added Pet.owner
          optional added in the middle:
            breaking constructor_position_changed_order_sensitive name @1→2
            soft-risk parameter_added_non_terminal_optional (absent) → owner @→1
            the fields: additive symbol_added Pet.owner
          removed at the end:
            breaking parameter_removed name → (removed)
            the fields: breaking symbol_removed Pet.name
          removed at the start:
            breaking parameter_removed id → (removed)
            breaking constructor_position_changed_order_sensitive name @1→0
            the fields: breaking symbol_removed Pet.id
          made required:
            breaking parameter_requiredness_increased name
          made optional:
            (no change)
          two swapped:
            breaking constructor_position_changed_order_sensitive id @0→1
            breaking constructor_position_changed_order_sensitive name @1→0
          renamed:
            breaking parameter_renamed name → title
            the fields: breaking symbol_removed Pet.name
            the fields: additive symbol_added Pet.title
          retyped:
            (no change)
            the fields: breaking field_type_changed Pet.name
          not changed:
            (no change)
        "
      `);
  });

  it('follows the policy of the run, as the constructor of a class does', async () => {
    const swapped = async (language: Language, hint: boolean) => {
      const policy = mergePolicy(getDefaultPolicy(language), { constructorOrderMatters: hint });
      const baseline = withCompatPolicy(await snapshotOf(language, sdk(language, { Pet: [ID, NAME] })), policy);
      const candidate = withCompatPolicy(await snapshotOf(language, sdk(language, { Pet: [NAME, ID] })), policy);
      return [...new Set(lines(diffSnapshots(baseline, candidate, policy)))];
    };
    // Kotlin's default is `false`, Python's is `true`.
    expect(await swapped('kotlin', true)).toEqual([
      'breaking constructor_position_changed_order_sensitive Pet.constructor',
    ]);
    expect(await swapped('python', false)).toEqual(['soft-risk constructor_reordered_named_friendly Pet.constructor']);

    const renamed = async (hint: boolean) => {
      const policy = mergePolicy(getDefaultPolicy('php'), { constructorParameterNamesArePublicApi: hint });
      const baseline = withCompatPolicy(await snapshotOf('php', sdk('php', { Pet: [ID, NAME] })), policy);
      const candidate = withCompatPolicy(await snapshotOf('php', sdk('php', { Pet: [ID, p('title')] })), policy);
      return lines(diffSnapshots(baseline, candidate, policy)).filter((line) => line.endsWith('Pet.constructor'));
    };
    expect(await renamed(true)).toEqual(['breaking parameter_renamed Pet.constructor']);
    expect(await renamed(false)).toEqual(['soft-risk parameter_renamed Pet.constructor']);
  });

  it('is approved by the parameter, as a change of a method is', async () => {
    const { diff } = await petDiff('python', [ID, NAME], [ID, NAME, OWNER]);
    const approval = {
      symbol: 'Pet.constructor',
      category: 'parameter_requiredness_increased' as const,
      match: { parameter: 'owner' },
      reason: 'The owner of a pet is required from 2.0.',
    };
    const approved = applyCompatFailPolicy(
      diff.changes,
      resolveCompatFailPolicy({ config: { allow: [approval] } }),
      'python',
    );
    expect(approved.failing).toEqual([]);
    const other = { ...approval, match: { parameter: 'name' } };
    const refused = applyCompatFailPolicy(
      diff.changes,
      resolveCompatFailPolicy({ config: { allow: [other] } }),
      'python',
    );
    expect(refused.failing.map((change) => change.category)).toEqual(['parameter_requiredness_increased']);
  });
});

// ---------------------------------------------------------------------------
// One change of a member is one report
// ---------------------------------------------------------------------------

describe('#897 one change of a member is one report', () => {
  /** The name of the field of `owner` in the snapshot: Kotlin's is the wire name. */
  const WIRED: Record<Language, { owner: Param; field: string }> = {
    kotlin: { owner: p('ownerId', { wire: 'owner_id' }), field: 'owner_id' },
    python: { owner: p('owner_id'), field: 'owner_id' },
    ios: { owner: p('ownerId'), field: 'ownerId' },
    php: { owner: p('ownerId'), field: 'ownerId' },
  };

  describe.each(LANGUAGES)('%s', (language) => {
    const { owner, field } = WIRED[language];
    const moved =
      language === 'kotlin'
        ? 'soft-risk constructor_reordered_named_friendly Pet.constructor'
        : 'breaking constructor_position_changed_order_sensitive Pet.constructor';

    it('a model that a method takes: the row of the field stands, and the constructor adds none for it', async () => {
      // As before the snapshot kept the constructor: one breaking row.
      const atTheEnd = await petDiff(language, [ID, NAME], [ID, NAME, owner], { takes: 'Pet' });
      expect(atTheEnd.lines).toEqual([`breaking field_requiredness_increased Pet.${field}`]);
      // The constructor still reports what the field cannot say: `name` moved.
      const inTheMiddle = await petDiff(language, [ID, NAME], [ID, owner, NAME], { takes: 'Pet' });
      expect(inTheMiddle.lines).toEqual([moved, `breaking field_requiredness_increased Pet.${field}`]);
    });

    it('a model that a method only returns: the constructor reports the required parameter', async () => {
      // No row of the field says that a caller must pass it: a field of a
      // type that no method takes is an additive `symbol_added`.
      const { lines: reported, exitCode: exit } = await petDiff(language, [ID, NAME], [ID, NAME, owner], {
        returns: 'Pet',
      });
      expect(reported).toEqual([
        'breaking parameter_requiredness_increased Pet.constructor',
        `additive symbol_added Pet.${field}`,
      ]);
      expect(exit).toBe(1);
    });

    it('a model that the constructor of a second model takes: one breaking row, not two', async () => {
      const home = { Home: [p('pet', { type: 'Pet' })] };
      const { lines: reported } = await compatDiff(
        language,
        sdk(language, { Pet: [ID, NAME], ...home }),
        sdk(language, { Pet: [ID, NAME, owner], ...home }),
      );
      expect(reported).toEqual([
        'breaking parameter_requiredness_increased Pet.constructor',
        `additive symbol_added Pet.${field}`,
      ]);
    });

    it('a default that is dropped: one breaking row for the model, whoever takes it', async () => {
      const dropped: [Param[], Param[]] = [
        [ID, optional(owner.name, { wire: owner.wire })],
        [ID, owner],
      ];
      // A Swift field is optional by its type, not by a default. Its field
      // was required before, so it has no row, and the constructor reports.
      const taken = await petDiff(language, ...dropped, { takes: 'Pet' });
      expect(taken.lines).toEqual(
        language === 'ios'
          ? ['breaking parameter_requiredness_increased Pet.constructor']
          : [`breaking field_requiredness_increased Pet.${field}`],
      );
      const returned = await petDiff(language, ...dropped, { returns: 'Pet' });
      expect(returned.lines).toEqual(['breaking parameter_requiredness_increased Pet.constructor']);
    });

    it('a retype to a new type with one more optional field stays soft-risk, and compat-diff exits 0', async () => {
      // #751 and #771 expect it of the field. A second, breaking row of the
      // constructor for the same retype would fail the report.
      const failure = language === 'python' ? 'last_failure' : 'lastFailure';
      const wire = language === 'kotlin' ? 'last_failure' : undefined;
      const body = [p('message')];
      const { lines: reported, exitCode: exit } = await compatDiff(
        language,
        sdk(
          language,
          { ErrorBody: body, Pet: [ID, optional(failure, { type: 'ErrorBody', wire })] },
          { returns: 'Pet' },
        ),
        sdk(
          language,
          {
            ErrorBody: body,
            ErrorBodyWithCode: [p('message'), optional('code')],
            Pet: [ID, optional(failure, { type: 'ErrorBodyWithCode', wire })],
          },
          { returns: 'Pet' },
        ),
      );
      // The fields of the new type are in the order of each extractor.
      expect([...reported].sort()).toEqual([
        'additive symbol_added ErrorBodyWithCode',
        'additive symbol_added ErrorBodyWithCode.code',
        'additive symbol_added ErrorBodyWithCode.message',
        `soft-risk field_type_changed Pet.${wire ?? failure}`,
      ]);
      expect(exit).toBe(0);
    });

    it('a field that is removed or renamed: the row of the field and the row of the constructor', async () => {
      // Two facts. The field is gone for the code that reads the model. The
      // parameter is gone for the code that builds it, and the constructor's
      // row says which position the other parameters have now.
      const removed = await petDiff(language, [ID, NAME], [NAME]);
      expect(removed.lines).toEqual([
        'breaking symbol_removed Pet.id',
        'breaking parameter_removed Pet.constructor',
        moved,
      ]);
      const renamed = await petDiff(language, [ID, NAME], [ID, p('title')]);
      expect(renamed.lines).toEqual([
        'breaking symbol_removed Pet.name',
        'breaking parameter_renamed Pet.constructor',
        'additive symbol_added Pet.title',
      ]);
    });
  });

  it('Kotlin: finds the field of a parameter by the `@JsonProperty` name', async () => {
    const owner = p('ownerId', { wire: 'owner_id' });
    const surface = await surfaceOf('kotlin', sdk('kotlin', { Pet: [ID, owner, p('tags', { type: 'map' })] }));
    // `fields` has the wire name. A parameter with a comma in its type is
    // not in `fields`, and has no key to state.
    expect(Object.keys(surface.interfaces.Pet.fields)).toEqual(['id', 'owner_id']);
    expect(surface.interfaces.Pet.constructorParams).toEqual([
      { name: 'id', type: 'String', optional: false, passingStyle: 'named' },
      { name: 'ownerId', type: 'String', optional: false, passingStyle: 'named', wireName: 'owner_id' },
      { name: 'tags', type: 'Map<String, String>', optional: false, passingStyle: 'named' },
    ]);
    const parameters = constructorOf(apiSurfaceToSnapshot(surface))!.parameters!;
    expect(parameters.map((parameter) => [parameter.publicName, parameter.wireName])).toEqual([
      ['id', undefined],
      ['ownerId', 'owner_id'],
      ['tags', undefined],
    ]);

    const retyped = await petDiff('kotlin', [ID, owner], [ID, p('ownerId', { wire: 'owner_id', type: 'number' })]);
    expect(retyped.lines).toEqual(['breaking field_type_changed Pet.owner_id']);
  });

  it('Kotlin: a nullable parameter without a default is one that a caller must pass', async () => {
    // The field is optional (its type is nullable), so no row of the field
    // says it. The constructor does.
    const { lines: reported } = await petDiff('kotlin', [ID, NAME], [ID, NAME, p('note', { nullable: true })], {
      takes: 'Pet',
    });
    expect(reported).toEqual([
      'breaking parameter_requiredness_increased Pet.constructor',
      'additive symbol_added Pet.note',
    ]);
  });

  it('Kotlin: the constructor reports the retype of a parameter that `fields` does not hold', async () => {
    // `Map<String, String>` has a comma: the parameter is in the constructor
    // and not in `fields`, and no row of a field reports its retype.
    const { lines: reported } = await compatDiff(
      'kotlin',
      {
        'src/main/kotlin/com/acme/Models.kt':
          'package com.acme\n\ndata class Pet(val id: String, val tags: Map<String, String>)\n',
      },
      {
        'src/main/kotlin/com/acme/Models.kt':
          'package com.acme\n\ndata class Pet(val id: String, val tags: Map<String, Int>)\n',
      },
    );
    expect(reported).toEqual(['breaking parameter_type_narrowed Pet.constructor']);
  });

  it('Swift: an `init` parameter of another type than its property is reported by the constructor', async () => {
    // The `init` takes a text and makes the `Owner` from it. The release
    // retypes the property to a new type with one more optional field, which
    // is soft-risk for the code that reads `pet.owner`, and it retypes the
    // parameter to `Int`: `Pet(id: "1", owner: "Rex")` no longer compiles.
    const swift = (ownerType: string, parameterType: string, models: string): Files => ({
      'Sources/Acme/Models/Models.swift': `import Foundation

public struct Owner: Codable, Sendable {
    public let name: String
}
${models}
public struct Pet: Codable, Sendable {
    public let id: String
    public let owner: ${ownerType}

    public init(id: String, owner: ${parameterType}) {
        self.id = id
        self.owner = ${ownerType}(name: String(owner))
    }
}
`,
      'Sources/Acme/Resources/Pets.swift': `import Foundation

public struct Pets: Sendable {
    let transport: Transport

    public func get(id: String) async throws -> Pet {
        fatalError()
    }
}
`,
    });
    const withCode = `
public struct OwnerWithCode: Codable, Sendable {
    public let name: String
    public let code: String?
}
`;
    const { lines: reported, exitCode: exit } = await compatDiff(
      'ios',
      swift('Owner', 'String', ''),
      swift('OwnerWithCode', 'Int', withCode),
    );
    expect(reported).toEqual([
      'soft-risk field_type_changed Pet.owner',
      'breaking parameter_type_narrowed Pet.constructor',
      'additive symbol_added OwnerWithCode',
      'additive symbol_added OwnerWithCode.code',
      'additive symbol_added OwnerWithCode.name',
    ]);
    expect(exit).toBe(1);

    // With the parameter of the type of the property, the retype is one fact.
    const together = await compatDiff(
      'ios',
      swift('Owner', 'Owner', ''),
      swift('OwnerWithCode', 'OwnerWithCode', withCode),
    );
    expect(together.lines.filter((line) => line.includes(' Pet.'))).toEqual(['soft-risk field_type_changed Pet.owner']);
    expect(together.exitCode).toBe(0);
  });

  it('Python: an annotation on more than one line is the type of its parameter', async () => {
    // The field keeps the line breaks of the annotation, and the parameter
    // has the type on one line. The two texts are one type.
    const python = (body: string, models: string): Files => ({
      'src/acme/__init__.py': 'from .models import *\nfrom .client import *\n',
      'src/acme/models.py': `from dataclasses import dataclass


@dataclass
class ErrorBody:
    message: str

${models}
@dataclass
class Pet:
    id: str
    last_failure: (
        ${body} | None
    ) = None
`,
      'src/acme/client.py':
        'from .models import Pet\n\n\nclass PetsClient:\n    def get(self, id: str) -> Pet:\n        raise NotImplementedError\n',
    });
    const withCode = '\n@dataclass\nclass ErrorBodyWithCode:\n    message: str\n    code: str = ""\n\n';
    const old = await surfaceOf('python', python('ErrorBody', ''));
    expect(old.interfaces.Pet.fields.last_failure.type).toContain('\n');
    expect(old.interfaces.Pet.constructorParams![1].type).toBe('(ErrorBody | None)');
    const { lines: reported, exitCode: exit } = await compatDiff(
      'python',
      python('ErrorBody', ''),
      python('ErrorBodyWithCode', withCode),
    );
    expect(reported.filter((line) => line.includes(' Pet.'))).toEqual([
      'soft-risk field_type_changed Pet.last_failure',
    ]);
    expect(exit).toBe(0);
  });

  it('keeps the row of the constructor when the field has no row for the same fact', () => {
    // A struct whose `init` takes another type than the property has: the
    // parameter is retyped, and the field is not.
    const symbol = (kind: CompatSymbol['kind'], fqName: string, extra: Partial<CompatSymbol> = {}): CompatSymbol => ({
      id: `${kind}:${fqName}`,
      kind,
      fqName,
      displayName: fqName,
      visibility: 'public',
      stability: 'stable',
      sourceKind: 'generated_resource_constructor',
      ...extra,
    });
    const snapshot = (parameterType: string, fieldType: string): CompatSnapshot => ({
      schemaVersion: COMPAT_SCHEMA_VERSION,
      source: { extractedAt: '2026-01-01T00:00:00.000Z', language: 'ios' },
      policies: getDefaultPolicy('ios'),
      symbols: [
        symbol('alias', 'Pet', { extends: [] }),
        symbol('field', 'Pet.tags', { ownerFqName: 'Pet', typeRef: { name: fieldType }, optional: false }),
        symbol('constructor', 'Pet.constructor', {
          ownerFqName: 'Pet',
          parameters: [
            {
              publicName: 'tags',
              position: 0,
              required: true,
              nullable: false,
              hasDefault: false,
              passing: 'positional',
              type: { name: parameterType },
              sensitivity: { order: true, publicName: true, requiredness: true, type: true },
            },
          ],
        }),
      ],
    });
    const only = (oldSnapshot: CompatSnapshot, newSnapshot: CompatSnapshot) =>
      lines(diffSnapshots(oldSnapshot, newSnapshot));
    expect(only(snapshot('[String]', '[String]'), snapshot('Set<String>', '[String]'))).toEqual([
      'breaking parameter_type_narrowed Pet.constructor',
    ]);
    // The two retyped together: the field reports it.
    expect(only(snapshot('[String]', '[String]'), snapshot('Set<String>', 'Set<String>'))).toEqual([
      'breaking field_type_changed Pet.tags',
    ]);
    // The two retyped, each to another type: two facts. The name of the
    // parameter does not make the retype of the field its own.
    expect(only(snapshot('[String]', '[String]'), snapshot('Set<String>', '[Int]'))).toEqual([
      'breaking field_type_changed Pet.tags',
      'breaking parameter_type_narrowed Pet.constructor',
    ]);
    // The same when only one of the two texts is the text of the field.
    expect(only(snapshot('[String]', '[String]'), snapshot('[Int]', 'Set<String>'))).toHaveLength(2);
    expect(only(snapshot('[String]', 'Set<String>'), snapshot('[Int]', '[Int]'))).toHaveLength(2);
    // A `wireName` that is no text is not a name: the parameter's own is read.
    const odd = snapshot('Set<String>', 'Set<String>');
    for (const wireName of [null, 1, true, [], {}]) {
      (constructorOf(odd)!.parameters![0] as { wireName?: unknown }).wireName = wireName;
      expect(only(snapshot('[String]', '[String]'), odd)).toEqual(['breaking field_type_changed Pet.tags']);
    }
  });
});

// ---------------------------------------------------------------------------
// A model's constructor is no root of the types callers build
// ---------------------------------------------------------------------------

describe('#897 the constructor of a model does not say which types callers build', () => {
  it('is not where `inputTypes` starts, and the constructor of a class still is', async () => {
    const home = { Pet: [ID, NAME], Home: [p('pet', { type: 'Pet' })] };
    const models = await snapshotOf('python', sdk('python', home));
    expect(constructorOf(models, 'Home')!.parameters!.map((parameter) => parameter.type.name)).toEqual(['Pet']);
    expect([...inputTypes(models).keys()]).toEqual([]);

    const taken = await snapshotOf('python', sdk('python', home, { takes: 'Home' }));
    expect(Object.fromEntries(inputTypes(taken))).toEqual({ Home: 'PetsClient.create', Pet: 'PetsClient.create' });
  });

  // Each SDK pair of the cases above, in each place a model can have.
  const PLACES: [string, Client][] = [
    ['no method names the model', {}],
    ['a method returns the model', { returns: 'Pet' }],
    ['a method takes the model', { takes: 'Pet' }],
    ['a method takes and returns the model', { takes: 'Pet', returns: 'Pet' }],
  ];

  it.each(LANGUAGES)('%s: changes no row of a field, of a type or of a method', async (language) => {
    // The rows that are not the constructor's are the rows of the same two
    // SDKs in snapshots without the constructor: what the differ reported
    // before the snapshot kept it.
    let compared = 0;
    for (const [, client] of PLACES) {
      for (const [name, oldParams, newParams] of CHANGES) {
        const baseline = await snapshotOf(language, sdk(language, { Pet: oldParams }, client));
        const candidate = await snapshotOf(language, sdk(language, { Pet: newParams }, client));
        const before = lines(diffSnapshots(writtenBefore(baseline), writtenBefore(candidate)));
        const now = lines(diffSnapshots(baseline, candidate)).filter((line) => !line.endsWith(' Pet.constructor'));
        expect(now, `${name}, ${JSON.stringify(client)}`).toEqual(before);
        compared++;
      }
    }
    expect(compared).toBe(PLACES.length * CHANGES.length);
  });
});

// ---------------------------------------------------------------------------
// A constructor that one of the two snapshots does not record
// ---------------------------------------------------------------------------

describe('#897 a constructor that one snapshot does not record', () => {
  it('keeps the schema version', () => {
    expect(COMPAT_SCHEMA_VERSION).toBe('1');
  });

  it.each(LANGUAGES)('%s: a baseline written before reports nothing new against the same SDK', async (language) => {
    const files = sdk(language, { Pet: [ID, NAME], Home: [p('pet', { type: 'Pet' })] }, { takes: 'Pet' });
    const now = await snapshotOf(language, files);
    const before = writtenBefore(now);
    expect(before.symbols.length).toBe(now.symbols.length - 2);
    expect(lines(diffSnapshots(before, now))).toEqual([]);
    expect(lines(diffSnapshots(now, before))).toEqual([]);
  });

  it.each(LANGUAGES)('%s: against a baseline written before, a change is reported as it was', async (language) => {
    const baseline = writtenBefore(await snapshotOf(language, sdk(language, { Pet: [ID, NAME] })));
    const candidate = await snapshotOf(language, sdk(language, { Pet: [ID, OWNER, NAME] }));
    // No constructor to compare with: the additive row of the field, as
    // before, until the baseline is extracted again.
    expect(lines(diffSnapshots(baseline, candidate))).toEqual(['additive symbol_added Pet.owner']);
  });

  it('reports no constructor as removed when the extractor can no longer read it', async () => {
    // A second decorator can give the class another `__init__`, so the
    // Python extractor records no constructor for it.
    const read = sdk('python', { Pet: [ID, NAME] });
    const unread = {
      ...read,
      'src/acme/models.py': read['src/acme/models.py'].replace('@dataclass\n', '@dataclass\n@frozen\n'),
    };
    expect((await surfaceOf('python', unread)).interfaces.Pet.constructorParams).toBeUndefined();
    expect((await compatDiff('python', read, unread)).lines).toEqual([]);
    expect((await compatDiff('python', unread, read)).lines).toEqual([]);
  });

  it.each(LANGUAGES)('%s: a model that is new or gone has the rows of its type and its fields', async (language) => {
    const one = sdk(language, { Pet: [ID, NAME] });
    const two = sdk(language, { Pet: [ID, NAME], Owner: [p('email')] });
    expect((await compatDiff(language, one, two)).lines).toEqual([
      'additive symbol_added Owner',
      'additive symbol_added Owner.email',
    ]);
    expect((await compatDiff(language, two, one)).lines).toEqual([
      'breaking symbol_removed Owner',
      'breaking symbol_removed Owner.email',
    ]);
  });

  it('still reports the constructor without parameters of a model that has its own', () => {
    // `hasCustomConstructor`: a PHP resource class with a constructor of its
    // own. That symbol has no parameters, and is reported as it was.
    const surface = (model: Partial<ApiInterface>): ApiSurface => ({
      language: 'php',
      extractedFrom: '/sdk',
      extractedAt: '2026-01-01T00:00:00.000Z',
      classes: {},
      interfaces: {
        Pet: { name: 'Pet', fields: { id: { name: 'id', type: 'string', optional: false } }, extends: [], ...model },
      },
      typeAliases: {},
      enums: {},
      exports: {},
    });
    const plain = apiSurfaceToSnapshot(surface({}));
    const custom = apiSurfaceToSnapshot(surface({ hasCustomConstructor: true }));
    expect(constructorOf(custom)).not.toHaveProperty('parameters');
    expect(lines(diffSnapshots(plain, custom))).toEqual(['additive symbol_added Pet.constructor']);
    expect(lines(diffSnapshots(custom, plain))).toEqual(['breaking symbol_removed Pet.constructor']);

    // A model with the two has one symbol, with the parameters.
    const params: ApiParam[] = [{ name: 'id', type: 'string', optional: false, passingStyle: 'named' }];
    const both = apiSurfaceToSnapshot(surface({ hasCustomConstructor: true, constructorParams: params }));
    expect(both.symbols.filter((symbol) => symbol.kind === 'constructor')).toHaveLength(1);
    expect(constructorOf(both)!.parameters).toHaveLength(1);
    // Set against the symbol without parameters, it is neither added nor removed.
    expect(lines(diffSnapshots(custom, both))).toEqual([]);
    expect(lines(diffSnapshots(both, custom))).toEqual([]);

    // A snapshot put together by hand, whose constructor has parameters
    // below a type that it does not declare. The candidate records the
    // parameters, so the two lists are compared, as they were.
    const retyped = apiSurfaceToSnapshot(
      surface({ constructorParams: [{ name: 'id', type: 'int', optional: false, passingStyle: 'named' }] }),
    );
    const withoutItsType = { ...retyped, symbols: retyped.symbols.filter((symbol) => symbol.fqName !== 'Pet') };
    expect(lines(diffSnapshots(both, withoutItsType))).toEqual([
      'breaking symbol_removed Pet',
      'breaking parameter_type_narrowed Pet.constructor',
    ]);
  });
});

// ---------------------------------------------------------------------------
// The bridge
// ---------------------------------------------------------------------------

describe('#897 the bridge from a surface to a snapshot', () => {
  const field = (name: string) => ({ name, type: 'str', optional: false });
  const param = (name: string, extra: Partial<ApiParam> = {}): ApiParam => ({
    name,
    type: 'str',
    optional: false,
    ...extra,
  });
  const surface = (constructorParams?: unknown, language = 'python'): ApiSurface => ({
    language,
    extractedFrom: '/sdk',
    extractedAt: '2026-01-01T00:00:00.000Z',
    classes: {},
    interfaces: {
      Pet: {
        name: 'Pet',
        fields: { id: field('id'), name: field('name') },
        extends: [],
        ...(constructorParams === undefined ? {} : { constructorParams: constructorParams as ApiParam[] }),
      },
    },
    typeAliases: {},
    enums: {},
    exports: {},
  });
  const WITHOUT = JSON.stringify(apiSurfaceToSnapshot(surface()));

  it('writes each parameter with its position, as the constructor of a class has it', () => {
    const snapshot = apiSurfaceToSnapshot(
      surface([param('id'), param('name', { optional: true, passingStyle: 'keyword_or_positional' })]),
    );
    expect(
      constructorOf(snapshot)!.parameters!.map((parameter) => [
        parameter.publicName,
        parameter.position,
        parameter.required,
        parameter.hasDefault,
        parameter.passing,
      ]),
    ).toEqual([
      ['id', 0, true, false, 'keyword'],
      ['name', 1, false, true, 'keyword_or_positional'],
    ]);
    expect(isModelConstructor(constructorOf(snapshot)!, declaredTypes(snapshot))).toBe(true);
  });

  it('writes a constructor that takes nothing, so that its first required parameter is a change', () => {
    const empty = apiSurfaceToSnapshot(surface([]));
    expect(constructorOf(empty)!.parameters).toEqual([]);
    expect(lines(diffSnapshots(empty, apiSurfaceToSnapshot(surface([param('id')]))))).toEqual([
      'breaking parameter_requiredness_increased Pet.constructor',
    ]);
  });

  it.each([[null], [true], [false], [0], [1], ['id'], [{}], [{ length: 1, 0: param('id') }]])(
    'reads `constructorParams: %j` as no record',
    (stated) => {
      expect(JSON.stringify(apiSurfaceToSnapshot(surface(stated)))).toBe(WITHOUT);
    },
  );

  it.each([
    [null],
    [true],
    [1],
    ['id'],
    [[]],
    [{}],
    [{ name: 'id', type: 'str' }],
    [{ name: 'id', type: 'str', optional: 'false' }],
    [{ name: 'id', type: 1, optional: false }],
    [{ name: null, type: 'str', optional: false }],
    [{ type: 'str', optional: false }],
  ])('reads a list with the entry %j as no record: a list with a gap moves each later parameter', (entry) => {
    for (const list of [[entry], [param('id'), entry], [entry, param('name')]]) {
      expect(JSON.stringify(apiSurfaceToSnapshot(surface(list)))).toBe(WITHOUT);
    }
  });

  it('reads a list with an empty slot as no record', () => {
    // A slot that holds nothing is not a parameter, and `every` does not
    // visit it.
    const sparse: ApiParam[] = [];
    sparse[1] = param('name');
    expect(sparse).toHaveLength(2);
    expect(JSON.stringify(apiSurfaceToSnapshot(surface(sparse)))).toBe(WITHOUT);
    const whole = apiSurfaceToSnapshot(surface([param('id'), param('name')]));
    expect(lines(diffSnapshots(whole, apiSurfaceToSnapshot(surface(sparse))))).toEqual([]);
  });

  it.each([[null], [true], [1], [''], [[]], [{}]])('does not write `wireName: %j`', (wireName) => {
    const snapshot = apiSurfaceToSnapshot(surface([{ ...param('id'), wireName } as unknown as ApiParam]));
    expect(constructorOf(snapshot)!.parameters![0]).not.toHaveProperty('wireName');
  });

  it.each<[string, Extractor, string]>([
    ['go', goExtractor, 'sample-sdk-go'],
    ['ruby', rubyExtractor, 'sample-sdk-ruby'],
    ['dotnet', dotnetExtractor, 'sample-sdk-dotnet'],
    ['rust', rustExtractor, 'sample-sdk-rust'],
    ['elixir', elixirExtractor, 'sample-sdk-elixir'],
  ])('%s: an extractor that records no constructor has no such symbol', async (_language, extractor, fixture) => {
    const extracted = await extractor.extract(join(import.meta.dirname, '../fixtures', fixture));
    expect(Object.values(extracted.interfaces).filter((model) => 'constructorParams' in model)).toEqual([]);
    const snapshot = apiSurfaceToSnapshot(extracted);
    const types = declaredTypes(snapshot);
    expect(snapshot.symbols.filter((symbol) => isModelConstructor(symbol, types))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// `oagen verify`
// ---------------------------------------------------------------------------

describe('#897 `oagen verify`', () => {
  beforeAll(() => {
    registerExtractor(phpExtractor);
  });

  const field = (name: string) => ({ name, type: { kind: 'primitive', type: 'string' }, required: true });
  const spec = {
    name: 'Petstore',
    version: '1.0.0',
    baseUrl: 'https://example.com',
    services: [],
    models: [{ name: 'Pet', fields: [field('id'), field('pet_name'), field('owner_id')] }],
    enums: [],
  } as unknown as ApiSpec;

  it('compares the constructor of the baseline surface with the generated SDK', async () => {
    const baseline = await surfaceOf('php', sdk('php', { Pet: [ID, p('petName')] }));
    const generated = writeSdk(sdk('php', { Pet: [ID, p('ownerId'), p('petName')] }));
    const result = await runCompatCheck(baseline, generated, 'php');
    expect(lines(result.diff)).toEqual([
      'breaking constructor_position_changed_order_sensitive Pet.constructor',
      'breaking parameter_requiredness_increased Pet.constructor',
      'additive symbol_added Pet.ownerId',
    ]);
    expect(result.passed).toBe(false);
    // The model is not preserved: a change of its constructor is a change of it.
    expect(result.symbols).toEqual({ compared: 1, preserved: 0 });
  });

  it('compares the whole constructor of a model that the spec derives', async () => {
    // The scope keeps a field of the baseline under the spelling of the spec
    // (`pet_name`), so `petName` is out of the compared fields. The
    // constructor is not cut the same way: the generated SDK has the whole
    // list, and a list without `petName` would report it as added.
    const baseline = await surfaceOf('php', sdk('php', { Pet: [ID, p('petName')] }));
    const same = await runCompatCheck(baseline, writeSdk(sdk('php', { Pet: [ID, p('petName')] })), 'php', spec);
    expect(same.scopedToSpec).toBe(true);
    expect(lines(same.diff)).toEqual(['additive symbol_added Pet.petName']);
    expect(same.passed).toBe(true);

    const added = await runCompatCheck(
      baseline,
      writeSdk(sdk('php', { Pet: [ID, p('petName'), p('ownerId')] })),
      'php',
      spec,
    );
    expect(lines(added.diff)).toEqual([
      'breaking parameter_requiredness_increased Pet.constructor',
      'additive symbol_added Pet.petName',
      'additive symbol_added Pet.ownerId',
    ]);
    expect(added.passed).toBe(false);
  });
});
