import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { extractDocumentTags } from '../../src/parser/operations.js';
import { parseSpec } from '../../src/parser/parse.js';

// `ApiSpec.tags` lists the tags that the document declares. An emitter needs
// the list when an SDK class has a name that no service has. The WorkOS spec
// showed the defect: the tag `pipes` holds operations below
// `/data-integrations` and below `/organizations`, so the path split moves
// them to the services `DataIntegrations` and `Organizations`. No service is
// named `Pipes`, and the consumer mounts the operations on a class with that
// name. An emitter that took the heading of the class from the first
// operation printed "Manage organizations." for the Pipes class.

const ok = { responses: { '204': { description: 'ok' } } };
const link = { url: 'https://docs.example.com/pipes' };

async function parseDocument(document: unknown) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-document-tags-'));
  const specFile = path.join(tmpDir, 'spec.json');
  try {
    await fs.writeFile(specFile, JSON.stringify(document), 'utf-8');
    return await parseSpec(specFile);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

const document = (extra: Record<string, unknown>) => ({
  openapi: '3.1.0',
  info: { title: 'Test', version: '1.0.0' },
  paths: { '/pets': { get: { operationId: 'listPets', tags: ['pets'], ...ok } } },
  ...extra,
});

describe('extractDocumentTags', () => {
  it('lists each named tag in document order, with the service name that it gives and its docs', () => {
    expect(
      extractDocumentTags([
        { name: 'user-management', description: 'Manage users.' },
        { name: 'pipes', description: 'Data integration endpoints.', externalDocs: link },
        { name: 'audit_logs', externalDocs: link },
      ]),
    ).toEqual([
      { name: 'user-management', serviceName: 'UserManagement', description: 'Manage users.' },
      { name: 'pipes', serviceName: 'Pipes', description: 'Data integration endpoints.', externalDocs: link },
      { name: 'audit_logs', serviceName: 'AuditLogs', externalDocs: link },
    ]);
  });

  it('keeps a tag with no docs as an entry with its two names only', () => {
    const [tag] = extractDocumentTags([{ name: 'pets' }]);
    expect(tag).toEqual({ name: 'pets', serviceName: 'Pets' });
    expect('description' in tag).toBe(false);
    expect('externalDocs' in tag).toBe(false);
  });

  it('drops a description with no text and a link with no usable url', () => {
    expect(
      extractDocumentTags([
        { name: 'pets', description: '   ', externalDocs: { url: '' } },
        { name: 'toys', description: 42, externalDocs: 'https://docs.example.com' },
      ]),
    ).toEqual([
      { name: 'pets', serviceName: 'Pets' },
      { name: 'toys', serviceName: 'Toys' },
    ]);
  });

  it('gives one entry to spellings that give one service name: the first spelling, and each field from the first spelling that has it', () => {
    expect(
      extractDocumentTags([
        { name: 'user_management', externalDocs: link },
        { name: 'User Management', description: 'Manage users.' },
        { name: 'user-management', description: 'A later text.', externalDocs: { url: 'https://later.example.com' } },
        { name: 'pets', description: 'Manage pets.' },
      ]),
    ).toEqual([
      { name: 'user_management', serviceName: 'UserManagement', description: 'Manage users.', externalDocs: link },
      { name: 'pets', serviceName: 'Pets', description: 'Manage pets.' },
    ]);
  });

  it('skips an entry that it cannot read, and does not throw', () => {
    expect(extractDocumentTags(undefined)).toEqual([]);
    expect(extractDocumentTags({ name: 'pets' })).toEqual([]);
    expect(extractDocumentTags('pets')).toEqual([]);
    expect(
      extractDocumentTags([
        null,
        'pets',
        7,
        {},
        { name: '' },
        { name: 7 },
        { description: 'No name.' },
        { name: 'pets' },
      ]),
    ).toEqual([{ name: 'pets', serviceName: 'Pets' }]);
  });

  it('skips a tag with a name that gives no service name', () => {
    expect(extractDocumentTags([{ name: '-', description: 'No letters.' }, { name: 'pets' }])).toEqual([
      { name: 'pets', serviceName: 'Pets' },
    ]);
  });
});

describe('ApiSpec.tags', () => {
  it('is absent for a document with no tags, an empty list of tags, or no tag that can be read', async () => {
    for (const extra of [{}, { tags: [] }, { tags: [null, { description: 'No name.' }] }, { tags: { name: 'pets' } }]) {
      const spec = await parseDocument(document(extra));
      expect('tags' in spec, JSON.stringify(extra)).toBe(false);
    }
  });

  it('holds the declared tags before the services, with the docs that the services show', async () => {
    const spec = await parseDocument(
      document({ tags: [{ name: 'pets', description: 'Manage pets.', externalDocs: link }, { name: 'toys' }] }),
    );
    expect(spec.tags).toEqual([
      { name: 'pets', serviceName: 'Pets', description: 'Manage pets.', externalDocs: link },
      { name: 'toys', serviceName: 'Toys' },
    ]);
    expect(Object.keys(spec).indexOf('tags')).toBe(Object.keys(spec).indexOf('services') - 1);
    const pets = spec.services.find((service) => service.name === 'Pets');
    expect(pets?.description).toBe(spec.tags?.[0].description);
    expect(pets?.externalDocs).toEqual(spec.tags?.[0].externalDocs);
  });

  it('keeps a tag when the path split moved all of its operations to other services', async () => {
    const pathParam = (name: string) => ({ name, in: 'path', required: true, schema: { type: 'string' } });
    const spec = await parseDocument({
      openapi: '3.1.0',
      info: { title: 'Test', version: '1.0.0' },
      tags: [
        { name: 'organizations', description: 'Manage organizations.' },
        { name: 'pipes', description: 'Data integration endpoints.' },
      ],
      paths: {
        '/organizations': { get: { operationId: 'listOrganizations', tags: ['organizations'], ...ok } },
        '/organizations/{id}/data_integration_configurations': {
          get: {
            operationId: 'listConfigurations',
            tags: ['pipes'],
            parameters: [pathParam('id')],
            ...ok,
          },
        },
        '/data-integrations': { get: { operationId: 'listDataIntegrations', tags: ['pipes'], ...ok } },
      },
    });

    // The split leaves no service with the name that the tag gives.
    expect(
      spec.services.map(({ name, description, operations }) => ({
        name,
        description,
        paths: operations.map((op) => op.path),
      })),
    ).toEqual([
      {
        name: 'Organizations',
        description: 'Manage organizations.',
        paths: ['/organizations', '/organizations/{id}/data_integration_configurations'],
      },
      { name: 'DataIntegrations', description: 'Data integration endpoints.', paths: ['/data-integrations'] },
    ]);

    // The tag stays in the list, so an emitter can find the docs for `Pipes`.
    expect(spec.tags).toEqual([
      { name: 'organizations', serviceName: 'Organizations', description: 'Manage organizations.' },
      { name: 'pipes', serviceName: 'Pipes', description: 'Data integration endpoints.' },
    ]);
  });
});
