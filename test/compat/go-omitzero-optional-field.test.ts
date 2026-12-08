import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { severityMeetsThreshold } from '../../src/compat/config.js';
import { diffSnapshots } from '../../src/compat/differ.js';
import { apiSurfaceToSnapshot } from '../../src/compat/ir.js';
import { goExtractor } from '../../src/compat/extractors/go.js';

/**
 * A Go struct field whose JSON tag has `omitzero` (Go 1.24 and later) is one a
 * caller can leave unset, as a field with `omitempty` is. The extractor read
 * only `omitempty`, so an SDK that moved its optional slices and maps to
 * `omitzero` looked as if each of those fields became required, and
 * `oagen compat-diff` reported a breaking change for each one.
 */

const roots: string[] = [];

function writeSdk(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'oagen-go-omitzero-'));
  roots.push(root);
  for (const [path, source] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), source);
  }
  return root;
}

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const goMod = 'module github.com/example/sample\n\ngo 1.24\n';

/**
 * A client method and the params struct that a caller builds for it. `option`
 * is the tag option of the optional slice and map of that struct.
 */
const sdk = (option: 'omitempty' | 'omitzero'): Record<string, string> => ({
  'go.mod': goMod,
  'organizations.go': [
    'package sample',
    '',
    'import "context"',
    '',
    'type Client struct{}',
    '',
    'func (c *Client) CreateOrganization(ctx context.Context, params *CreateOrganizationParams) error {',
    '\treturn nil',
    '}',
    '',
    'type CreateOrganizationParams struct {',
    '\tName string `json:"name"`',
    `\tDomains []string \`json:"domains,${option}"\``,
    `\tMetadata map[string]string \`json:"metadata,${option}"\``,
    '\tExternalID *string `json:"external_id,omitempty"`',
    '}',
    '',
  ].join('\n'),
});

describe('Go extractor: a field with the omitzero tag option', () => {
  it('is optional, as a field with omitempty is', async () => {
    const surface = await goExtractor.extract(writeSdk(sdk('omitzero')));
    const fields = surface.interfaces.CreateOrganizationParams.fields;
    expect(fields.domains).toMatchObject({ optional: true });
    expect(fields.metadata).toMatchObject({ optional: true });
    expect(fields.external_id).toMatchObject({ optional: true });
    expect(fields.name).toMatchObject({ optional: false });
  });

  it('gives no compat change when an SDK moves a field from omitempty to omitzero', async () => {
    const baseline = apiSurfaceToSnapshot(await goExtractor.extract(writeSdk(sdk('omitempty'))));
    const candidate = apiSurfaceToSnapshot(await goExtractor.extract(writeSdk(sdk('omitzero'))));
    const diff = diffSnapshots(baseline, candidate);
    expect(diff.changes.map((change) => `${change.severity} ${change.category} ${change.symbol}`)).toEqual([]);
    expect(diff.changes.some((change) => severityMeetsThreshold(change.severity, 'breaking'))).toBe(false);
  });
});
