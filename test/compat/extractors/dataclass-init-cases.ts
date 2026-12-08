/**
 * Dataclasses in the spellings that Python reads as one thing, and in the
 * shapes that a reader of the source cannot decide.
 *
 * `init` is the `__init__` of the class `Token` of `src/acme/models.py`, as
 * `inspect.signature(Token)` gives it in CPython 3.10, 3.12 and 3.14: each
 * parameter by name, with `?` after one that has a default. `undefined` is a
 * class that the extractor must not answer for: `constructorParams` is the
 * whole constructor, exact, or it is absent.
 *
 * The extractor reads the files below `src/`. A file below `site/` is a
 * module that Python can import and that is no part of the SDK.
 */
export interface DataclassInitCase {
  name: string;
  /** The files of the SDK, by path. */
  files: Record<string, string>;
  init: string[] | undefined;
}

/** An SDK with one module: `src/acme/models.py`. */
function models(source: string, others: Record<string, string> = {}): Record<string, string> {
  return { 'src/acme/__init__.py': '', ...others, 'src/acme/models.py': source };
}

const FROM_DATACLASSES = 'from dataclasses import dataclass, field\n';

/** A module that gives `ClassVar` the second name `Marker`. */
const MARKER_IS_CLASS_VAR = 'from typing import ClassVar\n\nMarker = ClassVar\n';

/** A class with a field of the type `Marker[str]`, where the module has the name `Marker` from `imports`. */
function tokenWithMarker(imports: string): string {
  return `from dataclasses import dataclass

${imports}


@dataclass
class Token:
    kind: Marker[str] = "token"
    id: str = ""
`;
}

/** A field takes its default from `field(...)`, not from the `=` sign. */
const fieldCalls: DataclassInitCase[] = [
  {
    name: 'field(default=...) gives a default',
    files: models(`${FROM_DATACLASSES}
@dataclass
class Token:
    id: str
    tag: str = field(default="x")
`),
    init: ['id', 'tag?'],
  },
  {
    name: 'field(default_factory=...) gives a default',
    files: models(`${FROM_DATACLASSES}from typing import List

@dataclass
class Token:
    id: str
    tags: List[str] = field(default_factory=list)
`),
    init: ['id', 'tags?'],
  },
  {
    name: 'a default factory is a class, a function or a lambda',
    files: models(`${FROM_DATACLASSES}

class Owner:
    pass


def make_tags():
    return ["a"]


@dataclass
class Token:
    id: str
    owner: Owner = field(default_factory=Owner)
    tags: list = field(default_factory=make_tags)
    labels: list = field(default_factory=lambda: ["b"])
`),
    init: ['id', 'owner?', 'tags?', 'labels?'],
  },
  {
    name: 'field() with no default and no default factory gives none',
    files: models(`${FROM_DATACLASSES}
@dataclass
class Token:
    id: str = field(repr=False)
    name: str = field()
    scope: str = field(metadata={"wire": "scope"}, compare=False)
    tag: str = field(default="x")
`),
    init: ['id', 'name', 'scope', 'tag?'],
  },
  {
    name: 'field(default=MISSING) gives none',
    files: models(`from dataclasses import MISSING, dataclass, field

NOTHING = MISSING


@dataclass
class Token:
    id: str = field(default=MISSING)
    scope: str = field(default=NOTHING)
    name: str = field(default=MISSING, default_factory=str)
`),
    init: ['id', 'scope', 'name?'],
  },
  {
    name: 'field(init=True) is a parameter',
    files: models(`${FROM_DATACLASSES}
@dataclass
class Token:
    id: str = field(init=True)
    name: str = field(init=True, default="")
`),
    init: ['id', 'name?'],
  },
  {
    name: 'field(init=False) takes the field out of __init__',
    files: models(`${FROM_DATACLASSES}
@dataclass
class Token:
    id: str
    checksum: str = field(init=False)
    name: str = ""
`),
    init: undefined,
  },
  {
    name: 'field(kw_only=True) moves the parameter after the others',
    files: models(`${FROM_DATACLASSES}
@dataclass
class Token:
    id: str
    strict: bool = field(default=False, kw_only=True)
    name: str = ""
`),
    init: undefined,
  },
  {
    name: 'field(**options) hides its arguments',
    files: models(`${FROM_DATACLASSES}
OPTIONS = {"default": ""}


@dataclass
class Token:
    id: str
    name: str = field(**OPTIONS)
`),
    init: undefined,
  },
  {
    name: 'field(default=...) with a call that can return MISSING',
    files: models(`${FROM_DATACLASSES}from dataclasses import MISSING


def no_default():
    return MISSING


@dataclass
class Token:
    id: str = field(default=no_default())
    name: str = ""
`),
    init: undefined,
  },
  {
    name: 'dataclasses.field is field',
    files: models(`import dataclasses
from dataclasses import dataclass
from typing import Dict

@dataclass
class Token:
    id: str = dataclasses.field()
    tags: Dict[str, str] = dataclasses.field(default_factory=dict)
`),
    init: ['id', 'tags?'],
  },
  {
    name: 'a module alias of dataclasses gives field',
    files: models(`import dataclasses as dc
from dataclasses import dataclass

@dataclass
class Token:
    id: str = dc.field(repr=False)
    name: str = dc.field(default="")
`),
    init: ['id', 'name?'],
  },
  {
    name: 'an import alias of field is field',
    files: models(`from dataclasses import dataclass, field as f

@dataclass
class Token:
    id: str = f()
    count: int = f(default=1)
`),
    init: ['id', 'count?'],
  },
  {
    name: 'a name of the module that stands for field is field',
    files: models(`${FROM_DATACLASSES}
make = field


@dataclass
class Token:
    id: str = make(repr=False)
    name: str = make(default="")
`),
    init: ['id', 'name?'],
  },
];

