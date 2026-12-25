import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { cli, project } from './helpers.ts';

test('usage errors exit 2', async () => {
  const missing = await cli(path.join(project({}), 'missing'));
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /Not a folder/);
  const unknown = await cli('--agent', 'toString');
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /Unknown agent/);
});

test('unusable config exits 2', async () => {
  const run = await cli('--agent', 'claude', project({ '.claude/settings.json': '{ oops' }));
  assert.match(run.stdout + run.stderr, /not valid JSON|Not installed/);
  assert.equal(run.code, 2);
});
