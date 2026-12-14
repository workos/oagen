import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ApiInterface, ApiSurface, Extractor } from '../../../src/compat/types.js';
import { iosExtractor } from '../../../src/compat/extractors/ios.js';
import { kotlinExtractor } from '../../../src/compat/extractors/kotlin.js';
import { phpExtractor } from '../../../src/compat/extractors/php.js';
import { pythonExtractor } from '../../../src/compat/extractors/python.js';
import { ConstructorParamsByName, typeOnOneLine } from '../../../src/compat/extractors/shared.js';
import { DATACLASS_INIT_CASES } from './dataclass-init-cases.js';

/**
 * `ApiInterface.constructorParams` is the constructor of a model, in
 * declaration order. An emitter reads it to keep the position of each
 * parameter when a spec adds a property in the middle of a schema: a
 * positional call then keeps its meaning. `fields` cannot give that order. It
 * has sorted keys in Kotlin, Python and Swift, and its Kotlin keys are wire
 * names.
 *
 * The list is the whole constructor, or the key is absent. An emitter puts a
 * parameter that the list does not have after the others, so a list with a gap
 * moves a shipped parameter. Each extractor below thus has tests for the
 * constructor it reads, and for each case where it must not answer.
 */

type Files = Record<string, string>;
const roots: string[] = [];

async function extract(extractor: Extractor, files: Files): Promise<ApiSurface> {
  const root = mkdtempSync(join(tmpdir(), `oagen-constructor-params-${extractor.language}-`));
  roots.push(root);
  for (const [path, source] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), source);
  }
  return extractor.extract(root);
}

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** The constructor as `name`, or `name?` for a parameter with a default. `undefined` when the key is absent. */
function constructorOf(type: ApiInterface | undefined): string[] | undefined {
  expect(type).toBeDefined();
  return type!.constructorParams?.map((param) => `${param.name}${param.optional ? '?' : ''}`);
}

// ---------------------------------------------------------------------------
// Kotlin: the primary constructor of a data class
// ---------------------------------------------------------------------------