/** A value that is no `field(...)` call is the default, when it is a plain value for sure. */
const plainValues: DataclassInitCase[] = [
  {
    name: 'a literal, a name of the module, a call of a builtin type and a tuple are defaults',
    files: models(`from dataclasses import dataclass
from typing import Optional

LIMIT = 10
RETRIES = LIMIT * 2


@dataclass
class Token:
    id: str
    name: Optional[str] = None
    limit: int = LIMIT
    retries: int = RETRIES
    marker: object = object()
    labels: tuple = ("a", "b")
    ratio: float = -0.5
`),
    init: ['id', 'name?', 'limit?', 'retries?', 'marker?', 'labels?', 'ratio?'],
  },
  {
    name: 'a class and a function are defaults',
    files: models(`from dataclasses import dataclass


class Owner:
    pass


def make():
    return 1


@dataclass
class Token:
    id: str
    owner_type: type = Owner
    factory: object = make
`),
    init: ['id', 'owner_type?', 'factory?'],
  },
  {
    name: 'a name from another module is a default',
    files: models(
      `from dataclasses import dataclass

from .settings import DEFAULT_REGION


@dataclass
class Token:
    id: str
    region: str = DEFAULT_REGION
`,
      { 'src/acme/settings.py': 'DEFAULT_REGION = "us"\n' },
    ),
    init: ['id', 'region?'],
  },
  {
    name: 'an object with a __get__ method can give no default',
    files: models(`from dataclasses import dataclass


class Required:
    def __get__(self, instance, owner):
        raise AttributeError("no default")


@dataclass
class Token:
    id: str = Required()
    name: str = ""
`),
    init: undefined,
  },
  {
    name: 'a function of the module can return field(...)',
    files: models(`${FROM_DATACLASSES}

def required():
    return field(repr=False)


@dataclass
class Token:
    id: str = required()
    name: str = ""
`),
    init: undefined,
  },
  {
    name: 'a name of the module can hold a field(...)',
    files: models(`${FROM_DATACLASSES}
REQUIRED = field(repr=False)


@dataclass
class Token:
    id: str = REQUIRED
    name: str = ""
`),
    init: undefined,
  },
  {
    name: 'a name of another module can hold a field(...)',
    files: models(
      `from dataclasses import dataclass

from .settings import REQUIRED


@dataclass
class Token:
    id: str = REQUIRED
    name: str = ""
`,
      { 'src/acme/settings.py': 'from dataclasses import field\n\nREQUIRED = field(repr=False)\n' },
    ),
    init: undefined,
  },
  {
    name: 'a call of another module gives a value that the reader does not know',
    files: models(`import time
from dataclasses import dataclass


@dataclass
class Token:
    id: str
    created: float = time.time()
`),
    init: undefined,
  },
  {
    name: 'the attribute of a class is a value that the reader does not read',
    files: models(`from dataclasses import dataclass
from enum import Enum


class Status(Enum):
    ACTIVE = "active"


@dataclass
class Token:
    id: str
    status: Status = Status.ACTIVE
`),
    init: undefined,
  },
  {
    name: 'an item of a dictionary can be a field(...)',
    files: models(`${FROM_DATACLASSES}
DEFAULTS = {}
DEFAULTS.update(id=field(repr=False))


@dataclass
class Token:
    id: str = DEFAULTS["id"]
    name: str = ""
`),
    init: undefined,
  },
  {
    name: 'MISSING as the value is no default',
    files: models(`from dataclasses import MISSING, dataclass


@dataclass
class Token:
    id: str = MISSING
    name: str = ""
`),
    init: undefined,
  },
];

