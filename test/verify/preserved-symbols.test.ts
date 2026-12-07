import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import { join } from 'node:path';
import { registerExtractor } from '../../src/compat/extractor-registry.js';
import { nodeHints } from '../../src/compat/language-hints.js';
import type { ApiSurface } from '../../src/compat/types.js';
import { parseSpec } from '../../src/parser/parse.js';
import { countPreservedSymbols, preservationScore, symbolCount } from '../../src/verify/preserved-symbols.js';
import { runCompatCheck } from '../../src/verify/run-compat-check.js';
import { summarizeCompatCheck } from '../../src/verify/write-diagnostics.js';

// Follow-up of #818 and #821. `verify` printed `compat: 100% (0/0 symbols
// preserved)` for an SDK with no change, and `compat: 0% (0/2 symbols
// preserved)` for an SDK that lost one type of four. The two numbers came
// from the count of the changes. Now they count symbols of the baseline: the
// ones that the check compares, and the ones of them that the SDK preserves.

const LANG = 'pets-g15-count';
const extract = vi.fn<(sdkPath: string) => Promise<ApiSurface>>();
registerExtractor({
  language: LANG,
  hints: nodeHints,
  extract,
  extractSnapshot: async () => {
    throw new Error('not used');
  },
});

type Fields = Record<string, string | { type: string; optional: boolean }>;
const iface = (name: string, fields: Fields = { id: 'string' }) => ({
  name,
  fields: Object.fromEntries(
    Object.entries(fields).map(([field, value]) => [
      field,
      typeof value === 'string' ? { name: field, type: value, optional: false } : { name: field, ...value },
    ]),
  ),
  extends: [],
});
const method = (name: string, ...params: [string, string][]) => ({
  name,
  params: params.map(([param, type]) => ({ name: param, type, optional: false })),
  returnType: 'void',
  async: true,
});
const cls = (name: string, ...methods: ReturnType<typeof method>[]) => ({
  name,
  methods: Object.fromEntries(methods.map((m) => [m.name, [m]])),
  properties: {},
  constructorParams: [],
});
const enumOf = (name: string, ...values: string[]) => ({
  name,
  members: Object.fromEntries(values.map((v) => [v, v])),
});
const surface = (parts: Partial<ApiSurface>): ApiSurface => ({
  language: LANG,
  extractedFrom: 'sdk',
  extractedAt: '2026-01-01T00:00:00Z',
  classes: {},
  interfaces: {},
  typeAliases: {},
  enums: {},
  exports: {},
  ...parts,
});

/** A baseline with one symbol of each kind: 4 symbols, and 6 members. */
const baseline = (): ApiSurface =>
  surface({
    classes: { Pets: cls('Pets', method('list_pets', ['limit', 'string']), method('get_pet')) },
    interfaces: { Pet: iface('Pet', { id: 'string', name: 'string' }) },
    typeAliases: { PetId: { name: 'PetId', value: 'string' } },
    enums: { PetStatus: enumOf('PetStatus', 'available', 'sold') },
  });