describe('kotlin: the primary constructor of a data class', () => {
  const kotlin = (source: string): Files => ({ 'src/main/kotlin/com/acme/Models.kt': `package com.acme\n\n${source}` });

  it('records the parameters in declaration order, with the property names and the defaults', async () => {
    const surface = await extract(
      kotlinExtractor,
      kotlin(`data class Token(
  /** The grant. */
  @JsonProperty("grant_type")
  val grantType: String,

  @JsonProperty("client_id")
  val clientId: String,

  @JsonProperty("issuer")
  val issuer: String?,

  @JsonProperty("unverified_email_domain")
  val unverifiedEmailDomain: String? = null,

  @JsonProperty("audience")
  val audience: String = "api"
)
`),
    );
    const token = surface.interfaces.Token;
    // `fields` has sorted keys, under the wire names.
    expect(Object.keys(token.fields)).toEqual([
      'audience',
      'client_id',
      'grant_type',
      'issuer',
      'unverified_email_domain',
    ]);
    // A nullable parameter without a default is not optional: a caller must pass it.
    expect(token.fields.issuer.optional).toBe(true);
    expect(constructorOf(token)).toEqual(['grantType', 'clientId', 'issuer', 'unverifiedEmailDomain?', 'audience?']);
    // `wireName` is the key of `fields` that holds the field of the
    // parameter, where that key is not the name of the parameter (#897).
    expect(token.constructorParams![0]).toEqual({
      name: 'grantType',
      type: 'String',
      optional: false,
      passingStyle: 'named',
      wireName: 'grant_type',
    });
    expect(token.constructorParams!.map((param) => param.wireName)).toEqual([
      'grant_type',
      'client_id',
      undefined,
      'unverified_email_domain',
      undefined,
    ]);
  });

  it('reads a parameter whose type has a comma', async () => {
    const surface = await extract(
      kotlinExtractor,
      kotlin(`data class Organization(
  @JsonProperty("id")
  val id: String,

  @JsonProperty("metadata")
  val metadata: Map<String, String>,

  @JsonProperty("pairs")
  val pairs: List<Pair<String, String>>? = null,

  @JsonProperty("name")
  val name: String? = null
)
`),
    );
    const organization = surface.interfaces.Organization;
    expect(constructorOf(organization)).toEqual(['id', 'metadata', 'pairs?', 'name?']);
    expect(organization.constructorParams![1].type).toBe('Map<String, String>');
    expect(organization.constructorParams![2].type).toBe('List<Pair<String, String>>?');
    // `fields` did not change. Its pattern does not read such a parameter, and
    // a field that is new in the surface is a change that `compat-diff` reports.
    expect(Object.keys(organization.fields)).toEqual(['id', 'name']);
  });

  it('reads a parameter whose name is in backticks, and records the bare name', async () => {
    const surface = await extract(
      kotlinExtractor,
      kotlin(`data class Session(
  val id: String,
  val \`object\`: String,
  @JsonProperty("in")
  val \`in\`: String? = null
)
`),
    );
    expect(constructorOf(surface.interfaces.Session)).toEqual(['id', 'object', 'in?']);
    // `fields` did not change: its pattern does not read a name in backticks.
    expect(Object.keys(surface.interfaces.Session.fields)).toEqual(['id']);
  });

  it('records a required parameter after a parameter with a default as the class declares it', async () => {
    const surface = await extract(
      kotlinExtractor,
      kotlin(`data class Event(
  val id: String,
  val note: String? = null,
  val tenant: String
)
`),
    );
    expect(constructorOf(surface.interfaces.Event)).toEqual(['id', 'note?', 'tenant']);
  });

  it('has each parameter that fields has, for a class whose parameters the two patterns read', async () => {
    const surface = await extract(
      kotlinExtractor,
      kotlin(`data class Plain(
  @JsonProperty("id")
  val id: String,
  val tags: List<String> = listOf("a, b", "c"),
  private val secret: String? = null
)
`),
    );
    expect(surface.interfaces.Plain.fields).toEqual({
      id: { name: 'id', type: 'String', optional: false },
      secret: { name: 'secret', type: 'String?', optional: true },
      tags: { name: 'tags', type: 'List<String>', optional: true },
    });
    expect(constructorOf(surface.interfaces.Plain)).toEqual(['id', 'tags?', 'secret?']);
  });

  describe('leaves the key out', () => {
    it('when a function type hides the comma after it', async () => {
      // The splitter takes the `>` of `->` for the end of a type argument
      // list, and reads the two parameters as one.
      const surface = await extract(
        kotlinExtractor,
        kotlin(`data class Listener(
  val onDone: (String) -> Unit,
  val name: String
)
`),
      );
      // `fields` is as before: its pattern finds the second parameter only.
      expect(Object.keys(surface.interfaces.Listener.fields)).toEqual(['name']);
      expect(constructorOf(surface.interfaces.Listener)).toBeUndefined();
    });

    it('when a part of the parameter list does not match the pattern', async () => {
      // The splitter does not count braces, so it splits at each comma of the lambda.
      const surface = await extract(
        kotlinExtractor,
        kotlin(`data class Odd(
  val id: String,
  val pick: Picker = Picker { a, b, c -> a },
  val name: String
)
`),
      );
      expect(Object.keys(surface.interfaces.Odd.fields)).toEqual(['id', 'name', 'pick']);
      expect(constructorOf(surface.interfaces.Odd)).toBeUndefined();
    });

    it('when a parenthesis in a string ends the parameter list too soon', async () => {
      const surface = await extract(
        kotlinExtractor,
        kotlin(`data class Label(
  val open: String = ")",
  val name: String
)
`),
      );
      expect(Object.keys(surface.interfaces.Label.fields)).toEqual(['open']);
      expect(constructorOf(surface.interfaces.Label)).toBeUndefined();
    });

    it('when two data classes have the name and their constructors differ', async () => {
      const surface = await extract(kotlinExtractor, {
        'src/main/kotlin/com/acme/Users.kt': `package com.acme

sealed class UserTarget {
  data class ById(
    val userId: String
  ) : UserTarget()
}
`,
        'src/main/kotlin/com/acme/Groups.kt': `package com.acme

sealed class GroupTarget {
  data class ById(
    val groupId: String,
    val strict: Boolean = false
  ) : GroupTarget()
}
`,
      });
      expect(surface.interfaces.ById).toBeDefined();
      expect(constructorOf(surface.interfaces.ById)).toBeUndefined();
    });
  });

  it('keeps the key when two data classes have the name and one constructor', async () => {
    const declaration = (owner: string) => `package com.acme

sealed class ${owner} {
  data class ById(
    val id: String,
    val strict: Boolean = false
  ) : ${owner}()
}
`;
    const surface = await extract(kotlinExtractor, {
      'src/main/kotlin/com/acme/Users.kt': declaration('UserTarget'),
      'src/main/kotlin/com/acme/Groups.kt': declaration('GroupTarget'),
    });
    expect(constructorOf(surface.interfaces.ById)).toEqual(['id', 'strict?']);
  });

  it('gives the same surface on each run', async () => {
    const files = kotlin(`data class Token(
  val b: String,
  val a: Map<String, String>? = null
)
`);
    const first = await extract(kotlinExtractor, files);
    const second = await extract(kotlinExtractor, files);
    expect(JSON.stringify(first.interfaces)).toBe(JSON.stringify(second.interfaces));
  });
});

// ---------------------------------------------------------------------------
// Python: the `__init__` of a dataclass
// ---------------------------------------------------------------------------