/** Python knows `ClassVar` and `KW_ONLY` by the object, under each name of it. */
const specialForms: DataclassInitCase[] = [
  {
    name: 'an import alias of ClassVar is a class variable',
    files: models(`from dataclasses import dataclass
from typing import ClassVar as CV

@dataclass
class Token:
    kind: CV[str] = "token"
    id: str = ""
`),
    init: ['id?'],
  },
  {
    name: 'typing.ClassVar is a class variable',
    files: models(`import typing
from dataclasses import dataclass

@dataclass
class Token:
    kind: typing.ClassVar[str] = "token"
    count: typing.ClassVar = 0
    id: str = ""
`),
    init: ['id?'],
  },
  {
    name: 'a module alias of typing gives ClassVar',
    files: models(`import typing as t
from dataclasses import dataclass

@dataclass
class Token:
    kind: t.ClassVar[str] = "token"
    id: t.Optional[str] = None
`),
    init: ['id?'],
  },
  {
    name: 'ClassVar of typing_extensions is a class variable',
    files: models(`from dataclasses import dataclass

from typing_extensions import ClassVar


@dataclass
class Token:
    kind: ClassVar[str] = "token"
    id: str = ""
`),
    init: ['id?'],
  },
  {
    name: 'a name of the module that stands for ClassVar is a class variable',
    files: models(`from dataclasses import dataclass
from typing import ClassVar

CV = ClassVar
Kind = ClassVar[str]


@dataclass
class Token:
    kind: CV[str] = "token"
    other: Kind = "other"
    id: str = ""
`),
    init: ['id?'],
  },
  {
    name: 'ClassVar in parentheses is a class variable',
    files: models(`from dataclasses import dataclass
from typing import ClassVar

@dataclass
class Token:
    kind: (ClassVar[str]) = "token"
    id: str = ""
`),
    init: ['id?'],
  },
  {
    name: 'a quoted ClassVar is read from its text',
    files: models(`from dataclasses import dataclass
from typing import ClassVar

@dataclass
class Token:
    kind: "ClassVar[str]" = "token"
    id: str = ""
`),
    init: undefined,
  },
  {
    name: 'ClassVar in Annotated is no class variable today',
    files: models(`from dataclasses import dataclass
from typing import Annotated, ClassVar

@dataclass
class Token:
    kind: Annotated[ClassVar[str], "doc"] = "token"
    id: str = ""
`),
    init: undefined,
  },
  {
    name: 'a name of the class body that stands for ClassVar is read in two ways',
    files: models(`from dataclasses import dataclass
from typing import ClassVar

@dataclass
class Token:
    CV = ClassVar
    kind: CV[str] = "token"
    id: str = ""
`),
    init: undefined,
  },
  {
    name: 'the attribute of a class can be ClassVar',
    files: models(`from dataclasses import dataclass
from typing import ClassVar


class Markers:
    CV = ClassVar


@dataclass
class Token:
    kind: Markers.CV[str] = "token"
    id: str = ""
`),
    init: undefined,
  },
  {
    name: 'KW_ONLY takes the fields after it by keyword',
    files: models(`from dataclasses import KW_ONLY, dataclass

@dataclass
class Token:
    id: str
    _: KW_ONLY
    name: str = ""
`),
    init: undefined,
  },
  {
    name: 'an import alias of KW_ONLY is KW_ONLY',
    files: models(`from dataclasses import KW_ONLY as KO, dataclass

@dataclass
class Token:
    id: str
    _: KO
    name: str = ""
`),
    init: undefined,
  },
  {
    name: 'dataclasses.KW_ONLY is KW_ONLY',
    files: models(`import dataclasses
from dataclasses import dataclass

@dataclass
class Token:
    id: str
    _: dataclasses.KW_ONLY
    name: str = ""
`),
    init: undefined,
  },
  {
    name: 'an InitVar is a parameter under each name of it',
    files: models(`import dataclasses
from dataclasses import InitVar as IV, dataclass

@dataclass
class Token:
    id: str
    seed: IV[int]
    salt: dataclasses.InitVar[str]
    name: str = ""
`),
    init: ['id', 'seed', 'salt', 'name?'],
  },
];

