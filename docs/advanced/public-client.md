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

The body may be written inline, as a `$ref` to a `oneOf` component, or under a `nullable` wrapper, in any of its media types. Every union keeps exactly the variants whose schema carries the mark: an unmarked object, a bare string or any other variant without a model is dropped. Each media type is narrowed by its own marks, so a form body that refers to a different component than the JSON body keeps its own marked variants; a media type left with no variant is dropped. A component only requests use is narrowed once, in place. A component a response also uses keeps every variant there: the request gets a copy named `<Name>PublicClient` with the public variants only, and every request reference points at the copy.

## Fields a public client never sends

Name them in the config:

```ts
export default {
  publicClientOmitFields: ["client_secret"],
};
```

They are removed from the kept operations' request-body models, in every media type, and from the bases those models extend; and from the hints' `defaults`, `inferFromClient`, `exposedParams` and `optionalParams`. The generated methods neither read them from the client configuration nor accept them as parameters.

A request-body model that a response also uses keeps its fields there: the request gets a copy named `<Name>PublicClient` with the fields removed, and every request reference, including a `split` hint's `targetVariant`, points at the copy. A model only a request uses is changed in place, so the public SDK keeps its type names.

## What the run does

1. `toPublicClientSurface` narrows the spec: kept operations only, services with none dropped, webhooks dropped, union bodies and `split` hints narrowed, omitted fields stripped.
2. Models and enums are pruned to the ones the kept operations reach. The blanket that keeps every discriminated model in a full run is off.
3. Emitters run as usual over the narrowed spec. `EmitterContext.publicClient` is `true`, for an emitter that wants to adjust what it says about credentials.
4. The manifest records the mode. A directory generated with `--public-client` holds only the public surface, and a run in the other mode refuses to write over it: prune removes whole files only, and a merged file could keep members the other mode never writes. Delete the files the manifest lists and the manifest itself, or use a separate output directory. The guard reads the manifest on its own, so `--no-prune` does not skip it; a directory that holds generated files but no manifest is not checked, so start a public SDK from an empty directory or one with a manifest.

`oagen verify --public-client` reads the same narrowed surface for the compat and staleness checks. Its retry gives `generate` the full spec and the hints of the config with `--public-client` set, as `oagen generate --public-client` gets them. A patched SDK thus stays public, and a `modelHints` entry can place a model on a service the surface drops.

`oagen resolve --public-client` prints the narrowed operation table, so the surface can be reviewed before an SDK is generated.

## What it does not do

The hand-maintained runtime (client, configuration, transport) is the consumer's. A public SDK still needs a configuration without a key and a transport that sends no `Authorization` header when there is none.