describe('python: the __init__ of a dataclass', () => {
  const python = (source: string): Files => ({
    'src/acme/__init__.py': '',
    'src/acme/models.py': `from __future__ import annotations

import dataclasses
from dataclasses import InitVar, KW_ONLY, dataclass, field
from typing import Any, ClassVar, Dict, Generic, Optional, TypeVar

${source}`,
  });

  it('records the fields in declaration order, with the defaults', async () => {
    const surface = await extract(
      pythonExtractor,
      python(`@dataclass(slots=True)
class Token:
    """A token."""

    grant_type: str
    client_id: str
    issuer: Optional[str]
    unverified_email_domain: Optional[str] = None
    additional_properties: Dict[str, Any] = dataclasses.field(default_factory=dict)

    @classmethod
    def from_dict(cls, data: Dict[str, Any]) -> "Token":
        return cls(grant_type=data["grant_type"], client_id=data["client_id"], issuer=data.get("issuer"))
`),
    );
    const token = surface.interfaces.Token;
    expect(Object.keys(token.fields)).toEqual([
      'additional_properties',
      'client_id',
      'grant_type',
      'issuer',
      'unverified_email_domain',
    ]);
    expect(constructorOf(token)).toEqual([
      'grant_type',
      'client_id',
      'issuer',
      'unverified_email_domain?',
      'additional_properties?',
    ]);
    expect(token.constructorParams![2]).toEqual({
      name: 'issuer',
      type: 'Optional[str]',
      optional: false,
      passingStyle: 'keyword_or_positional',
    });
  });

  it('leaves a ClassVar out of the list and keeps an InitVar in it', async () => {
    const surface = await extract(
      pythonExtractor,
      python(`@dataclass
class Token:
    KIND: ClassVar[str] = "token"
    id: str
    seed: InitVar[int]
    name: str = ""
`),
    );
    expect(constructorOf(surface.interfaces.Token)).toEqual(['id', 'seed', 'name?']);
    // `fields` did not change: it has each annotated name of the class body.
    expect(Object.keys(surface.interfaces.Token.fields)).toEqual(['KIND', 'id', 'name', 'seed']);
  });

  it('records a catch-all map at the position that the class declares it in', async () => {
    // An emitter keeps the shipped position of the map, so a field that the
    // schema adds later comes after it. The list must say where the map is.
    const surface = await extract(
      pythonExtractor,
      python(`@dataclass(slots=True)
class Token:
    id: str
    name: Optional[str] = None
    additional_properties: Dict[str, str] = dataclasses.field(default_factory=dict)
    """The entries of the object that no named field holds."""
    region: Optional[str] = None
`),
    );
    expect(constructorOf(surface.interfaces.Token)).toEqual(['id', 'name?', 'additional_properties?', 'region?']);
  });

  it('reads a field whose name is a member of every object', async () => {
    const surface = await extract(
      pythonExtractor,
      python(`@dataclass
class Token:
    toString: str
    constructor: str = ""
    valueOf: str = field(default="")
`),
    );
    expect(constructorOf(surface.interfaces.Token)).toEqual(['toString', 'constructor?', 'valueOf?']);
  });

  describe('leaves the key out', () => {
    const cases: Record<string, string> = {
      'when the class has a base, which can give the first parameters': `@dataclass
class Base:
    kind: str


@dataclass
class Token(Base):
    id: str = ""
    name: str = ""
`,
      'when the class writes its own __init__': `@dataclass
class Token:
    id: str
    name: str = ""

    def __init__(self, name: str, id: str) -> None:
        self.id = id
        self.name = name
`,
      'when the decorator sets init': `@dataclass(init=False)
class Token:
    id: str
    name: str = ""
`,
      'when the decorator sets kw_only': `@dataclass(kw_only=True)
class Token:
    id: str
    name: str = ""
`,
      'when the decorator takes a ** argument': `OPTIONS = {"kw_only": True}


@dataclass(**OPTIONS)
class Token:
    id: str
    name: str = ""
`,
      'when a field is not a parameter': `@dataclass
class Token:
    id: str
    checksum: str = field(init=False, default="")
    name: str = ""
`,
      'when a field takes its argument by keyword only': `@dataclass
class Token:
    id: str
    strict: bool = field(default=False, kw_only=True)
    name: str = ""
`,
      'when a KW_ONLY marker moves the fields after it': `@dataclass
class Token:
    id: str
    _: KW_ONLY
    name: str = ""
`,
    };

    it.each(Object.keys(cases))('%s', async (name) => {
      const surface = await extract(pythonExtractor, python(cases[name]));
      // The fields of the class are in the surface as before.
      expect(Object.keys(surface.interfaces.Token.fields)).toContain('id');
      expect(constructorOf(surface.interfaces.Token)).toBeUndefined();
    });

    it('when two classes of the SDK have the name', async () => {
      const surface = await extract(pythonExtractor, {
        'src/acme/__init__.py': '',
        'src/acme/models.py': `from dataclasses import dataclass


@dataclass
class ListMetadata:
    before: str
    after: str
`,
        'src/acme/pagination.py': `from dataclasses import dataclass


@dataclass
class ListMetadata:
    after: str
    before: str
`,
      });
      expect(Object.keys(surface.interfaces.ListMetadata.fields)).toEqual(['after', 'before']);
      expect(constructorOf(surface.interfaces.ListMetadata)).toBeUndefined();
    });
  });

  it('does not record a constructor for a TypedDict or for a class that is not a dataclass', async () => {
    const surface = await extract(
      pythonExtractor,
      python(`from typing import TypedDict


class Options(TypedDict):
    id: str


class Plain:
    id: str
    name: str = ""
`),
    );
    expect(constructorOf(surface.interfaces.Options)).toBeUndefined();
    expect(constructorOf(surface.interfaces.Plain)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Swift: the memberwise initializer of a model struct
// ---------------------------------------------------------------------------

describe('ios: the memberwise initializer of a model struct', () => {
  const swift = (source: string): Files => ({ 'Sources/Acme/Models.swift': `import Foundation\n\n${source}` });

  it('records the labels in declaration order, with the defaults', async () => {
    const surface = await extract(
      iosExtractor,
      swift(`public struct Token: Codable, Sendable, Equatable {
    public let grantType: String
    public let issuer: String?
    public let clientId: String
    public let audience: [String: String]?

    public init(
        grantType: String,
        clientId: String,
        issuer: String?,
        audience: [String: String]? = nil
    ) {
        self.grantType = grantType
        self.clientId = clientId
        self.issuer = issuer
        self.audience = audience
    }

    private enum CodingKeys: String, CodingKey {
        case grantType = "grant_type"
        case issuer
        case clientId = "client_id"
        case audience
    }
}
`),
    );
    const token = surface.interfaces.Token;
    expect(Object.keys(token.fields)).toEqual(['audience', 'clientId', 'grantType', 'issuer']);
    expect(constructorOf(token)).toEqual(['grantType', 'clientId', 'issuer', 'audience?']);
    // An optional type without a default is not optional: a caller must pass it.
    expect(token.fields.issuer.optional).toBe(true);
    expect(token.constructorParams![2]).toEqual({
      name: 'issuer',
      type: 'String?',
      optional: false,
      passingStyle: 'positional',
    });
  });

  it('takes the initializer of the properties when the struct also has another initializer', async () => {
    const surface = await extract(
      iosExtractor,
      swift(`public struct Token: Codable {
    public let id: String
    public let name: String?

    public init(name: String? = nil, id: String) {
        self.id = id
        self.name = name
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        self.id = try container.decode(String.self)
        self.name = nil
    }
}
`),
    );
    expect(constructorOf(surface.interfaces.Token)).toEqual(['name?', 'id']);
  });

  describe('leaves the key out', () => {
    it('when a closure type hides the comma after it', async () => {
      const surface = await extract(
        iosExtractor,
        swift(`public struct Listener {
    public let onDone: (String) -> Void
    public let name: String

    public init(onDone: @escaping (String) -> Void, name: String) {
        self.onDone = onDone
        self.name = name
    }
}
`),
      );
      expect(Object.keys(surface.interfaces.Listener.fields)).toContain('name');
      expect(constructorOf(surface.interfaces.Listener)).toBeUndefined();
    });

    it('when a parameter does not match the pattern', async () => {
      // The parser does not read a name in backticks.
      const surface = await extract(
        iosExtractor,
        swift(`public struct Rule {
    public let id: String
    public let name: String

    public init(id: String, \`default\`: Bool, name: String) {
        self.id = id
        self.name = name
    }
}
`),
      );
      expect(Object.keys(surface.interfaces.Rule.fields)).toEqual(['id', 'name']);
      expect(constructorOf(surface.interfaces.Rule)).toBeUndefined();
    });

    it('when two public initializers take only properties', async () => {
      const surface = await extract(
        iosExtractor,
        swift(`public struct Token {
    public let id: String
    public let name: String?

    public init(id: String) {
        self.id = id
        self.name = nil
    }

    public init(id: String, name: String?) {
        self.id = id
        self.name = name
    }
}
`),
      );
      expect(constructorOf(surface.interfaces.Token)).toBeUndefined();
    });

    it('when the struct has no public initializer', async () => {
      // The initializer that Swift writes for a struct is internal.
      const surface = await extract(
        iosExtractor,
        swift(`public struct Token {
    public let id: String
    public let name: String?
}
`),
      );
      expect(Object.keys(surface.interfaces.Token.fields)).toEqual(['id', 'name']);
      expect(constructorOf(surface.interfaces.Token)).toBeUndefined();
    });

    it('when two structs of the SDK have the name', async () => {
      const declaration = (owner: string, property: string) => `public enum ${owner} {
    public struct Target {
        public let ${property}: String

        public init(${property}: String) {
            self.${property} = ${property}
        }
    }
}
`;
      const surface = await extract(iosExtractor, {
        'Sources/Acme/Users.swift': declaration('Users', 'userId'),
        'Sources/Acme/Groups.swift': declaration('Groups', 'groupId'),
      });
      expect(surface.interfaces.Target).toBeDefined();
      expect(constructorOf(surface.interfaces.Target)).toBeUndefined();
    });
  });
});

// ---------------------------------------------------------------------------
// PHP: the public `__construct` of a class with promoted properties
// ---------------------------------------------------------------------------

describe('php: the public __construct of a model class', () => {
  const php = (source: string): Files => ({
    'lib/Resource/Models.php': `<?php\n\nnamespace Acme\\Resource;\n\n${source}`,
  });

  it('records the parameters in declaration order, with the defaults', async () => {
    const surface = await extract(
      phpExtractor,
      php(`readonly class Token implements \\JsonSerializable
{
    public function __construct(
        /** The grant. */
        public string $grantType,
        public string $clientId,
        public ?string $issuer,
        public ?string $unverifiedEmailDomain = null,
        /** @var array<string, string>|null */
        public ?array $audience = null,
    ) {
    }
}
`),
    );
    const token = surface.interfaces.Token;
    expect(constructorOf(token)).toEqual(['grantType', 'clientId', 'issuer', 'unverifiedEmailDomain?', 'audience?']);
    expect(token.constructorParams![2]).toEqual({
      name: 'issuer',
      type: '?string',
      optional: false,
      passingStyle: 'named',
    });
    // `fields` keeps the declaration order here, as before.
    expect(Object.keys(token.fields)).toEqual(['grantType', 'clientId', 'issuer', 'unverifiedEmailDomain', 'audience']);
  });

  it('has each parameter, also one that is not a public property', async () => {
    // `fields` has the public properties only, so it cannot give the position
    // of the parameter after `$fetchPage`.
    const surface = await extract(
      phpExtractor,
      php(`class Page
{
    public string $cursor = '';

    public function __construct(
        public array $data,
        private ?\\Closure $fetchPage,
        int $limit,
        public ?string $after = null,
    ) {
    }
}
`),
    );
    const page = surface.interfaces.Page;
    expect(Object.keys(page.fields)).toEqual(['cursor', 'data', 'after']);
    expect(page.fieldOptionalityUnknown).toBe(true);
    expect(constructorOf(page)).toEqual(['data', 'fetchPage', 'limit', 'after?']);
  });

  describe('leaves the key out', () => {
    it('when the constructor has a parameter that the parser does not read', async () => {
      const surface = await extract(
        phpExtractor,
        php(`class Batch
{
    public function __construct(
        public string $id,
        string ...$tags,
    ) {
    }
}
`),
      );
      expect(Object.keys(surface.interfaces.Batch.fields)).toEqual(['id']);
      expect(constructorOf(surface.interfaces.Batch)).toBeUndefined();
    });

    it('when the constructor is not public', async () => {
      const surface = await extract(
        phpExtractor,
        php(`class Token
{
    private function __construct(
        public string $id,
        public ?string $name = null,
    ) {
    }
}
`),
      );
      expect(Object.keys(surface.interfaces.Token.fields)).toEqual(['id', 'name']);
      expect(constructorOf(surface.interfaces.Token)).toBeUndefined();
    });

    it('when the class declares no constructor', async () => {
      // It can inherit one, and the surface does not follow the base.
      const surface = await extract(
        phpExtractor,
        php(`class Token extends BaseToken
{
    public string $id = '';
}
`),
      );
      expect(Object.keys(surface.interfaces.Token.fields)).toEqual(['id']);
      expect(constructorOf(surface.interfaces.Token)).toBeUndefined();
    });

    it('when two classes of the SDK have the name', async () => {
      const declaration = (namespace: string, property: string) => `<?php

namespace Acme\\${namespace};

class Target
{
    public function __construct(
        public string $${property},
    ) {
    }
}
`;
      const surface = await extract(phpExtractor, {
        'lib/Users/Target.php': declaration('Users', 'userId'),
        'lib/Groups/Target.php': declaration('Groups', 'groupId'),
      });
      expect(surface.interfaces.Target).toBeDefined();
      expect(constructorOf(surface.interfaces.Target)).toBeUndefined();
    });
  });
});

// ---------------------------------------------------------------------------
// One name, several declarations
// ---------------------------------------------------------------------------

describe('ConstructorParamsByName', () => {
  const type = (name: string): ApiInterface => ({ name, fields: {}, extends: [] });
  const params = (...names: string[]) => names.map((name) => ({ name, type: 'String', optional: false }));

  it('writes the key for a name with one constructor, and for no other name', () => {
    const stated = new ConstructorParamsByName();
    stated.add('One', params('a', 'b'));
    stated.add('Same', params('a'));
    stated.add('Same', params('a'));
    stated.add('Differ', params('a', 'b'));
    stated.add('Differ', params('b', 'a'));
    stated.add('Gap', params('a'));
    stated.add('Gap', undefined);
    stated.add('GapFirst', undefined);
    stated.add('GapFirst', params('a'));
    stated.add('Unread', undefined);
    stated.add('NotInSurface', params('a'));
    const interfaces = Object.fromEntries(
      ['One', 'Same', 'Differ', 'Gap', 'GapFirst', 'Unread', 'Untouched'].map((name) => [name, type(name)]),
    );
    stated.writeTo(interfaces);
    expect(interfaces.One.constructorParams).toEqual(params('a', 'b'));
    expect(interfaces.Same.constructorParams).toEqual(params('a'));
    for (const name of ['Differ', 'Gap', 'GapFirst', 'Unread', 'Untouched']) {
      expect('constructorParams' in interfaces[name]).toBe(false);
    }
    expect(Object.keys(interfaces)).not.toContain('NotInSurface');
  });

  it('writes an empty list for a constructor that takes no parameter', () => {
    const stated = new ConstructorParamsByName();
    stated.add('Empty', []);
    const interfaces = { Empty: type('Empty') };
    stated.writeTo(interfaces);
    expect(interfaces.Empty.constructorParams).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Python: the names and the values of a dataclass, as Python reads them
// ---------------------------------------------------------------------------

describe('python: a dataclass as Python reads its names and its values', () => {
  // Python decides by the object that a name stands for, and by the arguments
  // of `field(...)`. Each case has the `__init__` that CPython writes for the
  // class, or `undefined` for a class that a reader of the source cannot
  // decide. The extractor gives that list, or it leaves the key out.
  it.each(DATACLASS_INIT_CASES.map((testCase) => [testCase.name, testCase] as const))('%s', async (_name, testCase) => {
    const surface = await extract(pythonExtractor, testCase.files);
    expect(constructorOf(surface.interfaces.Token)).toEqual(testCase.init);
  });

  it('writes a field as required when field(...) gives it no default', async () => {
    const surface = await extract(pythonExtractor, {
      'src/acme/__init__.py': '',
      'src/acme/models.py': `from dataclasses import dataclass, field


@dataclass
class Token:
    id: str = field(repr=False)
    name: str = field(default="")
`,
    });
    expect(surface.interfaces.Token.constructorParams).toEqual([
      { name: 'id', type: 'str', optional: false, passingStyle: 'keyword_or_positional' },
      { name: 'name', type: 'str', optional: true, passingStyle: 'keyword_or_positional' },
    ]);
    // `fields` did not change: it says that the class body gives `id` a value.
    expect(surface.interfaces.Token.fields.id.optional).toBe(true);
  });

  it('leaves a class variable out under a second name of ClassVar, and keeps it in fields', async () => {
    const surface = await extract(pythonExtractor, {
      'src/acme/__init__.py': '',
      'src/acme/models.py': `from dataclasses import dataclass
from typing import ClassVar as CV


@dataclass
class Token:
    kind: CV[str] = "token"
    id: str = ""
`,
    });
    expect(constructorOf(surface.interfaces.Token)).toEqual(['id?']);
    expect(Object.keys(surface.interfaces.Token.fields)).toEqual(['id', 'kind']);
  });

  it('answers for each class of a module by itself', async () => {
    // `Marker` is `ClassVar` under a second name, so the reader does not
    // answer for `Token`. `Grant` does not use the name.
    const surface = await extract(pythonExtractor, {
      'src/acme/__init__.py': '',
      'src/acme/compat.py': 'from typing import ClassVar\n\nMarker = ClassVar\n',
      'src/acme/owners.py': 'class Owner:\n    pass\n',
      'src/acme/inner/__init__.py': '',
      'src/acme/inner/token.py': `from dataclasses import dataclass

from ..compat import Marker
from ..owners import Owner


@dataclass
class Token:
    kind: Marker[str] = "token"
    id: str = ""


@dataclass
class Grant:
    owner: Owner
    id: str = ""
`,
    });
    expect(constructorOf(surface.interfaces.Token)).toBeUndefined();
    expect(constructorOf(surface.interfaces.Grant)).toEqual(['owner', 'id?']);
  });
});

// ---------------------------------------------------------------------------
// PHP: a default value that does not make a parameter optional
// ---------------------------------------------------------------------------

describe('php: a default before a required parameter', () => {
  it('is no optional parameter', async () => {
    // PHP takes a parameter with a default for a required one when a required
    // parameter comes after it: `new Token(name: 'a')` is an ArgumentCountError.
    const surface = await extract(phpExtractor, {
      'lib/Resource/Models.php': `<?php

namespace Acme\\Resource;

class Token
{
    public function __construct(
        public string $id = '',
        public string $name,
        public ?string $region = null,
        public int $limit = 10,
    ) {
    }
}
`,
    });
    expect(constructorOf(surface.interfaces.Token)).toEqual(['id', 'name', 'region?', 'limit?']);
    expect(surface.interfaces.Token.constructorParams![0]).toEqual({
      name: 'id',
      type: 'string',
      optional: false,
      passingStyle: 'named',
    });
  });

  it('is an optional parameter when each parameter after it has a default', async () => {
    const surface = await extract(phpExtractor, {
      'lib/Resource/Models.php': `<?php

namespace Acme\\Resource;

class Token
{
    public function __construct(
        public string $id = '',
        public ?string $name = null,
    ) {
    }
}
`,
    });
    expect(constructorOf(surface.interfaces.Token)).toEqual(['id?', 'name?']);
  });
});

// ---------------------------------------------------------------------------
// Kotlin: an `=` sign that is no default value
// ---------------------------------------------------------------------------

describe('kotlin: an = sign in the type of a parameter', () => {
  const kotlin = (source: string): Files => ({ 'src/main/kotlin/com/acme/Models.kt': `package com.acme\n\n${source}` });

  it('leaves the key out when the = sign is in an annotation of the type', async () => {
    // The pattern takes the text before the first `=` for the type. Here that
    // `=` is the argument of an annotation, and `id` has no default value.
    const surface = await extract(
      kotlinExtractor,
      kotlin(`data class Token(
  val id: @Size(min = 1) String,
  val name: String = ""
)
`),
    );
    expect(constructorOf(surface.interfaces.Token)).toBeUndefined();
  });

  it('reads a default value after a function type and after a type with arguments', async () => {
    const surface = await extract(
      kotlinExtractor,
      kotlin(`data class Token(
  val id: String,
  val tags: Map<String, List<String>> = emptyMap(),
  val name: String? = null
)
`),
    );
    expect(constructorOf(surface.interfaces.Token)).toEqual(['id', 'tags?', 'name?']);
  });
});

// ---------------------------------------------------------------------------
// A parameter that goes over more than one line
// ---------------------------------------------------------------------------

/** Each parameter as `name: type`, with `?` after the name of one with a default. */
function signatureOf(type: ApiInterface | undefined): string[] | undefined {
  expect(type).toBeDefined();
  return type!.constructorParams?.map((param) => `${param.name}${param.optional ? '?' : ''}: ${param.type}`);
}

describe('kotlin: a parameter over more than one line', () => {
  const kotlin = (source: string): Files => ({ 'src/main/kotlin/com/acme/Models.kt': `package com.acme\n\n${source}` });

  // The end of a line is not the end of a parameter. The type is the text up
  // to the `=` sign, on one line, and the text after the `=` is a default.
  const cases: Record<string, { source: string; expected: string[] }> = {
    'a type that goes on after a comma': {
      source: `data class Pet(
  val tags: Map<String,
    String> = emptyMap(),
  val name: String,
)
`,
      expected: ['tags?: Map<String, String>', 'name: String'],
    },
    'a type that goes on after the opening bracket': {
      source: `data class Pet(
  val tags: Map<
    String, String> = emptyMap(),
  val name: String,
)
`,
      expected: ['tags?: Map<String, String>', 'name: String'],
    },
    'a type with the closing bracket on the next line': {
      source: `data class Pet(
  val tags: Map<String, String
  > = emptyMap(),
  val name: String,
)
`,
      expected: ['tags?: Map<String, String>', 'name: String'],
    },
    'a type over lines with no default': {
      source: `data class Pet(
  val tags: Map<String,
    List<
      String
    >>,
  val name: String?,
)
`,
      expected: ['tags: Map<String, List<String>>', 'name: String?'],
    },
    'a type on the line after the colon': {
      source: `data class Pet(
  val id:
    String,
  val name:
    String = "",
)
`,
      expected: ['id: String', 'name?: String'],
    },
    'the = sign on the next line': {
      source: `data class Pet(
  val tags: Map<String, String>
    = emptyMap(),
  val name: String,
)
`,
      expected: ['tags?: Map<String, String>', 'name: String'],
    },
    'the default value on the line after the = sign': {
      source: `data class Pet(
  val tags: Map<String, String> =
    emptyMap(),
  val name: String,
)
`,
      expected: ['tags?: Map<String, String>', 'name: String'],
    },
    'a default value over several lines': {
      source: `data class Pet(
  val tags: Map<String, String> = mapOf(
    "a" to "b",
    "c" to "d",
  ),
  val names: List<String> = listOf(
    "x",
  ),
  val name: String,
)
`,
      expected: ['tags?: Map<String, String>', 'names?: List<String>', 'name: String'],
    },
    'a function type that goes on after the arrow': {
      source: `data class Pet(
  val name: String,
  val onDone: (String) ->
    Unit = {},
)
`,
      expected: ['name: String', 'onDone?: (String) -> Unit'],
    },
    'an annotation over lines before a parameter': {
      source: `data class Pet(
  @JsonProperty(
    "grant_type"
  )
  val grantType: String,
  @JsonProperty("client_id")
  val clientId: String?
    = null,
)
`,
      expected: ['grantType: String', 'clientId?: String?'],
    },
  };

  it.each(Object.keys(cases))('%s', async (name) => {
    const surface = await extract(kotlinExtractor, kotlin(cases[name].source));
    expect(signatureOf(surface.interfaces.Pet)).toEqual(cases[name].expected);
  });

  it('gives the type of one line for the same parameter on one line', async () => {
    const surface = await extract(
      kotlinExtractor,
      kotlin(`data class Pet(val tags: Map<String, String> = emptyMap(), val name: String)\n`),
    );
    expect(signatureOf(surface.interfaces.Pet)).toEqual(['tags?: Map<String, String>', 'name: String']);
  });
});

describe('ios: a parameter over more than one line', () => {
  const swift = (parameters: string): Files => ({
    'Sources/Acme/Models.swift': `import Foundation

public struct Pet: Codable {
    public let tags: [String: String]
    public let names: [String]
    public let name: String

    public init(
${parameters}
    ) {
        self.tags = tags
        self.names = names
        self.name = name
    }
}
`,
  });

  const cases: Record<string, { parameters: string; expected: string[] }> = {
    'a type that goes on after the colon of a dictionary type': {
      parameters: `        tags: [String:
            String] = [:],
        names: [String],
        name: String`,
      expected: ['tags?: [String: String]', 'names: [String]', 'name: String'],
    },
    'a type with each bracket on a line of its own': {
      parameters: `        tags: Dictionary<
            String, String
        > = [:],
        names: Array<
            String
        >,
        name: String`,
      expected: ['tags?: Dictionary<String, String>', 'names: Array<String>', 'name: String'],
    },
    'the = sign on the next line, and the value on the line after it': {
      parameters: `        tags: [String: String]
            = [:],
        names: [String] =
            [],
        name: String`,
      expected: ['tags?: [String: String]', 'names?: [String]', 'name: String'],
    },
    'a default value over several lines': {
      parameters: `        tags: [String: String] = [
            "a": "b",
            "c": "d",
        ],
        names: [String] = [
            "x",
        ],
        name:
            String`,
      expected: ['tags?: [String: String]', 'names?: [String]', 'name: String'],
    },
  };

  it.each(Object.keys(cases))('%s', async (name) => {
    const surface = await extract(iosExtractor, swift(cases[name].parameters));
    expect(signatureOf(surface.interfaces.Pet)).toEqual(cases[name].expected);
  });
});

describe('php: a parameter over more than one line', () => {
  const php = (parameters: string): Files => ({
    'lib/Resource/Models.php': `<?php

namespace Acme\\Resource;

class Pet
{
    public function __construct(
${parameters}
    ) {
    }
}
`,
  });

  const cases: Record<string, { parameters: string; expected: string[] }> = {
    'a union type over lines, and the = sign on the next line': {
      parameters: `        public string
            |int
            |null $id = null,
        public ?string $name
            = null,`,
      expected: ['id?: string |int |null', 'name?: ?string'],
    },
    'a default value over several lines': {
      parameters: `        public string $id,
        public array $tags = [
            'a' => 'b',
            'c' => 'd',
        ],
        public array $names =
            [
                'x',
            ],
        public ?string $name = null,`,
      expected: ['id: string', 'tags?: array', 'names?: array', 'name?: ?string'],
    },
    'a default value over several lines before a required parameter': {
      parameters: `        public array $tags = [
            'a',
        ],
        public string $name,`,
      expected: ['tags: array', 'name: string'],
    },
    'an attribute and a doc comment over lines before a parameter': {
      parameters: `        #[\\SensitiveParameter]
        public string $secret,
        #[Deprecated(
            reason: 'use the name',
            since: '2.0'
        )]
        public ?string $label = null,
        /**
         * The name. A default: = 'x', a comma, and a (parenthesis.
         */
        public ?string $name = null,`,
      expected: ['secret: string', 'label?: ?string', 'name?: ?string'],
    },
  };

  it.each(Object.keys(cases))('%s', async (name) => {
    const surface = await extract(phpExtractor, php(cases[name].parameters));
    expect(signatureOf(surface.interfaces.Pet)).toEqual(cases[name].expected);
  });
});

describe('python: a field over more than one line', () => {
  const python = (fields: string): Files => ({
    'src/acme/__init__.py': '',
    'src/acme/models.py': `from dataclasses import dataclass, field
from typing import Dict, List, Literal, Optional


@dataclass
class Pet:
${fields}
`,
  });

  it('writes the annotation on one line', async () => {
    const surface = await extract(
      pythonExtractor,
      python(`    tags: Dict[
        str,
        str,
    ]
    names: Optional[
        List[str]
    ] = None
    kind: Literal[
        "a",
        "b",
    ] | None = None
    name: Optional[str] = (
        None
    )
    labels: List[str] = field(
        default_factory=list,
        repr=False,
    )`),
    );
    expect(signatureOf(surface.interfaces.Pet)).toEqual([
      'tags: Dict[str, str,]',
      'names?: Optional[List[str]]',
      'kind?: Literal["a", "b",] | None',
      'name?: Optional[str]',
      'labels?: List[str]',
    ]);
    // `fields` has the annotation as the source has it, as before.
    expect(surface.interfaces.Pet.fields.names.type).toBe('Optional[\n        List[str]\n    ]');
  });

  it('keeps the lines of an annotation with a comment in it', async () => {
    // The end of a line is the end of the comment, so the text stays as it is.
    const surface = await extract(
      pythonExtractor,
      python(`    tags: Dict[
        str,  # the key
        str,
    ]
    name: str = ""`),
    );
    expect(constructorOf(surface.interfaces.Pet)).toEqual(['tags', 'name?']);
    expect(surface.interfaces.Pet.constructorParams![0].type).toBe(
      'Dict[\n        str,  # the key\n        str,\n    ]',
    );
  });

  it('keeps a line break that is in a quoted string', async () => {
    // `Literal["""a\nb"""]` names the value `a\nb`. `a b` is a different value.
    const surface = await extract(
      pythonExtractor,
      python(`    kind: Literal[
        """a
b""",
        "c",
    ] = "c"
    name: str = ""`),
    );
    expect(constructorOf(surface.interfaces.Pet)).toEqual(['kind?', 'name?']);
    expect(surface.interfaces.Pet.constructorParams![0].type).toBe('Literal["""a\nb""", "c",]');
  });
});

describe('typeOnOneLine: a quoted string in the type', () => {
  // A line break in a string is a part of its value. The lines of the text
  // around the string join as they do in a type that has no string.
  const cases: Record<string, { type: string; expected: string }> = {
    'a string in three double quotes keeps its line break': {
      type: 'Literal[\n    """a\nb""",\n    "c",\n]',
      expected: 'Literal["""a\nb""", "c",]',
    },
    'a string in three single quotes keeps its line break': {
      type: "Literal[\n    '''a\n    b''',\n]",
      expected: "Literal['''a\n    b''',]",
    },
    'a string in three quotes keeps the indentation of its lines': {
      type: 'Literal["""a\n      b\n"""] |\n    None',
      expected: 'Literal["""a\n      b\n"""] | None',
    },
    'a quote after a backslash does not end a string in three quotes': {
      type: 'Literal["""a\\"""\nb"""] |\n    None',
      expected: 'Literal["""a\\"""\nb"""] | None',
    },
    'a string on one line stays as it is': {
      type: 'Literal[\n    "a  b",\n    \'c,\',\n] | None',
      expected: 'Literal["a  b", \'c,\',] | None',
    },
    'a bracket in a string is no bracket of the type': {
      type: 'Annotated[\n    str,\n    "[",\n    "x",\n]',
      expected: 'Annotated[str, "[", "x",]',
    },
    'a string in a Kotlin annotation stays as it is': {
      type: '@Pattern(regexp = """a\nb""")\n    String',
      expected: '@Pattern(regexp = """a\nb""") String',
    },
    'a type with no string has the same text as before': {
      type: 'Map<String,\n    String>',
      expected: 'Map<String, String>',
    },
  };

  it.each(Object.keys(cases))('%s', (name) => {
    expect(typeOnOneLine(cases[name].type)).toBe(cases[name].expected);
  });
});