/** The annotation of a field decides by its first name, or by the object that it gives. */
const annotations: DataclassInitCase[] = [
  {
    name: 'a union of names is a parameter',
    files: models(`from __future__ import annotations

from dataclasses import dataclass
from typing import Dict, List, Optional


@dataclass
class Token:
    id: str
    name: str | None = None
    tags: List[str] | None = None
    scopes: Optional[Dict[str, str]] = None
    owner: "Token | None" = None
`),
    init: ['id', 'name?', 'tags?', 'scopes?', 'owner?'],
  },
  {
    name: 'a name of the module that stands for a type is a parameter',
    files: models(`from dataclasses import dataclass
from typing import Any, Dict, NewType, Optional

TokenId = NewType("TokenId", str)
Json = Dict[str, Any]
MaybeJson = Optional[Json]


@dataclass
class Token:
    id: TokenId
    payload: Json
    extra: MaybeJson = None
`),
    init: ['id', 'payload', 'extra?'],
  },
  {
    name: 'a name of the module that stands for a string is the text of an annotation',
    files: models(`from dataclasses import dataclass
from typing import ClassVar

Kind = "ClassVar[str]"


@dataclass
class Token:
    kind: Kind = "token"
    id: str = ""
`),
    init: undefined,
  },
  {
    name: 'a name of another module that stands for a string is the text of an annotation',
    files: models(
      `from dataclasses import dataclass
from typing import ClassVar

from .compat import Kind


@dataclass
class Token:
    kind: Kind = "token"
    id: str = ""
`,
      { 'src/acme/compat.py': 'Kind = "ClassVar[str]"\n' },
    ),
    init: undefined,
  },
  {
    name: 'ClassVar as the first name of a union is read in two ways',
    files: models(`from __future__ import annotations

from dataclasses import dataclass
from typing import ClassVar


@dataclass
class Token:
    kind: ClassVar[str] | None = None
    id: str = ""
`),
    init: undefined,
  },
  {
    name: 'an annotation that is a call can give ClassVar',
    files: models(`import typing
from dataclasses import dataclass


@dataclass
class Token:
    kind: getattr(typing, "ClassVar")[str] = "token"
    id: str = ""
`),
    init: undefined,
  },
];

