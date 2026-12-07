# `--public-client` — Generating the Public-Client Surface

A public client runs where no API key can be kept: a mobile app, a browser, a CLI on a user's machine. It may call only the operations the API accepts without a key, and it must never send a client secret. `oagen generate --public-client` writes an SDK with exactly that surface.

## Marking the surface in the spec

Put `x-public-client: true` on each operation a public client may call:

```yaml
paths:
  /sso/jwks/{clientId}:
    get:
      x-public-client: true
      security: []
```

When an operation takes a `oneOf` request body and only some variants are public, mark the variant schemas instead. The operation is kept with those variants only, and a `split` hint keeps only the wrappers that target them:

```yaml
/auth/token:
  post:
    requestBody:
      content:
        application/json:
          schema:
            oneOf:
              - type: object # confidential: not marked
                properties:
                  grant_type: { const: password }
              - type: object
                x-public-client: true # public with PKCE
                properties:
                  grant_type: { const: authorization_code }
```

The parser keeps the key in `Operation.extensions` and `Model.extensions`. A consumer whose upstream spec cannot carry it yet can add it in `transformSpec`.

The body may be written inline, as a `$ref` to a `oneOf` component, or under a `nullable` wrapper, in any of its media types. Every union keeps exactly the variants whose schema carries the mark: an unmarked object, a bare string or any other variant without a model is dropped. Each media type is narrowed by its own marks, so a form body that refers to a different component than the JSON body keeps its own marked variants; a media type left with no variant is dropped (see [A body with more than one media type](#a-body-with-more-than-one-media-type)).

An operation that carries `x-public-client: true` itself is public as a whole. It keeps its body as written, with every variant, in every media type.

### A body with `anyOf`, and the other union bodies

This page writes `oneOf`. The run does not read the keyword, so each rule for a `oneOf` body or a `oneOf` component is the rule for `anyOf` too. An `anyOf` body with a marked variant keeps the operation, and each of its media types keeps the marked variants only.

A value of an `anyOf` body can match more than one variant at a time. The narrowed body is still an `anyOf`, with the marked variants only. Thus a value can match the marked variants only, and each value that the narrowed body permits is a value that the full body permits.

The run reads the marks of a body only when the parser reads that body as a union. A union is a `union` type or a model with `variants`, under a `nullable` wrapper or not. A model that is an alias of a model with `variants` is a union too (see [An alias of a union component](#an-alias-of-a-union-component)). So is an object model that composes a union, when the IR links it to the variants (see [A component that composes a union](#a-component-that-composes-a-union)). A body that is not a union keeps no operation. In an operation that another media type keeps, it stays (see [A body with more than one media type](#a-body-with-more-than-one-media-type)).

| The schema of the body                                                                                   | The parser reads                                                                                             | On the public-client surface                                            |
| -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------- |
| a `oneOf` or an `anyOf` of two or more variants                                                          | a union                                                                                                      | the marked variants only                                                |
| a `oneOf` or an `anyOf` with one variant: `oneOf: [{ $ref: Dog }]`                                       | a union with one variant                                                                                     | stays when that variant carries the mark                                |
| a `null` variant or `nullable: true`, beside two or more variants                                        | a union under a `nullable` wrapper                                                                           | the marked variants, and `null`: `null` needs no mark                   |
| one `$ref` variant beside a `null` variant or `nullable: true`, written in the media type itself         | with the mark: a union with one variant under a `nullable` wrapper. Without the mark: that model, nullable   | with the mark: stays, as `(Dog) \| null`. Without the mark: not a union |
| the same schema as a component                                                                           | a union with one variant under a `nullable` wrapper                                                          | stays when that variant carries the mark                                |
| one inline object variant beside a `null` variant                                                        | a union with one variant under a `nullable` wrapper. An `anyOf` without the mark: that model under a wrapper | stays when that variant carries the mark                                |
| an `allOf` with one member that is a union, written in the media type itself                             | that union                                                                                                   | the marked variants only                                                |
| an `allOf` with a second member beside the union (a base, an object), or one inline union in a component | an object model, with the mapping of the union when the parser finds one                                     | with the mapping: the marked variants only (see below)                  |
| a component with `properties` beside the keyword                                                         | an object model, with the mapping of the union when the parser finds one                                     | with the mapping: the marked variants only (see below)                  |
| a component with `oneOf` and `anyOf`                                                                     | an object model, with the mapping of one of the two unions when the parser finds one                         | with the mapping: the marked variants only (see below)                  |
| an `allOf` with a second member beside the union, written in the media type itself                       | an object model with the properties of each variant                                                          | not a union                                                             |
| a `oneOf` or an `anyOf` beside a `$ref`                                                                  | the `$ref` only                                                                                              | as the component that the `$ref` names                                  |
| a component that is only a `$ref` to a union component, or an `allOf` of that one `$ref`                 | a model of its own, with the component as its one base                                                       | as the union component: the marked variants only (see below)            |
| an `allOf` of a `$ref` to a union component and a property or a second base                              | a model of its own, with the component among its bases                                                       | as the union component: the marked variants only (see below)            |
| a component with a `discriminator` mapping and no `oneOf` or `anyOf`                                     | an object model                                                                                              | not a union                                                             |
| a `oneOf` or an `anyOf` of string `const` values                                                         | an enum                                                                                                      | not a union                                                             |
| an array of a union                                                                                      | an array                                                                                                     | not a union                                                             |

A `discriminator` on the union does not change the rule. The `mapping` of a narrowed union keeps the entries that name a variant that stays.

A `oneOf` that a body writes inline has a discriminator without the keyword too, when one property tells its variants apart (see [UnionType](../architecture/ir-types.md#uniontype)). The narrowed body keeps `compositionKind: "oneOf"`, and its `mapping` follows the same rule. For example, `Dog` pins `kind` to `dog`, and `Bird` pins it to `bird`. The body `oneOf [Dog, Bird]` then has the mapping `{ dog: "Dog", bird: "Bird" }` on `kind`. With the mark on `Dog` only, the body becomes `oneOf [Dog]` with the mapping `{ dog: "Dog" }`.

One body with a `discriminator` is not a union: the inline `oneOf` that the parser makes one object of. The parser does that only when no variant of the `oneOf` carries the mark (see [An inline `oneOf` with a `discriminator`](#an-inline-oneof-with-a-discriminator)). The parser does not do that to an `anyOf`. An `anyOf` of the same variants is a union in each media type, and a marked variant keeps the operation.

A `type` list of OAS 3.1 follows the same rule. `null` in the list beside a `oneOf` or an `anyOf` gives a `nullable` wrapper. A list of two or more other types (`type: [object, string]`) is a union with one variant for each type. Only the variant of the object type has a model, and that model carries the mark of the schema. Such a body thus stays with the object type only.

The mark must be on the model of the variant. That is the component that a `$ref` variant names, or the inline object schema of the variant. The run does not read a mark beside the `$ref`, on an `allOf` around the `$ref`, or on the union schema itself. A component that extends a marked component with `allOf` does not get the mark. A variant that is a union itself is one variant. With the mark on that union component it stays as written, and the run does not read the marks of its own variants.

### One variant beside `null`

A request body can be one variant or `null`:

```yaml
/pets:
  post:
    operationId: createPet
    requestBody:
      content:
        application/json:
          schema:
            oneOf:
              - $ref: "#/components/schemas/Dog" # carries x-public-client: true
              - type: "null"
```

`null` is not a variant. The body is a union with one variant, `Dog`, under a `nullable` wrapper, as `oneOf: [{ $ref: Dog }]` is a union with one variant. So the mark on `Dog` keeps `POST /pets`, and the body is `(Dog) | null`. The surface is the surface of the same document without `null`, with the wrapper around the body.

The rule holds for `oneOf` and for `anyOf`, in each media type. The variant can be a `$ref` to a component, a `$ref` that is a pointer deeper into a component (`#/components/schemas/Holder/properties/pet`), an `allOf` of one `$ref`, or an inline object. The `null` can be a `null` variant (`type: "null"`, `enum: [null]`, `const: null`), or `nullable: true` of OAS 3.0. A `type` list with `null` beside the keyword gives the same body.

The parser gives that union only when the model of the variant carries the mark:

| The schema of the body                                           | The body in the IR                  | The body on the public-client surface |
| ---------------------------------------------------------------- | ----------------------------------- | ------------------------------------- |
| `oneOf: [{ $ref: Dog }, { type: "null" }]`, `Dog` with the mark  | `oneOf [Dog]`, under a wrapper      | `(Dog) \| null`                       |
| the same schema, `Dog` without the mark                          | the model `Dog`, under a wrapper    | no operation: the body is not a union |
| `oneOf: [{ $ref: Dog }]`, `Dog` with the mark                    | `oneOf [Dog]`                       | `(Dog)`                               |
| `oneOf: [{ $ref: Dog }, { $ref: Cat }, { type: "null" }]`        | `oneOf [Dog, Cat]`, under a wrapper | `(Dog) \| null`                       |
| `oneOf: [{ $ref: NewPet }, { type: "null" }]`, a union component | the model `NewPet`, under a wrapper | `NewPet (Dog) \| null`                |

The parser reads the mark, not the `--public-client` option. So the body of the first row is that union in a run without the option too. A document with no mark has the IR that it had: the parser reads one variant without the mark beside `null` as the model under a wrapper, as it reads that schema in a field. The parser has one more rule of this kind: a variant with the mark keeps the union of an inline `oneOf` with a `discriminator` (see [An inline `oneOf` with a `discriminator`](#an-inline-oneof-with-a-discriminator)). In the two rules the parser keeps a union only when a variant has the mark. A body can be the two at a time: a `oneOf` with a `discriminator`, one inline object with the mark, and `null`. That body is a union with one variant under a wrapper too.

Four rules do not change:

- A body with no `oneOf` and no `anyOf` is not a union. A `$ref` to a marked model, an `allOf` of one marked model, and a marked object that admits `null` keep no operation. Put `x-public-client: true` on the operation.
- Without the mark on the variant, the parser types the body as before. For a `$ref` variant, and for an inline object under `anyOf`, that type is the model under a wrapper, which is not a union. It keeps no operation, and it stays as written in an operation that another media type keeps. The same body without `null` is a union with no marked variant, and the run drops that media type. To make the run drop the body with `null` too, write the `null` in a `type` list (`type: [object, "null"]` beside the keyword), or write `type: object` with `nullable: true` in OAS 3.0.
- A variant that is a pointer deeper into a component, with a `discriminator` keyword beside the union, is typed as before: the model under a wrapper. Write the variant as a `$ref` to a component, or write no `discriminator` beside a union with one variant.
- One variant that refers to a union component, or to an alias of one, is that component under a wrapper when the component carries no mark. The run keeps the marked variants of the component, as it does for a body that refers to the component. With the mark on the component itself, the body is a union with that component as its one variant, and the component stays as written.

### An alias of a union component

A component can be only a `$ref` to a union component, or an `allOf` of that one `$ref`:

```yaml
components:
  schemas:
    NewPet:
      oneOf:
        - $ref: "#/components/schemas/Dog" # carries x-public-client: true
        - $ref: "#/components/schemas/Cat"
    PetInput:
      $ref: "#/components/schemas/NewPet" # an alias of NewPet
```

The parser gives `PetInput` a model of its own, with `NewPet` as its one base and with no variants. A request body that refers to `PetInput` is the body of `NewPet`: the mark on `Dog` keeps the operation, and the body has `Dog` only. A body with no marked variant is dropped, as the body `NewPet` is. An alias of an alias follows the same rule. Text, `deprecated`, a limit and an `x-*` key beside the reference do not change it.

The run narrows `NewPet` as it does for a body that refers to `NewPet` (see [A `oneOf` component with more than one reader](#a-oneof-component-with-more-than-one-reader)). The alias loses what the component loses:

- Its discriminator mapping names `Dog` only.
- It has no field that only `Cat` declares. The parser gives the alias of a union without a discriminator mapping the properties of each variant as optional fields.
- Its fields that stay are in the order in which the variants that stay declare them, as the fields of the component are (see [The fields of a narrowed `oneOf` component](#the-fields-of-a-narrowed-oneof-component)).

When only the narrowed bodies read the alias, it changes in place and keeps its name. When another reader reads it as written (a response, for example), the body gets the copy `PetInputPublicClient`, which refers to `NewPetPublicClient`. A narrowed body can also reach an alias at a deeper reference: a field of a variant, the items of an array body. An alias of a component that the body sends has the public variants only there too.

A component of which each variant carries the mark loses no variant. A body that refers to its alias then reads the alias and the component as written.

Three rules do not change:

- The run reads the mark from the model that a variant names. An alias does not get the mark of the component that it names. When a variant of a body is an alias, put the mark on the alias. That variant then stays as written.
- A component that adds to the reference is not an alias: a property, or a second `$ref` member. The run reads it as the union too, and it keeps what it adds (see [A component that composes a union](#a-component-that-composes-a-union)).
- The run reads the link from the alias to its component in the IR (`Model.bases`). The parser keeps that link when it finds a discriminator mapping for the union: the `mapping` of the `discriminator` keyword, or one property that each variant pins to a value. Without such a mapping, the parser removes the link in some documents: when a variant requires a property, for example, or when two variants declare one property with two types. Such an alias is not a union for the run. Refer to the union component in the request body, or put `x-public-client: true` on the operation. An alias that has a discriminator mapping of its own is a union through that mapping: the alias of a union of inline variants that pin one property, for example.

### A component that composes a union

A component can compose a union with other members. The parser gives an object model for such a component, and not a model with `variants`:

```yaml
components:
  schemas:
    PetInput:
      allOf:
        - $ref: "#/components/schemas/Base" # the properties of each pet
        - oneOf:
            - $ref: "#/components/schemas/Dog" # carries x-public-client: true
            - $ref: "#/components/schemas/Cat"
```

`Dog` and `Cat` each pin the property `kind` to one value. So the parser finds a discriminator mapping for the union. `PetInput` is an object model with the fields of `Base` and with the mapping `{ dog: Dog, cat: Cat }`, and that mapping alone names the variants. The run reads the mapping: a request body that refers to `PetInput` is the union of `Dog` and `Cat`. The mark on `Dog` keeps the operation, and the mapping of `PetInput` then names `Dog` only. The fields of `PetInput` do not change. A body with no marked variant is dropped, as each other union body is. The result is the model that the parser gives for the same document without `Cat`.

The rule holds for each way to compose the union in a component:

| The component                                                   | The model in the IR                             |
| --------------------------------------------------------------- | ----------------------------------------------- |
| an `allOf` of the union and a base or an object, in each order  | the fields of the other member, and the mapping |
| an `allOf` of the union only                                    | the mapping                                     |
| `properties` beside the `oneOf` or the `anyOf`                  | those properties, and the mapping               |
| the `oneOf` or the `anyOf` beside an `allOf`                    | the fields of the `allOf`, and the mapping      |
| a `oneOf` beside an `anyOf`: the parser composes the two unions | the mapping of one of the two unions            |

It holds for `oneOf` and for `anyOf`, and for a `discriminator` keyword with a `mapping`. It holds for inline variants that pin one property too: the parser gives each of them a model, and that model carries the mark of the variant.

A component can also add to a union component:

```yaml
components:
  schemas:
    PetInput:
      allOf:
        - $ref: "#/components/schemas/NewPet" # oneOf [Dog, Cat]
        - type: object
          properties:
            note: { type: string }
```

The parser gives `PetInput` the base `NewPet`. The run reads the body as `NewPet`, as it does for an alias: `NewPet` has `Dog` only, and `PetInput` loses what `NewPet` loses. `PetInput` keeps `note`. A component with a second base (`allOf: [{ $ref: Base }, { $ref: NewPet }]`) follows the same rule. So does a component that refers to `PetInput` in one of these ways: an alias of it, or an `allOf` with it.

Each such model follows the rule of a union component for its copies (see [A `oneOf` component with more than one reader](#a-oneof-component-with-more-than-one-reader)). When only the narrowed bodies read `PetInput`, it changes in place. When another reader reads it as written, the body gets the copy `PetInputPublicClient`.

The run reads the IR only. So it does not read these bodies as a union. Each of them keeps no operation, and stays as written in an operation that another media type keeps:

- **A union without a discriminator mapping.** No property tells the variants apart, and the keyword has no `mapping`. The parser then gives the component the properties of each variant as optional fields, and the IR has no link from the model to the variants. Give the union a `discriminator` with a `mapping`. Or write the union as a component of its own and refer to it (`allOf: [{ $ref: Base }, { $ref: NewPet }]`). The base is then the link, and the model loses the fields that only a variant that left declares. The parser removes that base in some documents, as it does for an alias (see [An alias of a union component](#an-alias-of-a-union-component)). Or put `x-public-client: true` on the operation.
- **The same schema in the media type itself.** The parser gives one object with the properties of each variant. Write the schema as a component.
- **A component with two union components among its bases** (`allOf: [{ $ref: NewPet }, { $ref: Other }]`).

Three more limits come from the IR:

- A component can compose two unions. The run reads one of them: the union component among the bases, or else the union of the mapping. The properties of the variants of the other union stay as fields, and the marks of those variants do not count.
- A model without a mapping has the properties of the variants as fields. The IR does not tell such a field from a property that the component declares itself. So a property of the component with the name of a property of a variant that left leaves too. A query parameter of that name, which the body owned, then goes back to the URL.
- A variant can extend its own union: `Dog: { allOf: [{ $ref: Pet }, …] }` under `Pet` with `mapping: { dog: Dog, cat: Cat }`. The mapping names `Dog`, so `Dog` is one variant. A body that refers to `Dog` is not the union, and the mark on `Cat` does not keep its operation. Without a mapping, the IR does not tell such a variant from an alias of the union, and the run reads the body as the union.

### A body with more than one media type

An operation without the mark is kept when the `oneOf` body of at least one of its media types has a marked variant. No media type has a special place. The run then reads each media type of the operation by one rule:

| The body of the media type                                                 | On the public-client surface         |
| -------------------------------------------------------------------------- | ------------------------------------ |
| a `oneOf` with a marked variant                                            | stays, with the marked variants only |
| a `oneOf` with no marked variant (a `oneOf` of `null` variants alone, too) | dropped                              |
| not a `oneOf`: an object, an array, a string, a binary body                | stays, with each variant             |

```yaml
/pets:
  post:
    requestBody:
      content:
        application/json: # no public variant: dropped
          schema:
            oneOf:
              - $ref: "#/components/schemas/Cat"
              - $ref: "#/components/schemas/Bird"
        application/x-www-form-urlencoded: # kept with Dog only
          schema:
            oneOf:
              - $ref: "#/components/schemas/Dog" # carries x-public-client: true
              - $ref: "#/components/schemas/Bird"
```

`POST /pets` is kept. Its only media type is `application/x-www-form-urlencoded`, and its body is `Dog`. With the two schemas exchanged, the operation is kept with the JSON body `Dog`, and the form body is dropped.

A body that is not a `oneOf` has no variant to mark, so the run removes nothing from it. When it refers to a `oneOf` component that another media type of the same operation sends, that reference reads the component with the public variants only (see [A deeper reference from a narrowed body](#a-deeper-reference-from-a-narrowed-body)).

An empty `oneOf` or `anyOf` (`oneOf: []`) is not a union. The parser reads such a body as `unknown`, inline and as a component. So it has no variant to mark: it keeps no operation, and in an operation that another media type keeps, it stays as written. Before, an inline `oneOf: []` and a `$ref` to a component with an empty `oneOf` or `anyOf` were unions with no marked variant, and the run dropped the media type.

The parser reads `Operation.requestBody` from one media type of the document: `application/json`, then a `+json` type, then `multipart/form-data`, then `application/x-www-form-urlencoded`, then `application/octet-stream`, then `text/plain`. When that media type stays, `requestBody` does not move. When the run drops it, `requestBody`, `requestBodyEncoding` and `requestBodyContentType` are read from the media types that stay, in the same order. In the example they become the form body, `form-urlencoded` and `application/x-www-form-urlencoded`. When the parser reads none of the media types that stay (only `application/xml`, for example), the operation has no `requestBody`, and its body is in `requestBodyContents` only.

A dropped media type leaves nothing on the surface: `requestBodyContentTypes` and `requestBodyContents` do not list it, a `oneOf` component that only it refers to keeps every variant, and the run makes no copy for it. The surface is the surface of the same document without that media type.

`requestBodyDescription` is read with those three fields, from the media type that `requestBody` is read from now. So the four fields are those of the same document without the dropped media type. The one exception is the name of an inline variant, in the last item of the list below. Each entry of `requestBodyContents` holds what the run needs for that:

- `description` is the doc text that the body has when the document declares that media type alone. The `description` of the Request Body Object comes first, so that text stays. Without it, the text is the `description` on the schema of the media type. In the example, give the JSON schema `description: A cat or a bird.` and the form schema `description: A dog or a bird.`. Then `requestBodyDescription` of `POST /pets` is `A dog or a bird.`.
- `untypedSchema` says that an entry of type `unknown` declares a schema. The parser reads a JSON entry or a form entry only when it declares a schema. So an `application/vnd.pet+json` entry with `schema: {}` becomes `requestBody` before the form body, and the same entry without a schema does not.

The run writes each operation that it changes with its keys in the order of the parser. So a key that the run adds has the place that it has in the IR of the same document without the dropped media type. For example, `requestBodyDescription` is before `requestBodyContentTypes`, also when the operation of the full document had no such key.

Some properties of an operation come from the media type that the parser read. The first two follow the body that `requestBody` is read from now (see [Parameter groups and query parameters of a narrowed body](#parameter-groups-and-query-parameters-of-a-narrowed-body)). The run does not read the third one again:

- A query parameter that the dropped body owned goes back to `queryParams` when the body that stays has no field of its name.
- The `parameterGroups` of `x-mutually-exclusive-body-groups` have the members and the types of the narrowed body.
- An inline `oneOf` that becomes `requestBody` keeps the names that the parser gives to its inline variants outside `requestBody` (`<Op><MediaType>Request`). The type is the type that the same schema has as `requestBody`, with those names.

A body that is a `$ref` to a component has one type in each place.

### An inline `oneOf` with a `discriminator`

A request body can be an inline `oneOf` with a `discriminator`. When each variant is an inline object that pins the discriminator property to one string, the parser makes one object of the body, in each media type. That object has the fields of each variant, and it has no place for the mark of one variant.

So a variant that carries `x-public-client: true` stops that. The body is then the union, in each media type, as the same `oneOf` is without the keyword. Each variant is a model, and the model of a marked variant carries the mark. The run keeps the operation through the marked variants, and the body has those variants only:

```yaml
/auth/token:
  post:
    operationId: createToken
    requestBody:
      content:
        application/json:
          schema:
            oneOf:
              - type: object # confidential: not marked
                properties:
                  grant_type: { const: password }
              - type: object
                x-public-client: true
                properties:
                  grant_type: { const: authorization_code }
            discriminator:
              propertyName: grant_type
```

| The document                     | The body in the IR                                                                    | The body on the public-client surface         |
| -------------------------------- | ------------------------------------------------------------------------------------- | --------------------------------------------- |
| the document above               | `oneOf [PasswordCreateTokenRequest, AuthorizationCodeCreateTokenRequest]`             | `oneOf [AuthorizationCodeCreateTokenRequest]` |
| the same document without a mark | `CreateTokenRequest`, one object with `grant_type` and the fields of the two variants | no operation: the body is not a union         |

The parser reads the mark, not the `--public-client` option. So the body of the document above is the union in a run without the option too. Put the mark on an inline variant only when the SDK of each run can have the union for that body.

A body of that kind without a marked variant is one object. It has no variant, so it keeps no operation. In an operation that another media type keeps, it stays as written, with the fields of each variant. To make the run narrow such a body, put the mark on the variants that a public client can send. When a public client can send none of them, write one variant as a `$ref` to a component. The body is then a union without a marked variant, and the run drops that media type.

One rule of the parser holds for each inline variant, with or without the keyword. An inline schema and a component that have one name and the same fields are one model, and an extension is no part of that compare (see "Not shape" in [Extensions](../architecture/ir-types.md#extensions)). The model has the keys of the component. So an inline variant with the name and the fields of a component has the mark of that component, not its own. For the body above, that is a component with the name `AuthorizationCodeCreateTokenRequest` and the fields of the marked variant. To give the variant the mark that you want, put the mark on the component and write the variant as a `$ref` to it.

### A `oneOf` component with more than one reader

The run narrows only the bodies of the operations kept through their variants. A `oneOf` component keeps every variant for each other reader of the surface:

- a parameter, a response, an error, a response header or a callback of a kept operation;
- the request body of an operation that carries `x-public-client: true` itself, in any of its media types;
- a model that one of these reaches through a field, a variant, a base, or the discriminator mapping of a `oneOf` component;
- a model that the `mapping` of an inline `oneOf` names: a `oneOf` that a body or a property writes with a `discriminator`. An entry of that `mapping` is a reference, also when it names a schema that is no variant of the `oneOf`.

When such a reader reaches the component, the narrowed bodies get a copy named `<Name>PublicClient` with the public variants only, and each of them refers to the copy:

```yaml
paths:
  /pets:
    post:
      x-public-client: true # public as a whole: sends NewPet (Dog | Cat)
      requestBody:
        content:
          application/json:
            schema: { $ref: "#/components/schemas/NewPet" }
  /pets/drafts:
    post: # public with Dog only: sends NewPetPublicClient (Dog)
      requestBody:
        content:
          application/json:
            schema: { $ref: "#/components/schemas/NewPet" }
components:
  schemas:
    NewPet:
      oneOf:
        - $ref: "#/components/schemas/Dog" # carries x-public-client: true
        - $ref: "#/components/schemas/Cat"
```

The run makes the copy once, and every narrowed body that reads the component in that form shares it. Each reference to `NewPet` that a narrowed body reaches follows the copy, not only the reference of the body (see [A deeper reference from a narrowed body](#a-deeper-reference-from-a-narrowed-body)). If the document already has a model or an enum named `<Name>PublicClient`, the run stops (see [A name that the document already has](#a-name-that-the-document-already-has)).

This copy always has the name `<Name>PublicClient`, with and without `publicClientOmitFields`. When two narrowed bodies need two different forms of one component, each further form has a name of its own (see [Two forms of one model](#two-forms-of-one-model)).

When only the narrowed bodies that send a component read it, the run narrows it once, in place, and the component keeps its name. Each reference to it then has the public variants only, a field of a kept variant included. An operation that the surface drops is not a reader.

A component of which each variant carries the mark loses no variant. Its copy has the content of the component, and each other reference keeps the name of the component.

### A deeper reference from a narrowed body

A narrowed body can reach its `oneOf` component again: through a field of a variant that stays, through a base, through the items of an array body, through a discriminator mapping. Each such reference reads the component with the public variants only, as the body does. Thus a body kept through its variants reaches no variant without the mark of a component that it sends.

```yaml
paths:
  /pets:
    post: # public with Dog only; returns NewPet
      requestBody:
        content:
          application/json:
            schema: { $ref: "#/components/schemas/NewPet" }
      responses:
        "200":
          content:
            application/json:
              schema: { $ref: "#/components/schemas/NewPet" }
components:
  schemas:
    NewPet:
      oneOf:
        - $ref: "#/components/schemas/Dog" # carries x-public-client: true
        - $ref: "#/components/schemas/Cat"
    Dog:
      type: object
      x-public-client: true
      properties:
        friend: { $ref: "#/components/schemas/NewPet" }
```

The response reads `NewPet` and `Dog` as written, so the body gets a copy of each:

| Model                | Content                      | Reader       |
| -------------------- | ---------------------------- | ------------ |
| `NewPet`             | `Dog`, `Cat`                 | the response |
| `Dog`                | `friend: NewPet`             | the response |
| `NewPetPublicClient` | `DogPublicClient`            | the body     |
| `DogPublicClient`    | `friend: NewPetPublicClient` | the body     |

The rule is the same for each model:

- A model gets a new form when the narrowed body reaches it and it reaches a component that the body sends. A variant, a base of a variant and a model in a field of a variant are such models. The new form refers to the new forms: `friend: NewPetPublicClient`.
- When another reader reads the model as written, the new form is a copy named `<Name>PublicClient`, and the model stays. Without such a reader, the run changes the model in place, and it keeps its name.
- A model that does not reach such a component is not changed. A copy refers to it by its name.

Thus the body of an operation kept through its variants has the models that it has when that operation is the only kept operation of the document. Only the names of the copies differ.

A body kept through its variants narrows only the components that it sends. It is a reader as written of each other model that it reaches. For example, `Dog` has a field `toy: Toy`, `POST /pets` sends `NewPet`, and `POST /toys` sends the `oneOf` component `Toy` with `Ball` only. `POST /pets` does not send `Toy`, so its `Dog.toy` reads `Toy` with every variant. `Toy` thus stays as written, and `POST /toys` sends the copy `ToyPublicClient`.

### Two forms of one model

Two operations kept through their variants can need two different forms of one model. For example, `Dog` has a field `toy: Toy`, `POST /pets` sends `NewPet`, and `POST /adoptions` sends `NewPet` as JSON and `Toy` as a form. `POST /pets` reads `Dog.toy` with every variant of `Toy`, and `POST /adoptions` reads it with `Ball` only. So `NewPet` has two forms, and each form is a model of its own:

| Model                               | Content                | Reader                              |
| ----------------------------------- | ---------------------- | ----------------------------------- |
| `NewPet`                            | `Dog`                  | the body of `POST /pets`            |
| `Dog`                               | `toy: Toy`             | the body of `POST /pets`            |
| `Toy`                               | `Ball`, `Bone`         | the body of `POST /pets`            |
| `NewPetPublicClientForNewPetAndToy` | `DogPublicClient`      | the JSON body of `POST /adoptions`  |
| `DogPublicClient`                   | `toy: ToyPublicClient` | the JSON body of `POST /adoptions`  |
| `ToyPublicClient`                   | `Ball`                 | the two bodies of `POST /adoptions` |

The rule is the same for each model that has two or more forms:

- The first form is the form of [A deeper reference from a narrowed body](#a-deeper-reference-from-a-narrowed-body): in place, or the copy `<Name>PublicClient`. It is the form that narrows a part of what each other form narrows: each other form reads its components with the public variants only too. Here, the form of `POST /pets` reads `NewPet` with the public variants only, and the form of `POST /adoptions` reads `NewPet` and `Toy` so.
- Each further form is a copy named `<Name>PublicClientFor<A>And<B>`. `<A>` and `<B>` are the union components that the form reads with the public variants only, in the order of their names. Thus the name says which form the copy is: `NewPetPublicClientForNewPetAndToy` is `NewPet` for a body that sends `NewPet` and `Toy`. A model that changes with such a component is not in the name: an alias of it, for example (see [An alias of a union component](#an-alias-of-a-union-component)). The copies of a model come after it in the list of models.
- A model can be without a first form. For example, `Den` has a field `pet: NewPet` and a field `toy: Toy`, `POST /pets` sends `NewPet`, and `POST /toys` sends `Toy`. Each of the two forms of `Den` narrows a component that the other one reads as written. Each form is then a copy with the name of its components (`DenPublicClientForNewPet`, `DenPublicClientForToy`), and `Den` stays as written. So the name `<Name>PublicClient` never comes from the order of two names.
- A component of which each variant carries the mark loses no variant. When another reader reads it as written, its copy with the content of the component is the first form (see [A `oneOf` component with more than one reader](#a-oneof-component-with-more-than-one-reader)).
- A name comes from the names of the models only. The order of the paths, the operations and the components does not change it.

Thus each of the two bodies has the models that it has when its operation is the only kept operation of the document. A document in which each model has one form gets no such name, and its surface does not change.

A new operation in the document can give a model a second form. The form that was `<Name>PublicClient` before stays the first form when the new form narrows each component that it narrows. In each other case it becomes a further form, and its name changes.

If the document already has a model or an enum with the name of a further copy, the run stops (see [A name that the document already has](#a-name-that-the-document-already-has)).

### The fields of a narrowed `oneOf` component

The parser gives a `oneOf` component the properties of its inline variants as optional `fields`. An emitter that does not read `Model.variants` writes the component from those fields. When the run narrows the component, its fields follow its variants:

```yaml
components:
  schemas:
    NewPet:
      oneOf:
        - type: object
          x-public-client: true
          properties:
            breed: { type: string }
        - type: object # not marked
          properties:
            indoor: { type: boolean }
```

An operation kept through its variants sends `NewPet` with the first variant only. That `NewPet` has the field `breed`, and it has no field `indoor`. The rules:

- A field stays when a variant that stays declares a property of its name. It stays as the parser wrote it.
- A field leaves when only variants that left declare a property of its name.
- The fields that stay are in the order in which the variants that stay declare them. A variant that left can declare a property first, so the full component can have another order.
- A copy of the component (`NewPetPublicClient`) has the fields of the public variants. The component as written keeps each field for its other readers: a response, or an operation that carries `x-public-client: true` itself.
- The body does not reach a model that only a field that left names. In the example, give `indoor` the type of an inline object. The parser makes a model for that object (`NewPetIndoor`), and no model of the public-client SDK refers to it then.

Thus the component has the fields that the parser gives for the same document when you delete the unmarked variants from the `oneOf` by hand.

**The limits.** The IR does not say which variant gave which part of a field, so two things can differ from that document:

- A variant that stays and a variant that left can declare one property with two types: `name: string` and `name: boolean`. The parser then gives the component one field with the two types (`string | boolean`). Such a field stays with the type that the parser gave it. The same holds for the enum that the parser makes of the values that inline variants pin for one property (`kind: dog`, `kind: cat`): it keeps each value. The fields of each variant model have the types of that variant only.
- The parser gives the component the properties of its inline variants, and not those of a `$ref` variant. A field that an inline variant that left gave stays when a `$ref` variant that stays declares a property of its name: the narrowed body can send that field.

### The hints of a narrowed body

An operation hint names fields and parameters of its operation in six lists: `defaults` and `inferFromClient` of the hint, and `defaults`, `inferFromClient`, `exposedParams` and `optionalParams` of each `split` wrapper. An emitter sends a value for each name of `defaults` and of `inferFromClient`, and it writes a method parameter for each name of `exposedParams`. In an operation kept through its variants, a name leaves each of those lists when the two statements are true:

- only variants that left declare a property of that name, or only a media type that the run dropped;
- the operation has no parameter of that name: no path parameter, query parameter, header or cookie.

```ts
export default {
  operationHints: {
    "POST /pets": {
      defaults: { indoor: true, breed: "poodle" },
      inferFromClient: ["indoor", "client_id"],
    },
  },
};
```

The body of `POST /pets` is `oneOf [Dog, Cat]`. Only `Dog` carries the mark, `Dog` declares `breed`, and only `Cat` declares `indoor`. On the public-client surface the hint is `defaults: { breed: "poodle" }` and `inferFromClient: ["client_id"]`. So no generated method sends a value of a variant that is not public.

- A name that a variant that stays declares too is a name of the narrowed body. It stays.
- A name that no variant of the document declares stays (`client_id` in the example). The document does not say what it is, so it is not a value of a variant that left.
- The hint is the hint of the same document when you delete the unmarked variants from the body by hand, and their properties from the hint.
- The hint of an operation that carries `x-public-client: true` itself stays as written. Its body has every variant.

### Parameter groups and query parameters of a narrowed body

The parser reads two properties of an operation from the body that `requestBody` is read from: the groups of `x-mutually-exclusive-body-groups`, and the query parameters that the body owns. In an operation kept through its variants, the two follow the narrowed body. An operation that carries `x-public-client: true` itself keeps the two as written.

**Body groups.** A group of `x-mutually-exclusive-body-groups` names fields of the body. Each variant of the group is a set of fields that go together:

```yaml
/pets:
  post:
    x-mutually-exclusive-body-groups:
      pet:
        optional: false
        variants:
          dog: [breed]
          cat: [indoor]
    requestBody:
      content:
        application/json:
          schema:
            oneOf:
              - $ref: "#/components/schemas/Dog" # declares breed; carries x-public-client: true
              - $ref: "#/components/schemas/Cat" # declares indoor
```

`POST /pets` is kept with the body `Dog`. Its group `pet` keeps the variant `dog: [breed]` only, because the narrowed body has no field `indoor`. The rules:

- A member stays only when the body that `requestBody` is read from has a field of its name. For a `oneOf` body, that is a field of a variant that stays. For a component that composes a union, that is a field of a variant that stays or a field of the component itself. For a body that is not a union, that is a field of its model.
- Each other member leaves: a field of a variant that left, and a member that no variant declares. The parser gives the second one the type `string`, with a warning.
- The variant of the group leaves with a member that leaves, because the members of one variant go together. When `optionalFields` names the member, only the member leaves.
- A variant of the group without a member leaves. A group without a variant leaves.
- A member that stays has the type and the doc text of the field of the body that it names, as in the parser. In a union body, that is the field of the last variant that declares it. When that variant left, the member gets the type and the doc text of the last variant that stays. In a body that is one model, that is the field of that model. A union component with inline variants is such a model: it has the properties of its variants as its own fields. The run does not change those fields, so a member of such a body keeps its type. This rule is the same for `oneOf` and for `anyOf`.
- When the parser reads none of the media types that stay, the operation has no `requestBody`, and no body group stays.

Thus each group has the variants and the members that it has on the surface of the same document when you delete the unmarked variants from the body by hand. The parser alone gives one more thing for that document: it keeps a member that it finds in no variant, as a `string`.

A group of `x-mutually-exclusive-parameter-groups` names parameters of the operation, not fields of the body. The narrowed body does not change it. Only `publicClientOmitFields` removes a member from it (see [Parameters a public client never sends](#parameters-a-public-client-never-sends)).

The run tells the two kinds of group apart by `ParameterGroup.kind`, which the parser writes in each group: `"parameter"` or `"body"`. So the groups are the same when the IR, or the surface of an earlier run, was written to JSON and read again. For example, `POST /pets` above also declares the query parameters `indoor` and `q`, and the group `lookup: { by_indoor: [indoor], by_q: [q] }` in `x-mutually-exclusive-parameter-groups`. The narrowed body `Dog` has no field `indoor` and no field `q`. The group `lookup` stays with its two variants, because its members are parameters.

An IR without that key is an IR of an older version of the parser. The run then reads the objects: a member that is the same object as a parameter of the operation is a parameter, and each other member is a field of the body. When such an IR was written to JSON, it has no shared object, and the run reads each member of each group as a field of the body.

**Wrapper names.** Two operations can have groups with one `wrapperName`, and an emitter then writes one type for the two. That is correct only while the two groups have the same members. A changed group keeps its wrapper name when each group of the surface with that wrapper name got the same changes. In each other case it gets the name `<operation>_<group>`, with a number (`_2`) when a group of the surface has that name already. For example, `POST /pets/import` carries the mark itself and declares the same group `pet`. It keeps the wrapper name `pet` with the two variants, and the group of `POST /pets` (`createPet`) gets the wrapper name `createPet_pet`. A group that the run does not change keeps its wrapper name.

**Body-owned query parameters.** On a `POST`, `PUT` or `PATCH`, the parser moves a query parameter to `bodyOwnedQueryParams` when each variant of the body declares a property of its name. The value then goes in the body only, and an emitter does not send it in the URL. A narrowed body can own other parameters than the full body. So the run moves a parameter in the two directions:

- A parameter goes back to `queryParams` when the narrowed body has no field of its name. That occurs when the run drops the media type that `requestBody` was read from. For example, the JSON body `oneOf [Cat, Bird]` owns the query parameter `indoor`, and the run drops that body. The form body `Dog` has no field `indoor`, so `indoor` is a query parameter again.
- A parameter goes to `bodyOwnedQueryParams` when each value of the narrowed body has a field of its name, and the full body had a value without that field. For example, the body is `oneOf [Dog, Cat]`, only `Dog` declares `breed`, and only `Dog` stays. The value of `breed` then goes in the body only.

A parameter that moves gets its place in the document in the other list. `Operation.queryParamOrder` holds the names of the query parameters in the order of the document, for an operation with parameters in the two lists. For example, the document declares `q`, `indoor` and `z` in that order, and `indoor` goes back: `queryParams` is `[q, indoor, z]`. An IR without that key is an IR of an older version of the parser, and a parameter that moves then goes after the others. A parameter whose name is in `publicClientOmitFields` does not go back: it leaves the operation, so that no emitter sends it in the URL (see [Parameters a public client never sends](#parameters-a-public-client-never-sends)). `queryParamOrder` then has no such name.

A parameter that the iterator of the operation sends does not go to the body: `param` and `limitParam` of `Operation.pagination`. The parser reads the pagination from the query parameters of the document, and the run does not read it again. An emitter sends those parameters in the URL of each page, so they stay in `queryParams`.

Thus the two lists are those of the parser for the same document with the unmarked variants deleted by hand from the body. The parser reads the schema of the body, and the run has only the models. So the run moves a parameter only when the narrow step changes the answer of the models for its name. For two kinds of body the lists are not those of the document by hand:

- A model that holds the fields of each branch of a `oneOf`, for example `NewUser: { allOf: [Pet, { oneOf: [{ password }, { hash }] }] }`. The parser leaves a query parameter `password` in `queryParams`, because only one branch declares the property. The models do not tell such a field from a field of each value. While `NewUser` is the body before and after the narrow step, `password` stays in `queryParams`. When the run narrows `oneOf [NewUser, Cat]` to `NewUser`, or drops a body and then reads `NewUser`, it moves `password` to `bodyOwnedQueryParams`. A model that dispatches on a discriminator with a `mapping` for a part of its variants is such a model too: the IR holds only the variants of the `mapping`.
- A property that no model of the body holds: a property beside a `oneOf` of `$ref`s in an inline body, and a property written `false`. The parser reads the name from the schema. The run moves no parameter for such a property when it drops a media type.

A parameter of the iterator is a third exception: for the document by hand, the body owns it, and the parser finds no iterator.

## Fields a public client never sends

Name them in the config:

```ts
export default {
  publicClientOmitFields: ["client_secret"],
};
```

They are removed from each model that a request body of a kept operation reaches, in every media type; and from the hints' `defaults`, `inferFromClient`, `exposedParams` and `optionalParams`. The generated methods neither read them from the client configuration nor accept them as parameters. A query, header or cookie parameter of a kept operation with such a name is removed too (see [Parameters a public client never sends](#parameters-a-public-client-never-sends)).

A request body reaches a model through each reference, to each depth: a variant of a union, a base (`allOf`), the type of a field, the items of an array, the values of a map (`additionalProperties`), an entry of a discriminator mapping. So no model that a request body of the surface reaches has an omitted field. For example:

```yaml
components:
  schemas:
    Holder: # the request body of a kept operation
      type: object
      properties:
        pet: { $ref: "#/components/schemas/Pet" }
    Pet:
      type: object
      properties:
        name: { type: string }
        client_secret: { type: string }
```

With `publicClientOmitFields: ["client_secret"]`, `Pet` has the field `name` only. The same holds for a body that is an array (`Pet[]`) or a map of `Pet`, and for a model that the body reaches through `Pet`.

The run reads each model without its omitted fields. So a body does not reach a model that only an omitted field refers to: with a field `client_secret: { $ref: Key }`, the field leaves, and the run does not change `Key` for it.

An entry of a discriminator `mapping` is a reference in each union: in a `oneOf` component, and in a `oneOf` that a property writes inline. That holds also for an entry that names a schema outside the variants. For example, the property `either` of `Holder` is `oneOf: [Dog]` with the `mapping` `{ dog: Dog, cat: Cat }`. `Cat` then loses `client_secret` for the request, as `Dog` does. When a response reads `Cat`, the entry names the copy: `cat: CatPublicClient`. A response reads a schema also when it names that schema only in the `mapping` of a `oneOf` that it writes inline. The schema then keeps `client_secret` for the response, and the request gets the copy.

A `discriminator` names a property of each variant of its union. When that property is in `publicClientOmitFields`, each variant that a request body reaches loses it. So the union loses its `discriminator` for the request, with the `mapping`: a `oneOf` component, and a `oneOf` that a body or a property writes inline. The rule is the same in each place of such a `oneOf`: the body, a property, the items of an array, the values of a map. The union keeps its variants. For example, `AnyPet` is `oneOf [Dog, Bird]` with `discriminator: { propertyName: kind }`. With `publicClientOmitFields: ["kind"]`, the request body `AnyPet` has no discriminator, and `Dog` and `Bird` have no field `kind`. A response that reads `AnyPet` keeps the discriminator: the request then gets the copy `AnyPetPublicClient`, which has none. Each schema that the `mapping` names still loses the omitted fields for the request. One kind of model keeps its `discriminator`: an object model that dispatches to the schemas of its `mapping` and has no variants of its own (an `allOf` with a `oneOf` member, for example). The `mapping` is the one place that names its variants.

A member of a group of `x-mutually-exclusive-body-groups` with such a name leaves the group too, in each kept operation. The variant of the group stays with its other members, as a variant model stays without the field. A group of `x-mutually-exclusive-parameter-groups` loses a member with such a name by the same rule (see [Parameters a public client never sends](#parameters-a-public-client-never-sends)). So two groups that had the same `wrapperName` keep it: each of them loses the same members. A member that stays has the type of the field of the model without the omitted fields. When the run copies the model that the type names, the member refers to the copy, as the field does.

A model that a request body reaches and that a response also uses keeps its fields there: the request gets a copy named `<Name>PublicClient` with the fields removed. Every reference that a request body reaches points at the copy: the body itself, a variant, a base, a field of another model, and a `split` hint's `targetVariant`. In the example above, when a response returns `Pet`, the run gives `PetPublicClient` with the field `name`, and `Holder.pet` refers to `PetPublicClient`. `Pet` keeps `client_secret` for the response. An error, a parameter and a response header read a model as a response does. A parameter that the run removes is not such a reader. A model only a request uses is changed in place, so the public SDK keeps its type names.

A union that a body writes inline does not keep a `discriminator` on such a field, in each media type: the variants that the body sends do not have the field. The union keeps its variants and its `compositionKind`. A `oneOf` component that a request body reaches follows the same rule.

A narrowed body can read a copy of a variant, of a base or of a model in a field: `DogPublicClient`, `HomePublicClient` (see [A deeper reference from a narrowed body](#a-deeper-reference-from-a-narrowed-body)). Such a copy is a model that a request body reaches, so it loses the omitted fields as each other model does. For example, an operation that carries the mark sends `Home`, and a narrowed body reaches `HomePublicClient` through a field of `Dog`. `Home` and `HomePublicClient` then have no `client_secret`. No response reads such a copy, so it changes in place and keeps its name.

### Parameters a public client never sends

A public client does not send such a value outside the body either. So each kept operation loses each query parameter, each header parameter and each cookie parameter with a name of `publicClientOmitFields`:

```yaml
/token:
  get:
    x-public-client: true
    parameters:
      - { name: client_secret, in: query, schema: { type: string } } # removed
      - { name: client_secret, in: header, schema: { type: string } } # removed
      - { name: code, in: query, schema: { type: string } } # stays
```

With `publicClientOmitFields: ["client_secret"]`, `GET /token` has the query parameter `code` only. No emitter writes `client_secret` into the URL, a header or a cookie.

| Where the operation has the parameter                              | On the public-client surface |
| ------------------------------------------------------------------ | ---------------------------- |
| `queryParams`, `headerParams`, `cookieParams`                      | removed                      |
| `bodyOwnedQueryParams`: a query parameter that the body owns       | removed                      |
| a member of a group of `x-mutually-exclusive-parameter-groups`     | removed from the group       |
| `pathParams`                                                       | stays                        |
| a query parameter that `pagination` names: `param` or `limitParam` | stays                        |

The rules:

- The run reads each parameter of a kept operation: a parameter of the operation, a parameter of its path item, and a `$ref` to `components.parameters`.
- A required parameter leaves too, as a required field of a body does.
- The name is compared as written, as the name of a field. A header `Client-Secret` does not have the name `client-secret`.
- A path parameter stays. The URL has no value without it.
- A query parameter that the iterator of the operation sends stays: the `param` and the `limitParam` of `Operation.pagination`. The parser reads the response of such an operation for that iterator. To remove the parameter, turn the pagination of the operation off: `strategy: none` in `x-pagination`, or in the `pagination` of its operation hint.
- A group of `x-mutually-exclusive-parameter-groups` loses the member by the rule for a body group. The variant stays with its other members, a variant without a member leaves, and a group without a variant leaves. A member that is a path parameter stays. An IR that was written to JSON gives the same groups: the run then finds the parameter of a member by its name, as the parser does. A group that keeps such a member can have the `wrapperName` of a group that loses it. Each of those groups that changes then gets the name `<operation>_<group>` (see [Parameter groups and query parameters of a narrowed body](#parameter-groups-and-query-parameters-of-a-narrowed-body)).
- A parameter that leaves is not a reader of a model. For example, a query parameter `client_secret` has the type `Leaf`, and a request body reaches `Leaf`. Only that body reads `Leaf` then, so `Leaf` changes in place, and the run makes no copy of it.

Thus each kept operation has the parameters, the groups and the body models that it has for the same document without those parameters. Only the `wrapperName` of a group can differ, because the parser names the groups of that document from other members.

Two things stay. The run does not read the parameters of a callback: the API sends that request. And `Operation.injectIdempotencyKey` stays: the `Idempotency-Key` header is not a parameter of the IR.

### A `oneOf` component with two copies

One `oneOf` component can need two copies in one run:

- the copy with the public variants only, for the bodies of the operations kept through their variants (see [A `oneOf` component with more than one reader](#a-oneof-component-with-more-than-one-reader));
- the copy with every variant and without the omitted fields, when a reader outside the request bodies (a response, for example) also reads the component. A body that sends every variant refers to this copy: the body of an operation that carries `x-public-client: true` itself, for example.

The first copy keeps the name `<Name>PublicClient`. The second copy gets the name `<Name>PublicClientAllVariants`:

```yaml
paths:
  /token:
    post:
      x-public-client: true # public as a whole: sends every variant of Grant
      requestBody:
        content:
          application/json:
            schema: { $ref: "#/components/schemas/Grant" }
  /token/exchange:
    post: # public with CodeGrant only; returns Grant
      requestBody:
        content:
          application/json:
            schema: { $ref: "#/components/schemas/Grant" }
      responses:
        "200":
          content:
            application/json:
              schema: { $ref: "#/components/schemas/Grant" }
components:
  schemas:
    Grant:
      oneOf:
        - $ref: "#/components/schemas/PasswordGrant" # declares client_secret
        - $ref: "#/components/schemas/CodeGrant" # declares client_secret; carries x-public-client: true
```

With `publicClientOmitFields: ["client_secret"]`, the run gives three models for `Grant`:

| Model                          | Variants                                             | Reader                                 |
| ------------------------------ | ---------------------------------------------------- | -------------------------------------- |
| `Grant`                        | `PasswordGrant`, `CodeGrant`                         | the response of `POST /token/exchange` |
| `GrantPublicClientAllVariants` | `PasswordGrantPublicClient`, `CodeGrantPublicClient` | the body of `POST /token`              |
| `GrantPublicClient`            | `CodeGrantPublicClient`                              | the body of `POST /token/exchange`     |

`Grant` and its variants keep `client_secret` for the response. `PasswordGrantPublicClient` and `CodeGrantPublicClient` do not have `client_secret`. The run strips a variant once, and the two copies of `Grant` refer to that one model. The discriminator mapping of each copy names the variants of that copy.

The names follow one rule:

- The copy with the public variants only is always `<Name>PublicClient`.
- The copy without the omitted fields is `<Name>PublicClient` too. It is `<Name>PublicClientAllVariants` only when a request body of the surface sends the copy with the public variants of the same component.
- The two rules are the same for a model that refers to the component (see [A deeper reference from a narrowed body](#a-deeper-reference-from-a-narrowed-body)). When `CodeGrant` has a field of type `Grant`, the narrowed body reads `CodeGrantPublicClient`, which refers to `GrantPublicClient`. The body that sends every variant then reads `CodeGrantPublicClientAllVariants`, which has the fields of `CodeGrant` without the omitted fields, and which refers to `GrantPublicClientAllVariants`.
- A further form of a model for the narrowed bodies is `<Name>PublicClientFor<A>And<B>`, with and without `publicClientOmitFields` (see [Two forms of one model](#two-forms-of-one-model)).

Thus the name of a copy comes from the name of the component and from the copies that the surface needs of it. The order of the paths, the operations and the components does not change a name. Without `publicClientOmitFields`, the document above gives `Grant` for `POST /token` and `GrantPublicClient` for `POST /token/exchange`. When you add `publicClientOmitFields`, `POST /token/exchange` keeps `GrantPublicClient`.

## A name that the document already has

The run stops when the document already has a model or an enum with the name that a copy needs. Models and enums are one namespace of types: an emitter can write the two into one directory or one module. Thus a copy does not take the name of a model, and it does not take the name of an enum. The error gives the model that needs the copy, the name, and the kind of the type that has the name. A copy that the same run made is not such a type. A copy that an earlier run made does not stop a later run either (see [A run over a narrowed surface](#a-run-over-a-narrowed-surface)).

The rule is the same for each copy name: `<Name>PublicClient` for the copy with the public variants only and for the copy of a model that refers to it, `<Name>PublicClient` for the copy without the omitted fields, `<Name>PublicClientAllVariants`, and `<Name>PublicClientFor<A>And<B>` for a further form. The run reads each model and each enum of the document. A type that no kept operation reads stops the run too.

The run also stops when two copies of one run get one name. That occurs only when a name of the document holds a word of a copy name. For example, `Den` has one further form for the component `CatAndDog` and another one for the components `Cat` and `Dog`: each of the two is `DenPublicClientForCatAndDog`.

The parser gives a name to each inline enum, and that name can be the name of a copy:

```yaml
paths:
  /apps:
    post:
      x-public-client: true # sends App and returns App
components:
  schemas:
    App:
      type: object
      properties:
        client_secret: { type: string }
        public_client: # an inline enum: the parser names it AppPublicClient
          type: string
          enum: [native, browser]
```

With `publicClientOmitFields: ["client_secret"]`, the run needs a copy of `App` named `AppPublicClient`, and it stops:

```
public-client: App is both request and response surface and would be copied as AppPublicClient, but an enum of that name already exists: the field public_client of App refers to it
```

`AppPublicClient` is not a key of the document: the parser derived it from the model `App` and the property `public_client`. So the error also gives the first place of the document that refers to the type, and you find the schema there. The places of the models come first, then those of the operations, then those of the webhooks. For an inline enum of a parameter, the error gives the parameter and its operation. When no place refers to the type, the error ends with `already exists`.

To continue, give another name to the type that has the name. `schemaNameTransform` in the config does that:

```ts
export default {
  publicClientOmitFields: ["client_secret"],
  schemaNameTransform: (name) =>
    name === "AppPublicClient" ? "AppClientKind" : name,
};
```

### A reference to a name that the document does not have

The run also stops when a reference of the document uses the name that a copy needs, and the document has no model and no enum of that name. A discriminator mapping can be such a reference: it can name a schema that the document does not have.

```yaml
components:
  schemas:
    NewPet: # one operation sends it narrowed, and a response reads it
      oneOf:
        - $ref: "#/components/schemas/Dog" # x-public-client: true
        - $ref: "#/components/schemas/Cat"
      discriminator:
        propertyName: kind
        mapping:
          dog: Dog
          cat: Cat
          ghost: NewPetPublicClient # the document has no such schema
```

The run needs the copy `NewPetPublicClient`, and it stops:

```
public-client: NewPet is sent with its public variants only by one operation and read with every variant by another reader, and would be copied as NewPetPublicClient, but the discriminator mapping of NewPet refers to that name, and no model and no enum of the document has it
```

Without the stop, the mapping reads the copy, and a second run over the result makes a copy of that copy (`NewPetPublicClientPublicClient`). To continue, correct the reference: give it the name of a schema that the document has, or remove it.

The run reads each reference of the document: those of each model, of each operation and of each webhook. A reference of an operation that the surface drops stops the run too, as a type that only such an operation reads does. A reference with a name that no copy needs does not stop the run.

A later run over a surface reads the references that the surface has (see [A run over a narrowed surface](#a-run-over-a-narrowed-surface)). An earlier run removes the references of each operation that it drops. Such a reference does not stop the later run.

## A run over a narrowed surface

The input of a run can be the surface of an earlier run. A caller of the `generate` API does that when it narrows a spec with `toPublicClientSurface`, and then gives the result to `generate` with `publicClient: true`. The commands of the CLI narrow the full spec one time.

A later run with the same options changes nothing. A later run can also have more names in `publicClientOmitFields` than the run before it. The result is then the result of one run over the full spec with the names of all the runs: the same models in the same order, the same bodies and the same hints.

For example, take the document of [A `oneOf` component with two copies](#a-oneof-component-with-two-copies):

| Run                                                         | Models for `Grant`                                           |
| ----------------------------------------------------------- | ------------------------------------------------------------ |
| the first run, without `publicClientOmitFields`             | `Grant`, `GrantPublicClient`                                 |
| the second run, over that surface, with `["client_secret"]` | `Grant`, `GrantPublicClientAllVariants`, `GrantPublicClient` |
| one run over the full spec, with `["client_secret"]`        | the same three models                                        |

The run finds the copies of an earlier run in the models. A model `<Name>PublicClient` is such a copy when these three statements are true:

- The models hold `<Name>`.
- Only request bodies of operations kept through their variants read it, and one of them reaches it.
- It has the content of `<Name>`, with every variant or with the public variants only. A reference in it can name a copy where `<Name>` names the model. The copy of an alias of a union component has the content of the alias, with the mapping entries and the fields of the public variants only (see [An alias of a union component](#an-alias-of-a-union-component)).

A model with the name of a further form (`<Name>PublicClientFor<A>And<B>`) is such a copy too, by the same three statements, when the models hold each `oneOf` component that the name gives. A reference to such a model is a reference to a copy of `<Name>` in the third statement.

The run then reads that model as the copy with the public variants. So the copy of `<Name>` without the omitted fields is `<Name>PublicClientAllVariants`, and the run does not stop on the name `<Name>PublicClient`. Each model that a request body reaches loses the omitted fields in a later run too, a copy of an earlier run included (see [Fields a public client never sends](#fields-a-public-client-never-sends)). Thus a later run does not leave an omitted field in a copy that an earlier run made.

A model of that name with other content is a model of the document. It stops the run when a copy needs its name, with the error of [A name that the document already has](#a-name-that-the-document-already-has).

A parameter follows the rule too. When a run drops the media type that owned a query parameter, the parameter goes back to `queryParams` (see [Parameter groups and query parameters of a narrowed body](#parameter-groups-and-query-parameters-of-a-narrowed-body)). A later run with the name of that parameter removes it from `queryParams`, as one run removes it from the operation (see [Parameters a public client never sends](#parameters-a-public-client-never-sends)).

Three things can differ between the result of several runs and the result of one run. The result of several runs still hides each parameter that the result of one run hides, and each field in each model that a request body reaches.

The first one is a model that no kept operation reads. A body can reach a model only through a field that a later run omits: `Safe` has a field `client_secret` of type `Key`, and `Key` declares `note`. A run with `["note"]` reaches `Key` and removes `Key.note`. A later run with `["client_secret"]` removes the field of `Safe`, and no body reaches `Key` then. One run with the two names does not reach `Key`, and leaves it as written. The models that the kept operations reach are the same in the two results.

The same holds for a model that only a discriminator `mapping` names, outside the variants of its union. A run with the name of the discriminator property removes the `discriminator` and its `mapping` from the request (see [Fields a public client never sends](#fields-a-public-client-never-sends)). A later run with another name does not reach that model then, and one run with the two names does. No request body of the two results refers to the model.

The second one is the name of a model that a parameter with an omitted name reads. A query parameter `client_secret` has the type `Leaf`, and a request body reaches `Leaf`. A run without that name reads the parameter as a reader of `Leaf`, and gives the body a copy, `LeafPublicClient`. A later run with the name removes the parameter, and the body keeps the copy. One run with the name changes `Leaf` in place. The body has the same content in the two results.

The third one is the `wrapperName` of a group. A group of parameters keeps a path parameter `client_secret` and loses `code`, and a body group with the same `wrapperName` loses the two. One run with the two names changes the two groups, and each gets the name `<operation>_<group>`. With one name in each run, the first run changes the body group only, and the group of parameters keeps its `wrapperName`. In the two results, one `wrapperName` has one list of members.

## A `modelHints` entry for a copy

A copy is a model of the public-client SDK only: `<Name>PublicClient`, `<Name>PublicClientAllVariants` or `<Name>PublicClientFor<A>And<B>`. With `--public-client`, a key of `modelHints` is valid when it names a model of the document or a copy that the run makes. The hint places the copy, as it places each other model:

```ts
export default {
  publicClientOmitFields: ["client_secret"],
  modelHints: {
    GrantPublicClient: "Sessions",
    GrantPublicClientAllVariants: "Sessions",
  },
};
```

Take the document of [A `oneOf` component with two copies](#a-oneof-component-with-two-copies), with one more service, `Sessions`. An emitter that places models with `assignModelsToServices` then puts the two copies of `Grant` with the models of `Sessions`. Without the two hints, the copies are with the models of the service of `POST /token`. The emitter gets the hint in `EmitterContext.modelHints`, and the copy in `EmitterContext.spec.models`.

- A copy with no hint of its own is placed by the default assignment: the first service that refers to it gets it. A copy does not take the hint of the model that it copies. With `modelHints: { Grant: "Sessions" }`, `Grant` moves, and `GrantPublicClient` stays with the service of the request body that sends it. Give the copy its own key to move it.
- The value of a hint is a service of the full document, as it is for each other model. Thus a hint can name a service that the surface drops.
- A key that names no model of the document and no copy stops the run: `ConfigError: modelHints: unknown model "GrantPublicClientAllVariants"`. The name of a copy that the config does not make is such a key. For example, a run makes `GrantPublicClientAllVariants` only with `publicClientOmitFields`.
- Without `--public-client`, the run makes no copy, and the entry of a copy places no model. The key is valid there too. Thus one config file serves the full run and the public-client run. See [One config for the two runs](#one-config-for-the-two-runs).

`oagen generate --public-client` and the retry of `oagen verify --public-client` read `modelHints` in this way. `oagen resolve` does not read `modelHints`.

## A `fieldHints` entry for a copy

The parser applies `fieldHints` before the narrow step makes a copy. Thus a copy has the domain names of the model that it copies. With `--public-client`, a key of `fieldHints` can also name a copy that the run makes, and the copy then gets the domain names of its own key:

```ts
export default {
  publicClientOmitFields: ["client_secret"],
  fieldHints: {
    CodeGrant: { grant_type: "grantType" },
    CodeGrantPublicClient: { grant_type: "kind" },
  },
};
```

Take the document of [A `oneOf` component with two copies](#a-oneof-component-with-two-copies), where each variant also has a field `grant_type`. A response reads `CodeGrant`, so the request bodies send the copy `CodeGrantPublicClient`, which has no `client_secret`. The emitter gets `grant_type` with `domainName: "grantType"` on `CodeGrant`, and with `domainName: "kind"` on `CodeGrantPublicClient`.

- A copy with no key of its own has the names of the model that it copies. With only the entry for `CodeGrant`, the two models have `grantType`.
- An entry gives a name to one model. The key of a copy does not change the model that it copies, and it does not change a second copy of that model.
- A key that names no model of the document and no copy stops the run: `ConfigError: fieldHints: unknown model "CodeGrantPublicClient"`. The name of a copy that the config does not make is such a key. For example, a run makes `CodeGrantPublicClient` only with `publicClientOmitFields`.
- A name below a key must be the wire name of a field of that model. A copy does not have the fields of `publicClientOmitFields`. Thus `CodeGrantPublicClient: { client_secret: "secret" }` stops the run, and the message gives the fields of the copy. The same entry for `CodeGrant` is valid.
- A key for a model that the surface drops is valid, as in a full run. So is an entry for a field that the run removes from a model in place.

Without `--public-client`, the run makes no copy, and the entry of a copy gives no domain name. The key is valid there too, and each name below it must be a field of the copy, as with the flag. Thus one config file serves the full run and the public-client run. See [One config for the two runs](#one-config-for-the-two-runs), and [The check of `fieldHints`](../cli.md#the-check-of-fieldhints) for the rule of a full run.

A new domain name can end a base relation, for a copy as for a model of the document. A field that the SDK shows with another name than the base does is another field (`Model.bases`). For example, each variant of `Grant` is an `allOf` of `BaseGrant` and its own fields. `BaseGrant` has `client_secret` and `grant_type`, and `CodeGrant` adds `code`. The run then makes `BaseGrantPublicClient`. `CodeGrantPublicClient` extends it, and takes `grant_type` from it.

| The entries                                                          | `CodeGrantPublicClient`                                                   |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `CodeGrantPublicClient: { code: "authCode" }`: a field of its own    | Keeps the base. `code` has the name `authCode`.                           |
| `CodeGrantPublicClient: { grant_type: "kind" }`: a field of the base | Drops the base. `grant_type` is a field of its own, with the name `kind`. |
| `BaseGrantPublicClient: { grant_type: "kind" }`: the base only       | Drops the base. `grant_type` is a field of its own, with no domain name.  |
| The two entries for `grant_type`, with one name                      | Keeps the base. The two fields have the name `kind`.                      |

The parser gives a model of the document the same result for the same entries. In the third row, each copy that extended `BaseGrantPublicClient` drops it. No model extends it then, and no request body sends it, so the SDK does not hold it.

A new name in a model below a field can end the relation too. The parser gives an inline object below a field of `BaseGrant` one model for each model that has the field: `BaseGrantMeta` and `CodeGrantMeta`. A run can copy the two. An entry for `CodeGrantMetaPublicClient` only then gives the field of `CodeGrantPublicClient` another type than the field of its base has, and the copy drops the base. Give the two copies the same entry to keep the relation.

One case differs from the parser: a base that is a union (a `oneOf` component). The run drops such a base when a field of one of its variants has another domain name than the field of the model. The parser can keep the base when a second variant has the same name. A base that the run drops costs an emitter nothing: the model has each field itself.

`oagen generate --public-client` and the retry of `oagen verify --public-client` read `fieldHints` in this way. `oagen resolve` shows no domain name: it does not read the key of a copy, and it does not check the entries.

## The `targetVariant` of a `split` wrapper

`oagen generate`, `oagen resolve` and the retry of `oagen verify` stop on a `split` wrapper whose `targetVariant` names no variant of the request body of its operation. See [The `targetVariant` of a `split` wrapper](../cli.md#the-targetvariant-of-a-split-wrapper) for the rule of a full run. With `--public-client`, the check reads the variants of the full document for each operation. It also reads the variants of the surface, for an operation where the run keeps each wrapper as written.

Take the document of [A `oneOf` component with two copies](#a-oneof-component-with-two-copies), with `publicClientOmitFields: ["client_secret"]`. `POST /token` carries the mark, and its body sends the copies `PasswordGrantPublicClient` and `CodeGrantPublicClient`. The run keeps `POST /token/exchange` through `CodeGrant`.

| The `targetVariant` of the wrapper                 | On `POST /token`   | On `POST /token/exchange`                         |
| -------------------------------------------------- | ------------------ | ------------------------------------------------- |
| `CodeGrant`, `CODEGrant`: a variant with the mark  | The wrapper stays. | The wrapper stays.                                |
| `PasswordGrant`, `PASSWORDGrant`: without the mark | The wrapper stays. | The wrapper leaves the operation with no message. |
| `CodeGrantPublicClient`: the copy of a variant     | The wrapper stays. | The run stops.                                    |
| `Grant`, `Token`, `Nope`: no variant of the body   | The run stops.     | The run stops.                                    |

- **A name in another case.** One rule gives the model that a `targetVariant` names: a model with that name, or the one model that differs from it only in case. The check, the narrow step and the snippets use it, so the name is one model in each run: in a full run, on an operation with the mark, and on an operation that the run narrows. The wrapper stays where the name of the document stays, and it keeps the name as written. Where the run points a wrapper at the copy of its variant, it does that for the two names: `CodeGrant` and `CODEGrant` each become `CodeGrantPublicClient` in the table. A name that is the name of another model of the spec is that model: with a model `Codegrant` beside the variant `CodeGrant`, a wrapper that names `Codegrant` stops the run, because that model is no variant of the body.
- **An operation that carries the mark.** The run keeps each wrapper of such an operation. Thus a wrapper can name a variant of the body in the surface: a copy. The run makes the copy `CodeGrantPublicClient` only with `publicClientOmitFields`. Without it, and in a full run, that name is no variant, and the run stops.
- **An operation that the run keeps through its variants.** The run keeps a wrapper of such an operation when its `targetVariant` names a variant of the document with the mark. It then points the wrapper at the copy of that variant. The run does not keep a wrapper by the name of the copy: no variant of the document has that name. So it stops, and the message gives the names to write:

  ```
  ConfigError: operationHints: the split wrapper "exchange_copy" of "POST /token/exchange" names "CodeGrantPublicClient", a variant of the request body in this run only. This run keeps "POST /token/exchange" through its variants, and it keeps a wrapper by the name that the document gives a marked variant: CodeGrant.
  ```

- **A variant without the mark.** A wrapper that names it is valid, because a full run with the same config writes that wrapper. The public-client run drops it from a narrowed operation with no message, in each case of the name.
- **An operation that the run drops.** Its hint is checked against the full document, as in a full run.

So a config whose wrappers each name a variant of the document passes the full run and the public-client run, or stops the two. Each wrapper that the surface keeps names a variant of the body of its operation in the surface.

Two wrappers pass the check and leave a narrowed operation with no message. One names a variant of an inner union: a variant of the body that is a `oneOf` itself. The other is a wrapper of an operation with a media type that is one model and not a union: the check accepts each model there. The run keeps only the wrappers that name a marked variant that the union of the body lists itself.

## One config for the two runs

One config file can serve `oagen generate` and `oagen generate --public-client`. A hint for a copy does not stop the full run:

```ts
export default {
  publicClientOmitFields: ["client_secret"],
  modelHints: {
    Grant: "Sessions",
    GrantPublicClient: "Sessions",
  },
  fieldHints: {
    CodeGrant: { grant_type: "grantType" },
    CodeGrantPublicClient: { grant_type: "kind" },
  },
  operationHints: {
    "POST /token": {
      split: [{ name: "create_with_code", targetVariant: "CodeGrant" }],
    },
  },
};
```

Take the document of [A `oneOf` component with two copies](#a-oneof-component-with-two-copies), with one more service, `Sessions`:

| The entry                                                       | `oagen generate --public-client`                                | `oagen generate`                           |
| --------------------------------------------------------------- | --------------------------------------------------------------- | ------------------------------------------ |
| `modelHints: { Grant: "Sessions" }`                             | Places `Grant`.                                                 | Places `Grant`.                            |
| `modelHints: { GrantPublicClient: "Sessions" }`                 | Places the copy.                                                | Passes the check, and does nothing.        |
| `fieldHints: { CodeGrantPublicClient: { grant_type: "kind" } }` | Gives `grant_type` of the copy the name `kind`.                 | Passes the check, and does nothing.        |
| The `split` wrapper with `targetVariant: "CodeGrant"`           | Writes `create_with_code` for the copy `CodeGrantPublicClient`. | Writes `create_with_code` for `CodeGrant`. |

**`modelHints` and `fieldHints`.** A key is valid when it names a model of the document, or a copy that a public-client run makes with the same config. The rule is the same in the two runs:

- A full run makes no copy. It gets the names of the copies from the document and from `publicClientOmitFields`, and only when a key names no model of the document. The full SDK is the SDK of the same config without the entries of the copies.
- A key that names no model and no copy stops each run with the same message. The name of a copy that the config does not make is such a key: `TokenPublicClient`, or `GrantPublicClientAllVariants` in a config with no `publicClientOmitFields`.
- The value of an entry is checked in each run. `modelHints: { GrantPublicClient: "Nope" }` stops the two runs: `unknown service "Nope" for model "GrantPublicClient"`. `fieldHints: { CodeGrantPublicClient: { client_secret: "secret" } }` stops the two runs too, because the copy does not have that field.
- A public-client run can stop on the document itself (see [A name that the document already has](#a-name-that-the-document-already-has)). Such a config makes no copy. A full run does not stop on that error, and it reads the name of a copy as an unknown model.

`oagen generate` and the retry of `oagen verify` follow this rule, with and without `--public-client`.

**`split`.** A wrapper is a method of each SDK that has its operation, so a run cannot ignore it. Write the name that the document gives the variant: `CodeGrant`. The full run writes the wrapper for that model, and the public-client run points the wrapper at the copy of the variant. The name of a copy in `targetVariant` is valid only with `--public-client`, on an operation that carries the mark (see [The `targetVariant` of a `split` wrapper](#the-targetvariant-of-a-split-wrapper)). A full run stops on it, and the message gives the names of the document:

```
ConfigError: operationHints: the split wrapper "create_with_code" of "POST /token" names "CodeGrantPublicClient", a model that only a --public-client run has. A run without --public-client writes the wrapper too. The request body of "POST /token" has the variants: PasswordGrant, CodeGrant.
```

`oagen generate`, `oagen resolve` and the retry of `oagen verify` give that message.

**An entry for one run only.** To give an entry to one of the two runs, give each run its own config file (`--config`), or read the command line in the config:

```ts
const publicClient = process.argv.includes("--public-client");

export default {
  modelHints: {
    ...(publicClient ? { Grant: "Sessions" } : {}),
  },
};
```

## The names of an existing SDK

`oagen generate --public-client --api-surface <surface>` keeps the names of an existing SDK. The compat overlay maps each model of the run to a type of that SDK, and an emitter writes the model below the name of that type. The overlay reads the surface, and it holds a name for the models that the public-client SDK holds: the models of step 2 in [What the run does](#what-the-run-does).

Take the document of [A `oneOf` component with two copies](#a-oneof-component-with-two-copies), with `publicClientOmitFields: ["client_secret"]`. The existing public-client SDK has its own names for three types:

| Model of the run               | Type of the existing SDK | How the overlay finds it                       |
| ------------------------------ | ------------------------ | ---------------------------------------------- |
| `GrantPublicClientAllVariants` | `AllGrantOptions`        | the type of the body of `POST /token`          |
| `GrantPublicClient`            | `ExchangeOptions`        | the type of the body of `POST /token/exchange` |
| `CodeGrantPublicClient`        | `CodeGrantOptions`       | the fields of the model                        |
| `Grant`                        | `Grant`                  | the type that `POST /token/exchange` returns   |

The run writes each of the four models below the name of its type. The overlay finds a type in two ways, as in a full run:

- the type of a request body or of the response of an operation, when `--output` holds the `.oagen-manifest.json` of an earlier run;
- the name of the model, with any number of fields, or the fields of a model with two fields or more. A type with another name must have three fields or more in common with the model, and 60 % or more of the fields of the two. When two models fit one such type, the model with the better score gets it. The score is the number of fields that the model and the type have in common, divided by the number of fields of the two.

Three rules follow from the spec that the overlay reads:

- A copy is a model of the run, so the overlay can give it a name. The model that a copy replaces in a body keeps its own name: `Grant` is `Grant`, and not the type of the body of `POST /token`.
- A request body that lost a field of `publicClientOmitFields` is matched by the fields that it keeps.
- A model that only a confidential operation reaches is not a model of the run, and it gets no name. It still takes part in the match, as it does in a full run: the full run writes it. A model that no operation of the document reaches takes no part, because no run writes it. Thus its own type of the baseline stays with it: the surface of the full SDK holds `AdminSession`, and a model of the run with the same fields (`Session`) does not get the name `AdminSession`. A model that the document and the surface hold unchanged gets the name that the full document gives it. One case is different: the model gets a type that has the name of a model that the run does not write. A full run writes that second model, so the first model keeps its own name there.

### One name for one model

The overlay gives one name to one model, in a public-client run and in a full run (see [One SDK type for one model](../cli.md#one-sdk-type-for-one-model)). The baseline can be the surface of the full SDK: a user starts a public-client SDK beside the SDK that they ship. That SDK has one type, `Grant`, for the response and for the two bodies, and each grant in it has `client_secret`. The overlay then finds `Grant` for three models of the run: `Grant` and its two copies.

- A model that has the name of the baseline type as its own name keeps that name. `Grant` stays `Grant`, and each copy keeps its own name (`GrantPublicClient`, `GrantPublicClientAllVariants`).
- When two models get one type of the baseline, and none of them has that name in the document, the model that fits the type best keeps it: the model with the better score for the fields. Each other model keeps its own name. When the two fit the type equally, the first model of the document keeps it. A model is before its copies in the document. Thus, when a model and its copy fit a type equally, the model keeps the type.
- With `publicClientOmitFields`, a model that keeps an omitted field does not keep such a type when the type does not have the field (see [A type without an omitted field](#a-type-without-an-omitted-field)).

Thus the overlay changes names only, and no two models share a name. The type of a request body is the narrowed model, and it does not get a variant or a field that the run removed through a name of the baseline.

### A type without an omitted field

With `publicClientOmitFields`, a model of the run can keep an omitted field: a response reads `CodeGrant`, with `client_secret`. Such a model does not get, by its fields, a type of the baseline that does not have the field. That type is the type of a request body of the existing SDK, for example `CodeGrantOptions` with `client_id`, `code` and `grant_type`. The copy `CodeGrantPublicClient` gets it. Thus a type of the existing SDK does not get `client_secret` back. The overlay compares the names as it compares the fields: `client_secret` is `clientSecret`.

A match on a name does not read the fields. A baseline type with the name of a model is the type of that model, and so is the type of the body or of the response of an operation that one model has. When two models have one such type from two operations, the fields select the model (see [One name for one model](#one-name-for-one-model)).

`oagen verify --public-client` builds its overlays in the same way, with the same function. The SDK that its retry writes is the SDK that `oagen generate --public-client --api-surface` writes.

The overlay does not find a type for each model:

- A model with fewer than two fields has no match on its fields, and a union copy has no field. Such a model gets the type that has its own name. The overlay finds a type with another name for it only as a body or as the response of an operation. Without a manifest, the overlay has no operation to read. A union copy then keeps its own name when the existing SDK has another name for its type.
- The copy of the body of a second media type (`FormGrantPublicClient`) gets its type from the operation only when the SDK method has a parameter for that body. A method with one body type gives that type to one body. See [The request bodies of one operation](../cli.md#the-request-bodies-of-one-operation).
- The match on the fields gives a type to the model that fits it best, and to the first model of the document when two models fit it equally. A model that the SDK does not hold takes part in the match when the full SDK holds it. Thus it can take a type that a model of the SDK fits equally or less.

A full run has the first two limits, and its match on the fields works in the same way.

## What the run does

1. `toPublicClientSurface` narrows the spec: kept operations only, services with none dropped, webhooks dropped, union bodies and `split` hints narrowed, the fields of a narrowed component and the names of a hint narrowed with them, omitted fields stripped, and the parameters with their names removed.
2. Models and enums are pruned to the ones the kept operations reach. The blanket that keeps every discriminated model in a full run is off.
3. Emitters run as usual over the narrowed spec. `EmitterContext.publicClient` is `true`, for an emitter that wants to adjust what it says about credentials.
4. The manifest records the mode. A directory generated with `--public-client` holds only the public surface, and a run in the other mode refuses to write over it: prune removes whole files only, and a merged file could keep members the other mode never writes. Delete the files the manifest lists and the manifest itself, or use a separate output directory. The guard reads the manifest on its own, so `--no-prune` does not skip it; a directory that holds generated files but no manifest is not checked, so start a public SDK from an empty directory or one with a manifest.

The emitter gets the models and the enums of step 2, and no other. The emitter context (`ctx.spec`) and the spec of each emitter method hold those types only. For example, `GET /pets` carries the mark and reads the enum `ProfileConnectionType`. `GET /admin/owners` carries no mark and reads the enum `ConnectionType`, which has the same values. An emitter that writes one enum for each set of values finds `ProfileConnectionType` only, so the SDK does not get the name `ConnectionType`. A full run follows the same rule: its emitter gets the types that the full run writes, and no other.

`oagen verify --public-client` reads the same narrowed surface for the compat and staleness checks, and for the compat overlay (see [The names of an existing SDK](#the-names-of-an-existing-sdk)). Its retry gives `generate` the full spec and the hints of the config with `--public-client` set, as `oagen generate --public-client` gets them. A patched SDK thus stays public, and a `modelHints` entry can place a model on a service the surface drops.

The two checks hold the models and the enums of step 2, and no other. A baseline can hold more: the surface of the full SDK holds each type of a confidential operation. Such a type is out of scope, so `oagen verify --public-client` does not report it as removed. With `--old-spec`, a type is stale only when the public-client SDK of the old spec held it. See [`oagen verify`](../cli.md#oagen-verify).

A model of step 2 is in scope below its own name, and below the name that the compat overlay gives it. For the table of [The names of an existing SDK](#the-names-of-an-existing-sdk), the scope holds `GrantPublicClient` and `ExchangeOptions`, and `CodeGrantPublicClient` and `CodeGrantOptions`. If the SDK loses `ExchangeOptions`, `oagen verify --public-client` reports `symbol_removed`, and the retry writes the type again. Before, the scope held the names of the surface only, and the loss passed.

A stale symbol can still be in the spec: an operation that lost `x-public-client: true`, or a type that only such an operation reads. The message of the staleness check then says `is in the OpenAPI spec, but it is not on the public-client surface`. For a symbol that left the spec, the message is `is no longer defined in the OpenAPI spec`, as for a full SDK.

`oagen resolve --public-client` prints the narrowed operation table, so the surface can be reviewed before an SDK is generated.

## What it does not do

The hand-maintained runtime (client, configuration, transport) is the consumer's. A public SDK still needs a configuration without a key and a transport that sends no `Authorization` header when there is none.