describe('#G15 the count of the baseline symbols that the SDK preserves', () => {
  let tmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(os.tmpdir(), 'oagen-preserved-'));
    extract.mockReset();
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  /** Compare `candidate` with `base`, with no scope. */
  const check = async (candidate: ApiSurface, base: ApiSurface = baseline()) => {
    extract.mockResolvedValue(candidate);
    const result = await runCompatCheck(base, tmp, LANG);
    return {
      symbols: result.symbols,
      changes: result.diff.changes.filter((c) => c.severity !== 'additive').map((c) => `${c.severity} ${c.symbol}`),
      additive: result.diff.summary.additive,
    };
  };
  /** `baseline()` after one edit. */
  const edited = (edit: (sdk: ApiSurface) => void): ApiSurface => {
    const sdk = baseline();
    edit(sdk);
    return sdk;
  };

  describe('symbolCount', () => {
    it('counts the classes, the interfaces, the type aliases and the enums', () => {
      expect(symbolCount(baseline())).toBe(4);
      expect(symbolCount(surface({}))).toBe(0);
    });

    it('does not count a member', () => {
      const many = surface({ interfaces: { Pet: iface('Pet', { a: 'string', b: 'string', c: 'string' }) } });
      expect(symbolCount(many)).toBe(1);
    });

    it('counts a name of two kinds two times', () => {
      expect(symbolCount(surface({ classes: { Pet: cls('Pet') }, interfaces: { Pet: iface('Pet') } }))).toBe(2);
    });
  });

  describe('runCompatCheck: symbols', () => {
    it('preserves each symbol when the SDK has no change', async () => {
      // Before: `0/0`. The count came from the changes, and there is none.
      expect(await check(baseline())).toEqual({ symbols: { compared: 4, preserved: 4 }, changes: [], additive: 0 });
    });

    it('does not preserve a type that the SDK lost: one symbol, and a change for each member', async () => {
      // Before: `0/3`.
      expect(await check(edited((sdk) => delete sdk.interfaces.Pet))).toEqual({
        symbols: { compared: 4, preserved: 3 },
        changes: ['breaking Pet', 'breaking Pet.id', 'breaking Pet.name'],
        additive: 0,
      });
    });

    it.each([
      ['a field of an interface', (sdk: ApiSurface) => (sdk.interfaces.Pet.fields.id.type = 'number'), 'Pet.id'],
      ['a lost field', (sdk: ApiSurface) => delete sdk.interfaces.Pet.fields.name, 'Pet.name'],
      ['a lost method', (sdk: ApiSurface) => delete sdk.classes.Pets.methods.get_pet, 'Pets.get_pet'],
      ['a lost enum member', (sdk: ApiSurface) => delete sdk.enums.PetStatus.members.sold, 'PetStatus.sold'],
    ])('does not preserve the symbol that holds a changed member: %s', async (_name, edit, member) => {
      const result = await check(edited(edit));
      expect(result.changes).toEqual([`breaking ${member}`]);
      expect(result.symbols).toEqual({ compared: 4, preserved: 3 });
    });

    it('does not preserve a lost type alias and a lost enum', async () => {
      const result = await check(
        edited((sdk) => {
          delete sdk.typeAliases.PetId;
          delete sdk.enums.PetStatus;
        }),
      );
      expect(result.changes).toEqual([
        'breaking PetId',
        'breaking PetStatus',
        'breaking PetStatus.available',
        'breaking PetStatus.sold',
      ]);
      expect(result.symbols).toEqual({ compared: 4, preserved: 2 });
    });

    it('counts a symbol one time when two of its members change', async () => {
      const result = await check(
        edited((sdk) => {
          sdk.interfaces.Pet.fields.id.type = 'number';
          delete sdk.interfaces.Pet.fields.name;
        }),
      );
      expect(result.changes).toEqual(['breaking Pet.id', 'breaking Pet.name']);
      expect(result.symbols).toEqual({ compared: 4, preserved: 3 });
    });

    it('does not preserve a symbol with a soft-risk change', async () => {
      // A renamed parameter is soft-risk for a language that passes an
      // options object.
      const result = await check(edited((sdk) => (sdk.classes.Pets.methods.list_pets[0].params[0].name = 'max')));
      expect(result.changes).toEqual(['soft-risk Pets.list_pets']);
      expect(result.symbols).toEqual({ compared: 4, preserved: 3 });
    });

    it('preserves each symbol when each change is additive', async () => {
      const result = await check(
        edited((sdk) => {
          sdk.interfaces.Toy = iface('Toy');
          sdk.interfaces.Pet.fields.color = { name: 'color', type: 'string', optional: true };
          sdk.classes.Pets.methods.delete_pet = [method('delete_pet')];
          sdk.enums.PetStatus.members.pending = 'pending';
        }),
      );
      expect(result.changes).toEqual([]);
      expect(result.additive).toBe(5);
      expect(result.symbols).toEqual({ compared: 4, preserved: 4 });
    });

    it('preserves no symbol when the SDK is empty', async () => {
      expect((await check(surface({}))).symbols).toEqual({ compared: 4, preserved: 0 });
    });

    it('compares no symbol when the baseline is empty', async () => {
      expect(await check(baseline(), surface({}))).toMatchObject({
        symbols: { compared: 0, preserved: 0 },
        changes: [],
      });
    });

    it('reads the symbol that holds a member from the snapshot, and not from the dots of the name', async () => {
      // A symbol name can hold a dot (an Elixir module). `WorkOS.Pets.list`
      // is a member of `WorkOS.Pets`, and it is not a member of `WorkOS`.
      const dotted = (): ApiSurface =>
        surface({
          classes: { WorkOS: cls('WorkOS', method('client')), 'WorkOS.Pets': cls('WorkOS.Pets', method('list')) },
        });
      const sdk = dotted();
      delete sdk.classes['WorkOS.Pets'].methods.list;

      const result = await check(sdk, dotted());
      expect(result.changes).toEqual(['breaking WorkOS.Pets.list']);
      expect(result.symbols).toEqual({ compared: 2, preserved: 1 });

      // The symbol itself, named with a dot.
      const lost = dotted();
      delete lost.classes['WorkOS.Pets'];
      expect((await check(lost, dotted())).symbols).toEqual({ compared: 2, preserved: 1 });
    });

    it('does not preserve the type that gets a required field that its callers must now give', async () => {
      // The change names `CreatePet.name`, a member that only the SDK has.
      const base = (): ApiSurface =>
        surface({
          classes: { Pets: cls('Pets', method('create_pet', ['body', 'CreatePet'])) },
          interfaces: { CreatePet: iface('CreatePet', { id: 'string' }), Pet: iface('Pet') },
        });
      const sdk = base();
      sdk.interfaces.CreatePet.fields.name = { name: 'name', type: 'string', optional: false };

      const result = await check(sdk, base());
      expect(result.changes).toEqual(['breaking CreatePet.name']);
      expect(result.symbols).toEqual({ compared: 3, preserved: 2 });
    });

    it('counts two baseline symbols of one name together', async () => {
      // A change names a symbol by its name only.
      const base = (): ApiSurface =>
        surface({ classes: { Pet: cls('Pet') }, interfaces: { Pet: iface('Pet'), Toy: iface('Toy') } });
      const sdk = base();
      delete sdk.interfaces.Pet.fields.id;

      const result = await check(sdk, base());
      expect(result.changes).toEqual(['breaking Pet.id']);
      expect(result.symbols).toEqual({ compared: 3, preserved: 1 });
    });

    it('does not count an approval: the SDK still has the change', async () => {
      extract.mockResolvedValue(edited((sdk) => delete sdk.typeAliases.PetId));
      const result = await runCompatCheck(baseline(), tmp, LANG, undefined, undefined, undefined, undefined, {
        failOn: 'breaking',
        allow: [{ symbol: 'PetId', category: 'symbol_removed', reason: 'The change is made on purpose.' }],
      });
      expect(result.passed).toBe(true);
      expect(result.approved.map((c) => c.symbol)).toEqual(['PetId']);
      expect(result.symbols).toEqual({ compared: 4, preserved: 3 });
    });

    it('does not count the fail level: a change that does not fail the run is still a change', async () => {
      extract.mockResolvedValue(edited((sdk) => delete sdk.typeAliases.PetId));
      const result = await runCompatCheck(baseline(), tmp, LANG, undefined, undefined, undefined, undefined, {
        failOn: 'none',
        allow: [],
      });
      expect(result.passed).toBe(true);
      expect(result.symbols).toEqual({ compared: 4, preserved: 3 });
    });
  });

  describe.each(['3.0.3', '3.1.0'])('runCompatCheck with a scope, OpenAPI %s', (openapi) => {
    const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
    const list = (name: string) => ({
      '200': { description: 'ok', content: { 'application/json': { schema: { type: 'array', items: ref(name) } } } },
    });
    const model = { type: 'object', properties: { id: { type: 'string' } } };
    const parse = () => {
      const file = join(tmp, 'spec.json');
      writeFileSync(
        file,
        JSON.stringify({
          openapi,
          info: { title: 'Repro', version: '1.0.0' },
          paths: {
            '/pets': { get: { operationId: 'listPets', tags: ['Pets'], responses: list('Pet') } },
            '/toys': { get: { operationId: 'listToys', tags: ['Toys'], responses: list('Toy') } },
          },
          components: { schemas: { Pet: model, Toy: model } },
        }),
      );
      return parseSpec(file);
    };
    // The spec derives `Pets`, `Toys`, `Pet` and `Toy`. `Webhooks`, `Session`
    // and `Pet.nickname` are hand-written.
    const live = (): ApiSurface =>
      surface({
        classes: {
          Pets: cls('Pets', method('list_pets')),
          Toys: cls('Toys', method('list_toys')),
          Webhooks: cls('Webhooks', method('verify')),
        },
        interfaces: {
          Pet: iface('Pet', { id: 'string', nickname: 'string' }),
          Toy: iface('Toy'),
          Session: iface('Session'),
        },
      });
    const scoped = async (candidate: ApiSurface) => {
      extract.mockResolvedValue(candidate);
      const result = await runCompatCheck(live(), tmp, LANG, await parse());
      return {
        scoped: result.scopedSymbolCount,
        symbols: result.symbols,
        changes: result.diff.changes.filter((c) => c.severity !== 'additive').map((c) => c.symbol),
      };
    };

    it('compares the symbols in scope, and no other', async () => {
      expect(await scoped(live())).toEqual({ scoped: 4, symbols: { compared: 4, preserved: 4 }, changes: [] });
    });

    it('does not count a lost symbol that is out of scope', async () => {
      const sdk = live();
      delete sdk.classes.Webhooks;
      delete sdk.interfaces.Session;
      delete sdk.interfaces.Pet.fields.nickname;
      expect(await scoped(sdk)).toEqual({ scoped: 4, symbols: { compared: 4, preserved: 4 }, changes: [] });
    });

    it('counts a lost symbol that is in scope', async () => {
      const sdk = live();
      delete sdk.interfaces.Toy;
      delete sdk.classes.Pets.methods.list_pets;
      expect(await scoped(sdk)).toEqual({
        scoped: 4,
        symbols: { compared: 4, preserved: 2 },
        changes: ['Pets.list_pets', 'Toy', 'Toy.id'],
      });
    });

    it('compares each baseline symbol without a scope', async () => {
      const sdk = live();
      delete sdk.classes.Webhooks;
      extract.mockResolvedValue(sdk);
      const result = await runCompatCheck(live(), tmp, LANG);
      expect(result.scopedSymbolCount).toBeUndefined();
      expect(result.symbols).toEqual({ compared: 6, preserved: 5 });
    });
  });

  describe('countPreservedSymbols', () => {
    const snapshot = (symbols: { fqName: string; ownerFqName?: string }[]) =>
      ({ symbols }) as Parameters<typeof countPreservedSymbols>[1]['baseline'];
    const change = (symbol: string, severity: 'breaking' | 'soft-risk' | 'additive') =>
      ({ symbol, severity }) as Parameters<typeof countPreservedSymbols>[2][number];
    const compared = surface({ interfaces: { Pet: iface('Pet'), Toy: iface('Toy') } });
    const snapshots = {
      baseline: snapshot([
        { fqName: 'Pet' },
        { fqName: 'Pet.id', ownerFqName: 'Pet' },
        { fqName: 'Toy' },
        { fqName: 'Toy.id', ownerFqName: 'Toy' },
      ]),
      candidate: snapshot([{ fqName: 'Pet' }, { fqName: 'Pet.tag', ownerFqName: 'Pet' }]),
    };

    it('holds: compared = preserved + the symbols that a change names', () => {
      const cases: [ReturnType<typeof change>[], number][] = [
        [[], 2],
        [[change('Pet', 'additive'), change('Pet.id', 'additive')], 2],
        [[change('Pet.id', 'breaking')], 1],
        [[change('Pet.id', 'soft-risk')], 1],
        [[change('Pet', 'breaking'), change('Pet.id', 'breaking')], 1],
        [[change('Pet.tag', 'breaking')], 1],
        [[change('Pet.id', 'breaking'), change('Toy.id', 'soft-risk')], 0],
      ];
      for (const [changes, preserved] of cases) {
        expect(countPreservedSymbols(compared, snapshots, changes)).toEqual({ compared: 2, preserved });
      }
    });

    it('does not count a change for a symbol that the compared baseline does not hold', () => {
      expect(countPreservedSymbols(compared, snapshots, [change('Other', 'breaking')])).toEqual({
        compared: 2,
        preserved: 2,
      });
      expect(countPreservedSymbols(compared, snapshots, [change('Other.id', 'breaking')])).toEqual({
        compared: 2,
        preserved: 2,
      });
    });
  });

  describe('preservationScore', () => {
    it.each([
      [0, 0, 100],
      [4, 4, 100],
      [0, 4, 0],
      [1, 2, 50],
      [3, 4, 75],
      [20, 22, 91],
      [16, 18, 89],
      // 99.7 is not 100: one symbol is not preserved.
      [299, 300, 99],
      [1999, 2000, 99],
      // 0.3 is not 0: one symbol is preserved.
      [1, 300, 1],
      [1, 2000, 1],
    ])('%i of %i is %i', (preserved, compared, score) => {
      expect(preservationScore({ compared, preserved })).toBe(score);
    });

    it('is 100 only when each compared symbol is preserved, and 0 only when none is', () => {
      for (let compared = 1; compared <= 400; compared++) {
        for (let preserved = 0; preserved <= compared; preserved++) {
          const score = preservationScore({ compared, preserved });
          expect(score === 100).toBe(preserved === compared);
          expect(score === 0).toBe(preserved === 0);
          expect(Number.isInteger(score)).toBe(true);
        }
      }
    });
  });

  describe('summarizeCompatCheck', () => {
    const summarize = async (candidate: ApiSurface, base: ApiSurface = baseline()) => {
      extract.mockResolvedValue(candidate);
      return summarizeCompatCheck(await runCompatCheck(base, tmp, LANG));
    };

    it('counts the symbols of the baseline, and not the changes', async () => {
      // Before: `{ totalBaselineSymbols: 0, preservedSymbols: 0, preservationScore: 100 }`.
      expect(await summarize(baseline())).toEqual({
        totalBaselineSymbols: 4,
        preservedSymbols: 4,
        preservationScore: 100,
        violationsByCategory: {},
        violationsBySeverity: {},
        additions: 0,
        scopedToSpec: false,
      });
    });

    it('keeps the keys of before, and the counts of the changes', async () => {
      // Before: `{ totalBaselineSymbols: 5, preservedSymbols: 2, preservationScore: 40 }`:
      // 3 breaking changes and one additive change, and the additive change
      // was counted two times.
      const sdk = edited((s) => {
        delete s.interfaces.Pet;
        s.interfaces.Toy = iface('Toy', {});
      });
      expect(await summarize(sdk)).toEqual({
        totalBaselineSymbols: 4,
        preservedSymbols: 3,
        preservationScore: 75,
        violationsByCategory: { symbol_removed: 3, symbol_added: 1 },
        violationsBySeverity: { breaking: 3, additive: 1 },
        additions: 1,
        scopedToSpec: false,
      });
    });

    it('gives the score 100 with no compared symbol, as before', async () => {
      expect(await summarize(baseline(), surface({}))).toMatchObject({
        totalBaselineSymbols: 0,
        preservedSymbols: 0,
        preservationScore: 100,
      });
    });
  });
});