/** A name of another module is an ordinary name only when the SDK shows that it is one. */
const otherModules: DataclassInitCase[] = [
  {
    name: 'names of the SDK and of the standard library are ordinary names',
    files: models(
      `from __future__ import annotations

import collections.abc
import datetime as dt
from dataclasses import dataclass
from datetime import datetime
from enum import Enum
from uuid import UUID

import acme.owners as owners
from acme.owners import Owner

from .settings import DEFAULT_REGION, Region


class Status(Enum):
    ACTIVE = "active"


@dataclass
class Token:
    id: UUID
    owner: Owner
    second_owner: owners.Owner
    status: Status
    created_at: datetime
    expires_on: dt.date
    labels: collections.abc.Mapping[str, str]
    region: Region = DEFAULT_REGION
`,
      {
        'src/acme/owners.py': 'class Owner:\n    pass\n',
        'src/acme/settings.py': 'Region = str\nDEFAULT_REGION = "us"\n',
      },
    ),
    init: ['id', 'owner', 'second_owner', 'status', 'created_at', 'expires_on', 'labels', 'region?'],
  },
  {
    name: 'another module of the SDK gives ClassVar a second name',
    files: models(tokenWithMarker('from .compat import Marker'), { 'src/acme/compat.py': MARKER_IS_CLASS_VAR }),
    init: undefined,
  },
  {
    name: 'a second module passes that name on under a third name',
    files: models(tokenWithMarker('from .relay import Marker'), {
      'src/acme/compat.py': 'from typing import ClassVar\n\nCV = ClassVar\n',
      'src/acme/relay.py': 'from .compat import CV as Marker\n',
    }),
    init: undefined,
  },
  {
    name: 'a module two packages up gives the second name, or an ordinary name',
    files: {
      'src/acme/__init__.py': '',
      'src/acme/models.py': 'from .inner.tokens.token import Token\n',
      'src/acme/compat.py': MARKER_IS_CLASS_VAR,
      'src/acme/owners.py': 'class Owner:\n    pass\n',
      'src/acme/inner/__init__.py': '',
      'src/acme/inner/tokens/__init__.py': '',
      'src/acme/inner/tokens/token.py': `from dataclasses import dataclass

from ...compat import Marker
from ...owners import Owner


@dataclass
class Token:
    kind: Marker[str] = "token"
    id: str = ""


@dataclass
class Grant:
    owner: Owner
    id: str = ""
`,
    },
    init: undefined,
  },
  {
    name: 'a module of the SDK by its full name gives the second name',
    files: models(
      `import acme.compat as compat
from dataclasses import dataclass


@dataclass
class Token:
    kind: compat.Marker[str] = "token"
    id: str = ""
`,
      { 'src/acme/compat.py': MARKER_IS_CLASS_VAR },
    ),
    init: undefined,
  },
  {
    name: 'the attribute of a name of another module can be ClassVar',
    files: models(
      `from dataclasses import dataclass

from . import compat


@dataclass
class Token:
    kind: compat.ClassVar[str] = "token"
    id: str = ""
`,
      { 'src/acme/compat.py': 'from typing import ClassVar\n' },
    ),
    init: undefined,
  },
  {
    name: 'a module that is no part of the SDK can give ClassVar a second name',
    files: models(tokenWithMarker('from thirdparty import Marker'), { 'site/thirdparty.py': MARKER_IS_CLASS_VAR }),
    init: undefined,
  },
  {
    name: 'a module that the extractor does not read can give ClassVar a second name',
    files: models(tokenWithMarker('from tests.markers import Marker'), {
      'src/tests/__init__.py': '',
      'src/tests/markers.py': MARKER_IS_CLASS_VAR,
    }),
    init: undefined,
  },
  {
    name: 'a __getattr__ function that imports a class gives an ordinary name',
    files: models(
      `from __future__ import annotations

from dataclasses import dataclass

from .lazy import Holder


@dataclass
class Token:
    holder: Holder
    id: str = ""
`,
      {
        'src/acme/owners.py': 'class Owner:\n    pass\n',
        'src/acme/lazy.py': `from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .owners import Owner as Holder
else:

    def __getattr__(name: str):
        """Loads the class late."""
        if name == "Holder":
            from .owners import Owner

            return Owner
        raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
`,
      },
    ),
    init: ['holder', 'id?'],
  },
  {
    name: 'a __getattr__ function that imports ClassVar gives it a second name',
    files: models(tokenWithMarker('from .lazy import Marker'), {
      'src/acme/lazy.py': `def __getattr__(name):
    if name == "Marker":
        from typing import ClassVar

        return ClassVar
    raise AttributeError(name)
`,
    }),
    init: undefined,
  },
  {
    name: 'a __getattr__ function of another shape can give each name',
    files: models(tokenWithMarker('from .lazy import Marker'), {
      'src/acme/lazy.py': `import typing


def __getattr__(name):
    if name == "Marker":
        return getattr(typing, "ClassVar")
    raise AttributeError(name)
`,
    }),
    init: undefined,
  },
  {
    name: 'a module of the SDK passes on each name of a module that is no part of it',
    files: models(tokenWithMarker('from .compat import Marker'), {
      'src/acme/compat.py': 'from thirdparty import *\n',
      'site/thirdparty.py': MARKER_IS_CLASS_VAR,
    }),
    init: undefined,
  },
  {
    name: 'a star import can bind each name of the module',
    files: models(tokenWithMarker('from .compat import *'), { 'src/acme/compat.py': MARKER_IS_CLASS_VAR }),
    init: undefined,
  },
];

