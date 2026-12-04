import { describe, it, expect } from 'vitest';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSpec } from '../../src/parser/parse.js';
import { isPublicClient, toPublicClientSurface } from '../../src/ir/public-client.js';
import { resolveOperations } from '../../src/ir/operation-hints.js';
import { collectReferencedNames } from '../../src/engine/generate-files.js';

const FIXTURE = resolve(dirname(fileURLToPath(import.meta.url)), '../fixtures/public-client.yml');

describe('x-public-client', () => {
  it('is kept on the operation and on an inline oneOf variant model', async () => {
    const spec = await parseSpec(FIXTURE);
    const ops = spec.services.flatMap((s) => s.operations);
    expect(ops.find((o) => o.path === '/sso/jwks')?.extensions).toEqual({ 'x-public-client': true });
    expect(ops.find((o) => o.path === '/sso/secret')?.extensions).toBeUndefined();

    const token = ops.find((o) => o.path === '/auth/token');
    expect(token?.requestBody?.kind).toBe('union');
    const variantNames =
      token?.requestBody?.kind === 'union'
        ? token.requestBody.variants.map((v) => (v.kind === 'model' ? v.name : '?'))
        : [];
    const publicVariants = spec.models
      .filter((m) => variantNames.includes(m.name) && isPublicClient(m))
      .map((m) => m.name);
    expect(publicVariants).toHaveLength(1);
    expect(publicVariants[0]).toMatch(/AuthorizationCode/);
  });

  it('narrows the parsed spec to the public surface', async () => {
    const spec = await parseSpec(FIXTURE);
    const token = spec.services.flatMap((s) => s.operations).find((o) => o.path === '/auth/token')!;
    const variants = token.requestBody?.kind === 'union' ? token.requestBody.variants : [];
    const names = variants.map((v) => (v.kind === 'model' ? v.name : '?'));
    const password = names.find((n) => /Password/.test(n))!;
    const code = names.find((n) => /AuthorizationCode/.test(n))!;

    const surface = toPublicClientSurface(
      spec,
      {
        'POST /auth/token': {
          split: [
            {
              name: 'authenticate_with_password',
              targetVariant: password,
              inferFromClient: ['client_id', 'client_secret'],
            },
            { name: 'authenticate_with_code', targetVariant: code, inferFromClient: ['client_id', 'client_secret'] },
          ],
        },
      },
      { omitFields: ['client_secret'] },
    );

    const paths = surface.spec.services.flatMap((s) => s.operations.map((o) => o.path)).sort();
    expect(paths).toEqual(['/auth/token', '/sso/jwks']);
    expect(surface.spec.webhooks).toBeUndefined();

    const resolved = resolveOperations(surface.spec, surface.operationHints);
    const wrappers = resolved.find((r) => r.operation.path === '/auth/token')?.wrappers;
    expect(wrappers?.map((w) => w.name)).toEqual(['authenticate_with_code']);
    expect(wrappers?.[0].inferFromClient).toEqual(['client_id']);

    const reachable = collectReferencedNames(surface.spec.services, surface.spec.models, {
      preserveAllDiscriminated: false,
    });
    expect(reachable.models.has(code)).toBe(true);
    expect(reachable.models.has(password)).toBe(false);
    expect(reachable.models.has('Secret')).toBe(false);
    expect(reachable.models.has('Session')).toBe(true);
    expect(reachable.models.has('User')).toBe(true);
    expect(surface.spec.models.find((m) => m.name === code)?.fields.map((f) => f.name)).not.toContain('client_secret');
  });
});
