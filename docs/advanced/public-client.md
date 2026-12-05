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

The body may be written inline, as a `$ref` to a `oneOf` component, or under a `nullable` wrapper, in any of its media types. Every union keeps exactly the variants whose schema carries the mark: an unmarked object, a bare string or any other variant without a model is dropped. Each media type is narrowed by its own marks, so a form body that refers to a different component than the JSON body keeps its own marked variants; a media type left with no variant is dropped.

An operation that carries `x-public-client: true` itself is public as a whole. It keeps its body as written, with every variant, in every media type.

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

The run makes the copy once, and every narrowed body shares it. The copy replaces the body reference only. A deeper reference from a narrowed body keeps the name `NewPet` and every variant: a field of `Dog` of type `NewPet`, or a form body that is an array of `NewPet`. If the document already has a model or an enum named `<Name>PublicClient`, the run stops with an error that names the component and that type.

This copy always has the name `<Name>PublicClient`, with and without `publicClientOmitFields`.

When only narrowed bodies read a component, the run narrows it once, in place, and the component keeps its name. Each reference to it then has the public variants only, a field of a kept variant included. An operation that the surface drops is not a reader.

## Fields a public client never sends

Name them in the config:

```ts
export default {
  publicClientOmitFields: ["client_secret"],
};
```

They are removed from the kept operations' request-body models, in every media type, and from the bases those models extend; and from the hints' `defaults`, `inferFromClient`, `exposedParams` and `optionalParams`. The generated methods neither read them from the client configuration nor accept them as parameters.

A request-body model that a response also uses keeps its fields there: the request gets a copy named `<Name>PublicClient` with the fields removed, and every request reference, including a `split` hint's `targetVariant`, points at the copy. A model only a request uses is changed in place, so the public SDK keeps its type names.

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

Thus the name of a copy comes from the name of the component and from the copies that the surface needs of it. The order of the paths, the operations and the components does not change a name. Without `publicClientOmitFields`, the document above gives `Grant` for `POST /token` and `GrantPublicClient` for `POST /token/exchange`. When you add `publicClientOmitFields`, `POST /token/exchange` keeps `GrantPublicClient`.

If the document already has a model or an enum with the name that a copy needs, the run stops with an error that names the copied model and that type. Models and enums are one namespace in an SDK, so a copy takes the name of neither. A copy that the same run made is not such a type.

## What the run does

1. `toPublicClientSurface` narrows the spec: kept operations only, services with none dropped, webhooks dropped, union bodies and `split` hints narrowed, omitted fields stripped.
2. Models and enums are pruned to the ones the kept operations reach. The blanket that keeps every discriminated model in a full run is off.
3. Emitters run as usual over the narrowed spec. `EmitterContext.publicClient` is `true`, for an emitter that wants to adjust what it says about credentials.
4. The manifest records the mode. A directory generated with `--public-client` holds only the public surface, and a run in the other mode refuses to write over it: prune removes whole files only, and a merged file could keep members the other mode never writes. Delete the files the manifest lists and the manifest itself, or use a separate output directory. The guard reads the manifest on its own, so `--no-prune` does not skip it; a directory that holds generated files but no manifest is not checked, so start a public SDK from an empty directory or one with a manifest.

`oagen verify --public-client` reads the same narrowed surface for the compat and staleness checks, and its retry regenerates with `--public-client`, so a patched SDK stays public.

`oagen resolve --public-client` prints the narrowed operation table, so the surface can be reviewed before an SDK is generated.

## What it does not do

The hand-maintained runtime (client, configuration, transport) is the consumer's. A public SDK still needs a configuration without a key and a transport that sends no `Authorization` header when there is none.