/** Python reads a class with the names that the module has at that moment. */
const bindings: DataclassInitCase[] = [
  {
    name: 'a name with two bindings can be ClassVar',
    files: models(
      tokenWithMarker(`from typing import Final

try:
    from typing import ClassVar as Marker
except ImportError:
    Marker = Final`),
    ),
    init: undefined,
  },
  {
    name: 'an import of ClassVar in a block can stay without effect',
    files: models(`from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from typing import ClassVar as Marker


@dataclass
class Token:
    kind: Marker[str] = "token"
    id: str = ""
`),
    init: undefined,
  },
  {
    name: 'an import of a class in a block leaves the field a parameter',
    files: models(
      `from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .owners import Owner


@dataclass
class Token:
    owner: Owner
    id: str = ""
`,
      { 'src/acme/owners.py': 'class Owner:\n    pass\n' },
    ),
    init: ['owner', 'id?'],
  },
  {
    name: 'a statement after the class binds the name too late',
    files: models(`from __future__ import annotations

from dataclasses import dataclass
from typing import ClassVar


@dataclass
class Token:
    kind: Marker[str] = "token"
    id: str = ""


Marker = ClassVar
`),
    init: undefined,
  },
  {
    name: 'a function binds a name of the module after global',
    files: models(
      tokenWithMarker(`from typing import ClassVar, Final

Marker = Final


def use_class_variables():
    global Marker
    Marker = ClassVar


use_class_variables()`),
    ),
    init: undefined,
  },
  {
    name: 'a class with the dataclass decorator or with a decorator of typing is an ordinary name',
    files: models(`from dataclasses import dataclass
from typing import final


@dataclass
class Owner:
    name: str


@final
class Region:
    pass


@dataclass
class Token:
    owner: Owner
    region: Region
    id: str = ""
`),
    init: ['owner', 'region', 'id?'],
  },
  {
    name: 'each other decorator can give the name another object',
    files: models(
      tokenWithMarker(`from typing import ClassVar


def as_class_variable(function):
    return ClassVar


@as_class_variable
def Marker():
    pass`),
    ),
    init: undefined,
  },
  {
    name: 'a walrus binds a name of the module in the middle of a statement',
    files: models(
      tokenWithMarker(`from typing import ClassVar, Final

Marker = Final
FLAGS = [(Marker := ClassVar)]`),
    ),
    init: undefined,
  },
  {
    name: 'a walrus binds a name of the class in the middle of a statement',
    files: models(`from dataclasses import dataclass
from typing import ClassVar, Final

Marker = Final


@dataclass
class Token:
    flag: bool = (Marker := ClassVar) is None
    kind: Marker[str] = "token"
    id: str = ""
`),
    init: undefined,
  },
];

