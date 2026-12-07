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

This page writes `oneOf`. The run does not read the keyword, so each rule for a `oneOf` body or a `oneOf` component is the rule for `anyOf` too. One rule is the exception: the type of a member of a body group, which the parser reads from `oneOf` branches only (see [Parameter groups and query parameters of a narrowed body](#parameter-groups-and-query-parameters-of-a-narrowed-body)). An `anyOf` body with a marked variant keeps the operation, and each of its media types keeps the marked variants only.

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

One body with a `discriminator` is not a union: the inline `oneOf` that the parser makes one object of (see [A body with more than one media type](#a-body-with-more-than-one-media-type)). The parser does not do that to an `anyOf`. An `anyOf` of the same variants is a union in each media type, and a marked variant keeps the operation.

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

The parser reads the mark, not the `--public-client` option. So the body of the first row is that union in a run without the option too. A document with no mark has the IR that it had: the parser reads one variant without the mark beside `null` as the model under a wrapper, as it reads that schema in a field.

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
| a `oneOf` with no marked variant (a `oneOf` component with no variant too) | dropped                              |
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

The parser reads `Operation.requestBody` from one media type of the document: `application/json`, then a `+json` type, then `multipart/form-data`, then `application/x-www-form-urlencoded`, then `application/octet-stream`, then `text/plain`. When that media type stays, `requestBody` does not move. When the run drops it, `requestBody`, `requestBodyEncoding` and `requestBodyContentType` are read from the media types that stay, in the same order. In the example they become the form body, `form-urlencoded` and `application/x-www-form-urlencoded`. When the parser reads none of the media types that stay (only `application/xml`, for example), the operation has no `requestBody`, and its body is in `requestBodyContents` only.

A dropped media type leaves nothing on the surface: `requestBodyContentTypes` and `requestBodyContents` do not list it, a `oneOf` component that only it refers to keeps every variant, and the run makes no copy for it. The surface is the surface of the same document without that media type.

`requestBodyDescription` is read with those three fields, from the media type that `requestBody` is read from now. So the four fields are those of the same document without the dropped media type. The one exception is the name of an inline variant, in the last item of the list below. Each entry of `requestBodyContents` holds what the run needs for that:

- `description` is the doc text that the body has when the document declares that media type alone. The `description` of the Request Body Object comes first, so that text stays. Without it, the text is the `description` on the schema of the media type. In the example, give the JSON schema `description: A cat or a bird.` and the form schema `description: A dog or a bird.`. Then `requestBodyDescription` of `POST /pets` is `A dog or a bird.`.
- `untypedSchema` says that an entry of type `unknown` declares a schema. The parser reads a JSON entry or a form entry only when it declares a schema. So an `application/vnd.pet+json` entry with `schema: {}` becomes `requestBody` before the form body, and the same entry without a schema does not.

Some properties of an operation come from the media type that the parser read. The first two follow the body that `requestBody` is read from now (see [Parameter groups and query parameters of a narrowed body](#parameter-groups-and-query-parameters-of-a-narrowed-body)). The run does not read the third one again:

- A query parameter that the dropped body owned goes back to `queryParams` when the body that stays has no field of its name.
- The `parameterGroups` of `x-mutually-exclusive-body-groups` have the members and the types of the narrowed body.
- An inline `oneOf` that becomes `requestBody` keeps the names that the parser gives to its inline variants outside `requestBody` (`<Op><MediaType>Request`). The type is the type that the same schema has as `requestBody`, with those names.

A request body can be an inline `oneOf` with a `discriminator`. When each variant is an inline object that pins the discriminator property to one string, the parser makes one object of the body, in each media type. Such a body has no variant, so a mark on a variant keeps nothing. To keep the union, write a variant as a `$ref` to a component. As an alternative, put `x-public-client: true` on the operation.

A body that is a `$ref` to a component has one type in each place.

### A `oneOf` component with more than one reader

The run narrows only the bodies of the operations kept through their variants. A `oneOf` component keeps every variant for each other reader of the surface:

- a parameter, a response, an error, a response header or a callback of a kept operation;
- the request body of an operation that carries `x-public-client: true` itself, in any of its media types;
- a model that one of these reaches through a field, a variant, a base, or the discriminator mapping of a `oneOf` component.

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

The run makes the copy once, and every narrowed body shares it. Each reference to `NewPet` that a narrowed body reaches follows the copy, not only the reference of the body (see [A deeper reference from a narrowed body](#a-deeper-reference-from-a-narrowed-body)). If the document already has a model or an enum named `<Name>PublicClient`, the run stops (see [A name that the document already has](#a-name-that-the-document-already-has)).

This copy always has the name `<Name>PublicClient`, with and without `publicClientOmitFields`.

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

**The limit.** A model has one copy. Two operations kept through their variants can need two different copies of one model. For example, `POST /pets` sends `NewPet`, and `POST /adoptions` sends `NewPet` as JSON and `Toy` as a form. Alone, `POST /pets` reads `Dog.toy` with every variant of `Toy`, and `POST /adoptions` reads it with `Ball` only. Such operations then read the models together: each of them reads each component that one of them sends with the public variants only. So `Dog.toy` is `Toy` with `Ball` only for the two. A body then has fewer variants than its operation has alone, and never more. An operation that reads none of the models that those operations change keeps the body that it has alone.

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
- A member that stays has the type and the doc text of the last variant of the body that declares it, as in the parser. When that variant left, the member gets the type and the doc text of the last variant that stays. This rule is for a body written with the keyword `oneOf` only. The parser does not read the branches of an `anyOf` for a group: each member of such a body has the type `string`, and keeps it. A member of a body that is not a union stays as the parser wrote it too.
- When the parser reads none of the media types that stay, the operation has no `requestBody`, and no body group stays.

Thus each group has the variants and the members that it has on the surface of the same document when you delete the unmarked variants from the body by hand. The parser alone gives one more thing for that document: it keeps a member that it finds in no variant, as a `string`.

A group of `x-mutually-exclusive-parameter-groups` names parameters of the operation, not fields of the body. It stays as written.

**Wrapper names.** Two operations can have groups with one `wrapperName`, and an emitter then writes one type for the two. That is correct only while the two groups have the same members. A changed group keeps its wrapper name when each group of the surface with that wrapper name got the same changes. In each other case it gets the name `<operation>_<group>`, with a number (`_2`) when a group of the surface has that name already. For example, `POST /pets/import` carries the mark itself and declares the same group `pet`. It keeps the wrapper name `pet` with the two variants, and the group of `POST /pets` (`createPet`) gets the wrapper name `createPet_pet`. A group that the run does not change keeps its wrapper name.

**Body-owned query parameters.** On a `POST`, `PUT` or `PATCH`, the parser moves a query parameter to `bodyOwnedQueryParams` when each variant of the body declares a property of its name. The value then goes in the body only, and an emitter does not send it in the URL. When the run drops the media type that `requestBody` was read from, the body that is read then can have no field of that name. The parameter then goes back to `queryParams`. For example, the JSON body `oneOf [Cat, Bird]` owns the query parameter `indoor`, and the run drops that body. The form body `Dog` has no field `indoor`, so `indoor` is a query parameter again. It goes to the end of `queryParams`, because the IR does not hold its place in the document. A parameter whose name is in `publicClientOmitFields` does not go back: it stays in `bodyOwnedQueryParams`, so that no emitter sends it in the URL.

The run moves no parameter in the other direction. A narrowed body can own a query parameter that the full body did not own: `breed`, when only `Dog` declares it and only `Dog` stays. Such a parameter stays in `queryParams`, as the parser wrote it. The IR does not say if each value of a model has a field: a model that is an `allOf` with a `oneOf` member has the fields of each branch.

## Fields a public client never sends

Name them in the config:

```ts
export default {
  publicClientOmitFields: ["client_secret"],
};
```

They are removed from the kept operations' request-body models, in every media type, and from the bases those models extend; and from the hints' `defaults`, `inferFromClient`, `exposedParams` and `optionalParams`. The generated methods neither read them from the client configuration nor accept them as parameters.

A member of a group of `x-mutually-exclusive-body-groups` with such a name leaves the group too, in each kept operation. The variant of the group stays with its other members, as a variant model stays without the field. A parameter of the operation with such a name is not a field of the body, and stays. So a group of `x-mutually-exclusive-parameter-groups` keeps such a member, and a body group that had the same `wrapperName` gets the name `<operation>_<group>` (see [Parameter groups and query parameters of a narrowed body](#parameter-groups-and-query-parameters-of-a-narrowed-body)).

A request-body model that a response also uses keeps its fields there: the request gets a copy named `<Name>PublicClient` with the fields removed, and every request reference, including a `split` hint's `targetVariant`, points at the copy. A model only a request uses is changed in place, so the public SDK keeps its type names.

A narrowed body can read a copy of a variant, of a base or of a model in a field: `DogPublicClient`, `HomePublicClient` (see [A deeper reference from a narrowed body](#a-deeper-reference-from-a-narrowed-body)). Such a copy and its model lose the omitted fields together, when only request bodies read the model. A body that names one of the two is enough for the two. For example, an operation that carries the mark sends `Home`, and a narrowed body reaches `HomePublicClient` through a field of `Dog`. `Home` and `HomePublicClient` then have no `client_secret`. Thus a copy does not give an omitted field back to a body.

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
- The two rules are the same for a model that refers to the component (see [A deeper reference from a narrowed body](#a-deeper-reference-from-a-narrowed-body)). When `CodeGrant` has a field of type `Grant`, the narrowed body reads `CodeGrantPublicClient`, which refers to `GrantPublicClient`. The body that sends every variant then reads `CodeGrantPublicClientAllVariants`, which has the fields of `CodeGrant` without the omitted fields.

Thus the name of a copy comes from the name of the component and from the copies that the surface needs of it. The order of the paths, the operations and the components does not change a name. Without `publicClientOmitFields`, the document above gives `Grant` for `POST /token` and `GrantPublicClient` for `POST /token/exchange`. When you add `publicClientOmitFields`, `POST /token/exchange` keeps `GrantPublicClient`.

## A name that the document already has

The run stops when the document already has a model or an enum with the name that a copy needs. Models and enums are one namespace of types: an emitter can write the two into one directory or one module. Thus a copy does not take the name of a model, and it does not take the name of an enum. The error gives the model that needs the copy, the name, and the kind of the type that has the name. A copy that the same run made is not such a type. A copy that an earlier run made does not stop a later run either (see [A run over a narrowed surface](#a-run-over-a-narrowed-surface)).

The rule is the same for each copy name: `<Name>PublicClient` for the copy with the public variants only and for the copy of a model that refers to it, `<Name>PublicClient` for the copy without the omitted fields, and `<Name>PublicClientAllVariants`. The run reads each model and each enum of the document. A type that no kept operation reads stops the run too.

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
public-client: App is both request and response surface and would be copied as AppPublicClient, but an enum of that name already exists
```

To continue, give another name to the type that has the name. `schemaNameTransform` in the config does that:

```ts
export default {
  publicClientOmitFields: ["client_secret"],
  schemaNameTransform: (name) =>
    name === "AppPublicClient" ? "AppClientKind" : name,
};
```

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

The run then reads that model as the copy with the public variants. So the copy of `<Name>` without the omitted fields is `<Name>PublicClientAllVariants`, and the run does not stop on the name `<Name>PublicClient`. A model and such a copy also lose the omitted fields together, as in one run (see [Fields a public client never sends](#fields-a-public-client-never-sends)). Thus a later run does not leave an omitted field in a copy that an earlier run made.

A model of that name with other content is a model of the document. It stops the run when a copy needs its name, with the error of [A name that the document already has](#a-name-that-the-document-already-has).

One property of a surface does not follow the rule. When a run drops the media type that owned a query parameter, the parameter goes back to `queryParams`, unless its name is in `publicClientOmitFields` (see [Parameter groups and query parameters of a narrowed body](#parameter-groups-and-query-parameters-of-a-narrowed-body)). A run without that name moves the parameter. A later run with the name cannot tell that parameter from a query parameter that no body owns, so the parameter stays in `queryParams`, and an emitter sends it in the URL. To keep such a parameter out of the URL, give each name of `publicClientOmitFields` to the run that narrows the full spec.

## A `modelHints` entry for a copy

A copy is a model of the public-client SDK only: `<Name>PublicClient` or `<Name>PublicClientAllVariants`. With `--public-client`, a key of `modelHints` is valid when it names a model of the document or a copy that the run makes. The hint places the copy, as it places each other model:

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
- A key that names no model of the document and no copy of the run stops the run: `ConfigError: modelHints: unknown model "GrantPublicClientAllVariants"`. The name of a copy that the run does not make is such a key. For example, the run makes `GrantPublicClientAllVariants` only with `publicClientOmitFields`.
- Without `--public-client`, the run makes no copy, so the name of a copy is an unknown model there too.

A full run and a public-client run thus cannot share a `modelHints` entry for a copy. Give each run its own config file (`--config`), or give the entry to the public-client run only:

```ts
const publicClient = process.argv.includes("--public-client");

export default {
  modelHints: {
    User: "Users",
    ...(publicClient ? { GrantPublicClient: "Sessions" } : {}),
  },
};
```

`oagen generate --public-client` and the retry of `oagen verify --public-client` read `modelHints` in this way. `oagen resolve` does not read `modelHints`.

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

- the type of the body or of the response of an operation, when `--output` holds the `.oagen-manifest.json` of an earlier run;
- the name or the fields of a model with two fields or more. A type with another name must have three fields or more in common with the model, and 60 % or more of the fields of the two.

Three rules follow from the spec that the overlay reads:

- A copy is a model of the run, so the overlay can give it a name. The model that a copy replaces in a body keeps its own name: `Grant` is `Grant`, and not the type of the body of `POST /token`.
- A request body that lost a field of `publicClientOmitFields` is matched by the fields that it keeps.
- A model that only a confidential operation reaches is not a model of the run, and it gets no name. It still takes part in the match, as each model of the document does in a full run. Thus its own type of the baseline stays with it: the surface of the full SDK holds `AdminSession`, and a model of the run with the same fields (`Session`) does not get the name `AdminSession`. A model that the document and the surface hold unchanged gets the name that the full document gives it.

### One name for one model

In a public-client run, the overlay gives one name to one model. The baseline can be the surface of the full SDK: a user starts a public-client SDK beside the SDK that they ship. That SDK has one type, `Grant`, for the response and for the two bodies, and each grant in it has `client_secret`. The overlay then finds `Grant` for three models of the run: `Grant` and its two copies.

- A model that has the name of the baseline type as its own name keeps that name. `Grant` stays `Grant`, and each copy keeps its own name (`GrantPublicClient`, `GrantPublicClientAllVariants`).
- When two models get one type of the baseline, and none of them has that name in the document, none of the two gets it. The order of the document does not select one.

Thus the overlay changes names only, and no two models share a name. The type of a request body is the narrowed model, and it does not get a variant or a field that the run removed through a name of the baseline.

### A type without an omitted field

With `publicClientOmitFields`, a model of the run can keep an omitted field: a response reads `CodeGrant`, with `client_secret`. Such a model does not get, by its fields, a type of the baseline that does not have the field. That type is the type of a request body of the existing SDK, for example `CodeGrantOptions` with `client_id`, `code` and `grant_type`. The copy `CodeGrantPublicClient` gets it. Thus a type of the existing SDK does not get `client_secret` back. The overlay compares the names as it compares the fields: `client_secret` is `clientSecret`.

A match on a name does not read the fields. A baseline type with the name of a model is the type of that model, and so is the type of the body or of the response of an operation.

`oagen verify --public-client` builds its overlays in the same way, with the same function. The SDK that its retry writes is the SDK that `oagen generate --public-client --api-surface` writes.

The overlay does not find a type for each model:

- A model with fewer than two fields has no match on its name or on its fields, and a union copy has no field. The overlay finds its type only as the body or the response of an operation. Without a manifest, the overlay has no operation to read, so such a copy keeps its own name.
- The overlay reads the body that `Operation.requestBody` holds. The copy of a second media type (`FormGrantPublicClient`) is not that body.
- The match on the fields gives a type to the first model of the document that fits it. A model that the SDK does not hold can thus take a type that a model of the SDK also fits.

A full run has the same three limits.

## What the run does

1. `toPublicClientSurface` narrows the spec: kept operations only, services with none dropped, webhooks dropped, union bodies and `split` hints narrowed, omitted fields stripped.
2. Models and enums are pruned to the ones the kept operations reach. The blanket that keeps every discriminated model in a full run is off.
3. Emitters run as usual over the narrowed spec. `EmitterContext.publicClient` is `true`, for an emitter that wants to adjust what it says about credentials.
4. The manifest records the mode. A directory generated with `--public-client` holds only the public surface, and a run in the other mode refuses to write over it: prune removes whole files only, and a merged file could keep members the other mode never writes. Delete the files the manifest lists and the manifest itself, or use a separate output directory. The guard reads the manifest on its own, so `--no-prune` does not skip it; a directory that holds generated files but no manifest is not checked, so start a public SDK from an empty directory or one with a manifest.

`oagen verify --public-client` reads the same narrowed surface for the compat and staleness checks, and for the compat overlay (see [The names of an existing SDK](#the-names-of-an-existing-sdk)). Its retry gives `generate` the full spec and the hints of the config with `--public-client` set, as `oagen generate --public-client` gets them. A patched SDK thus stays public, and a `modelHints` entry can place a model on a service the surface drops.

The two checks hold the models and the enums of step 2, and no other. A baseline can hold more: the surface of the full SDK holds each type of a confidential operation. Such a type is out of scope, so `oagen verify --public-client` does not report it as removed. With `--old-spec`, a type is stale only when the public-client SDK of the old spec held it. See [`oagen verify`](../cli.md#oagen-verify).

`oagen resolve --public-client` prints the narrowed operation table, so the surface can be reviewed before an SDK is generated.

## What it does not do

The hand-maintained runtime (client, configuration, transport) is the consumer's. A public SDK still needs a configuration without a key and a transport that sends no `Authorization` header when there is none.
