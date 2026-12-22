import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { oagenScripts } from '../../src/cli/templates/init.js';

const cli = resolve(import.meta.dirname, '../../src/cli/index.ts');
const rule = {
  operation: 'POST /pets',
  kind: 'request-body-changed',
  pointer: '/paths/~1pets/post/requestBody/content/application~1json/schema/properties/name/format',
  reason: 'The service always required an email address.',
};

function spec(email: boolean) {
  const name = email ? { type: 'string', format: 'email' } : { type: 'string' };
  const schema = { type: 'object', properties: { name } };
  const requestBody = { required: true, content: { 'application/json': { schema } } };
  const post = { operationId: 'createPet', requestBody, responses: { 201: { description: 'Created' } } };
  return { openapi: '3.1.0', info: { title: 'Pets', version: '1' }, paths: { '/pets': { post } } };
}

function run(flags: string[], diff?: unknown) {
  const dir = mkdtempSync(join(tmpdir(), 'oagen-diff-modes-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const old = join(dir, 'old.json');
  const next = join(dir, 'new.json');
  const config = join(dir, 'config.mjs');
  writeFileSync(old, JSON.stringify(spec(false)));
  writeFileSync(next, JSON.stringify(spec(true)));
  writeFileSync(config, 'export default ' + JSON.stringify({ diff }));
  return spawnSync(
    process.execPath,
    ['--import', 'tsx', cli, 'diff', ...flags, '--old', old, '--new', next, '--config', config],
    { encoding: 'utf8' },
  );
}

it.each([{ flags: [] }, { flags: ['--wire'] }])('checks the HTTP contract with flags $flags', ({ flags }) => {
  const result = run(flags);
  expect(result.status, result.stderr).toBe(2);
  expect(JSON.parse(result.stdout)).toMatchObject({
    mode: 'wire',
    reportVersion: 2,
    changes: [{ kind: rule.kind, newPointer: rule.pointer, classification: 'breaking' }],
  });
});

it('keeps SDK comparisons explicit and independent of HTTP approvals', () => {
  const result = run(['--sdk'], { allow: [rule] });
  expect(result.status, result.stderr).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({
    reportVersion: 1,
    approvals: null,
    summary: { breaking: 0 },
    changes: [{ kind: 'model-modified', fieldChanges: [{ kind: 'field-format-changed' }] }],
  });
});

it('reads only the wire list by default', () => {
  const result = run([], { allow: [rule], sdkAllow: [{}] });
  expect(result.status, result.stderr).toBe(1);
  expect(JSON.parse(result.stdout).summary).toMatchObject({ approvedBreaking: 1, unapprovedBreaking: 0 });
});

it('identifies the active list when an old SDK approval appears under diff.allow', () => {
  const result = run([], { allow: [{ kind: 'model-removed', name: 'Pet', reason: 'Removed.' }] });
  expect(result.status).toBe(2);
  expect(result.stderr).toContain('diff.allow[0]');
  expect(JSON.parse(result.stdout).approvals.invalid[0]).toContain('diff.allow[0]');
});

it('rejects unknown configuration keys', () => {
  const result = run([], { allow: [rule], sdkAlow: [] });
  expect(result.status).toBe(2);
  expect(result.stderr).toContain('sdkAlow');
  expect(JSON.parse(result.stdout).approvals.invalid).toEqual(['diff: unknown key "sdkAlow".']);
});

it('rejects unknown keys with SDK approvals too', () => {
  const result = run(['--sdk'], { sdkAllow: [], alow: [rule] });
  expect(result.status).toBe(2);
  expect(result.stderr).toContain('alow');
  expect(JSON.parse(result.stdout).approvals.invalid).toHaveLength(1);
});

it.each([{ flags: ['--wire', '--sdk'] }, { flags: ['--sdk', '--wire'] }])(
  'rejects conflicting modes $flags before comparing',
  ({ flags }) => {
    const result = run(flags);
    expect(result.status).toBe(3);
    expect(result.stderr).toContain('--wire');
    expect(result.stderr).toContain('--sdk');
    expect(result.stdout).toBe('');
  },
);

it('generates a working SDK diff script for new emitter projects', () => {
  const dir = mkdtempSync(join(tmpdir(), 'oagen-init-diff-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'sdk'));
  writeFileSync(join(dir, 'sdk/spec-snapshot.yaml'), JSON.stringify(spec(false)));
  writeFileSync(join(dir, 'open-api-spec.yaml'), JSON.stringify(spec(true)));
  const [bin, ...args] = oagenScripts('go')['sdk:diff:go'].split(' ');
  expect(bin).toBe('oagen');
  const result = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), cli, ...args], {
    cwd: dir,
    encoding: 'utf8',
  });
  expect(result.status, result.stderr).toBe(1);
  expect(JSON.parse(result.stdout).reportVersion).toBe(1);
});

it.each([{ flags: [] }, { flags: ['--wire'] }, { flags: ['--sdk'] }])(
  'reports a malformed diff section as invalid approval configuration with $flags',
  ({ flags }) => {
    const result = run(flags, []);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('must be an object');
    expect(JSON.parse(result.stdout).approvals.invalid).toHaveLength(1);
  },
);

it('accepts the declared operationId in the HTTP list after the mode switch', () => {
  const result = run([], { allow: [{ ...rule, operation: 'createPet' }] });
  expect(result.status, result.stderr).toBe(1);
  expect(JSON.parse(result.stdout).summary.approvedBreaking).toBe(1);
});
