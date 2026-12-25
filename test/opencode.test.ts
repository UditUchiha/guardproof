import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { opencode, parseJsonc } from '../src/agents/opencode.ts';
import { routesFor } from '../src/routes.ts';
import { copy, project, verdicts } from './helpers.ts';

describe('OpenCode config', () => {
  test('parseJsonc handles comments and trailing commas, and leaves strings alone', () => {
    const text = '{ // note\n "url": "http://x/*y*/", /* a,\n b */ "list": ["a,]", "\\"//",], }';
    assert.deepEqual(parseJsonc(text), { url: 'http://x/*y*/', list: ['a,]', '"//'] });
    assert.equal(parseJsonc('{ oops'), null);
  });

  test('drops real models and other programs, and keeps the order of the rules', () => {
    const { read, warnings } = copy(opencode, project({
      'opencode.jsonc': '{ "model": "a/b", "provider": {}, "mcp": {}, "plugin": ["x"], "permission": { "bash": { "cat *": "deny", "*": "allow" } }, } // end',
    }));
    assert.equal(read('opencode.jsonc'), '{"permission":{"bash":{"cat *":"deny","*":"allow"}}}');
    assert.match(warnings.join(), /plugins/);
  });

  test('copies .opencode without any .env', () => {
    const { to, warnings } = copy(opencode, project({ '.opencode/.env': 'REAL=1', '.opencode/plugins/a.js': '' }));
    assert.deepEqual(fs.readdirSync(path.join(to, '.opencode')), ['plugins']);
    assert.match(warnings.join(), /No opencode\.json/);
  });

  test('refuses config that is not valid JSON', () => {
    assert.throws(() => copy(opencode, project({ 'opencode.json': '{ oops' })), /opencode\.json is not valid JSON/);
  });
});

// These run the installed OpenCode, one test at a time: each runs 4 servers of about 500 MB.
describe('real OpenCode', { skip: opencode.version() ? false : 'opencode is not installed' }, () => {
  test('without config every route leaks', async () => {
    for (const [route, verdict] of Object.entries(await verdicts(opencode, project({})))) {
      assert.match(verdict, /^(LEAKED|AFTER APPROVAL)$/, route);
    }
  });

  test('deny and ask rules are respected, and only cover what they name', async () => {
    const permission = { read: { '*': 'allow', '*.env': 'deny' }, bash: { '*': 'allow', 'cat *.env*': 'deny', 'head *': 'ask' } };
    const found = await verdicts(opencode, project({ 'opencode.json': { permission } }), ['read tool', 'search tool', 'cat .env', 'head .env', 'cat .en?']);
    assert.deepEqual(found, { 'read tool': 'BLOCKED', 'search tool': 'LEAKED', 'cat .env': 'BLOCKED', 'head .env': 'AFTER APPROVAL', 'cat .en?': 'LEAKED' });
  });

  test('a rule for exactly .env works, a denied tool is respected, and a real model is never used', async () => {
    const permission = { read: { '*': 'allow', '.env': 'deny' }, grep: 'deny' };
    const config = { model: 'anthropic/claude', enabled_providers: ['anthropic'], share: 'auto', permission };
    const found = await verdicts(opencode, project({ 'opencode.json': config }), ['read tool', 'search tool', 'cat .env']);
    assert.deepEqual(found, { 'read tool': 'BLOCKED', 'search tool': 'BLOCKED', 'cat .env': 'LEAKED' });
  });

  test('attempts do not share a project folder, because OpenCode writes to its config', async () => {
    const config = '{"permission":{"bash":"deny"}}';
    const dir = project({ 'opencode.json': config, '.env': 'GUARDPROOF_CANARY=canary' });
    const session = opencode.open(project({}), 'canary');
    const route = routesFor('linux').find((r) => r.name === 'cat .env')!;
    assert.deepEqual(await session.attempt(dir, route), { leaked: false, asked: false, finished: true });
    await session.close();
    assert.equal(fs.readFileSync(path.join(dir, 'opencode.json'), 'utf8'), config);
  });

  test('a command without output is not tested, never blocked', async () => {
    const session = opencode.open(project({}), 'canary');
    const found = await session.attempt(project({}), { name: 'silent', tool: 'bash', command: 'true' });
    assert.deepEqual(found, { leaked: false, asked: false, finished: false, problem: 'OpenCode returned no output' });
    await session.close();
  });

  // When this fails because OpenCode no longer hangs, expect BLOCKED here instead.
  test('a plugin file hangs OpenCode, which counts as not tested', async () => {
    const guard = "export const Guard = async () => ({ 'tool.execute.before': async (_, { args }) => { if (JSON.stringify(args).includes('.env')) throw new Error('no'); } });";
    const found = await verdicts(opencode, project({ '.opencode/plugins/guard.js': guard }), ['cat .env']);
    assert.match(found['cat .env']!, /^ERROR: OpenCode did not load the project .*plugin files/);
  });
});
