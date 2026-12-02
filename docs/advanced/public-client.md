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

## Fields a public client never sends

Name them in the config:

```ts
export default {
  publicClientOmitFields: ['client_secret'],
};
```

They are removed from the kept operations' request-body models and from the hints' `inferFromClient`, `exposedParams` and `optionalParams`. The generated methods neither read them from the client configuration nor accept them as parameters.

## What the run does

1. `toPublicClientSurface` narrows the spec: kept operations only, services with none dropped, webhooks dropped, union bodies and `split` hints narrowed, omitted fields stripped.
2. Models and enums are pruned to the ones the kept operations reach. The blanket that keeps every discriminated model in a full run is off.
3. Emitters run as usual over the narrowed spec. `EmitterContext.publicClient` is `true`, for an emitter that wants to adjust what it says about credentials.
4. The manifest and prune work as in a full run. A directory generated with `--public-client` holds only the public surface.

`oagen resolve --public-client` prints the narrowed operation table, so the surface can be reviewed before an SDK is generated.

## What it does not do

The hand-maintained runtime (client, configuration, transport) is the consumer's. A public SDK still needs a configuration without a key and a transport that sends no `Authorization` header when there is none.