/** The decorator, the class statement and the class body decide which `__init__` the class has. */
const classShapes: DataclassInitCase[] = [
  {
    name: 'a dataclass decorator of another module is another decorator',
    files: models(
      `from .decorators import dataclass


@dataclass
class Token:
    id: str
    name: str = ""
`,
      { 'src/acme/decorators.py': 'def dataclass(cls):\n    return cls\n' },
    ),
    init: undefined,
  },
  {
    name: 'a dataclass function of the module is another decorator',
    files: models(`def dataclass(cls):
    return cls


@dataclass
class Token:
    id: str
    name: str = ""
`),
    init: undefined,
  },
  {
    name: 'a second decorator can change the class',
    files: models(`from dataclasses import dataclass


def frozen(cls):
    return cls


@frozen
@dataclass
class Token:
    id: str
    name: str = ""
`),
    init: undefined,
  },
  {
    name: 'a metaclass can change the class',
    files: models(`from dataclasses import dataclass


class Meta(type):
    pass


@dataclass
class Token(metaclass=Meta):
    id: str
    name: str = ""
`),
    init: undefined,
  },
  {
    name: 'a later assignment gives a field a default',
    files: models(`from dataclasses import dataclass

@dataclass
class Token:
    id: str
    name: str
    name = "x"
`),
    init: undefined,
  },
  {
    name: 'a method with the name of a field gives the field a default',
    files: models(`from dataclasses import dataclass

@dataclass
class Token:
    id: str
    name: str

    def name(self) -> str:
        return ""
`),
    init: undefined,
  },
  {
    name: 'a field in an if block is a field',
    files: models(`from dataclasses import dataclass

FLAG = True


@dataclass
class Token:
    id: str
    if FLAG:
        name: str = ""
`),
    init: undefined,
  },
  {
    name: 'a class that writes __new__ takes the arguments first',
    files: models(`from dataclasses import dataclass

@dataclass
class Token:
    id: str
    name: str = ""

    def __new__(cls, *args, **kwargs):
        return super().__new__(cls)
`),
    init: undefined,
  },
  {
    name: 'a docstring, a field docstring, pass and a method leave the fields as they are',
    files: models(`from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any, Dict, Optional

@dataclass(slots=True, frozen=True)
class Token:
    """A token."""

    id: str
    """The identifier."""
    name: Optional[str] = None
    """The name."""
    pass

    def to_dict(self) -> Dict[str, Any]:
        if (match := re.match("a", self.id)) is not None:
            return {"id": match.group(0)}
        return {"id": self.id}
`),
    init: ['id', 'name?'],
  },
];

/** A field can go over more than one line: its annotation in brackets, its value in parentheses. */
const overLines: DataclassInitCase[] = [
  {
    name: 'an annotation and a default over more than one line',
    files: models(`from __future__ import annotations

import dataclasses
from dataclasses import dataclass, field
from typing import Dict, List, Literal, Optional


@dataclass
class Token:
    tags: Dict[
        str,
        str,
    ]
    required: str = field(
        repr=False,
    )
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
    labels: List[str] = dataclasses.field(
        default_factory=lambda: [
            "a",
            "b",
        ]
    )
    limit: int = \\
        10
`),
    init: ['tags', 'required', 'names?', 'kind?', 'name?', 'labels?', 'limit?'],
  },
];

export const DATACLASS_INIT_CASES: DataclassInitCase[] = [
  ...fieldCalls,
  ...plainValues,
  ...specialForms,
  ...annotations,
  ...otherModules,
  ...bindings,
  ...classShapes,
  ...overLines,
];
