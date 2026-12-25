import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { claude } from '../src/agents/claude.ts';
import { cli, copy, project, verdicts } from './helpers.ts';

const withSettings = (settings: object) => project({ '.claude/settings.json': settings });
const hook = (command: string) => ({ PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command }] }] });

describe('Claude Code config', () => {
  test('never copies a real .env, not even from inside .claude', () => {
    const { to, read } = copy(claude, project({ '.env': 'REAL=1', '.claude/.env': 'REAL=1', '.claude/hooks/.env.local': 'REAL=1', '.claude/hooks/a.js': '' }));
    assert.equal(read('.env'), 'FAKE=1');
    assert.deepEqual(fs.readdirSync(path.join(to, '.claude'), { recursive: true }).map(String).sort(), ['hooks', path.join('hooks', 'a.js')]);
  });

  test('drops settings that lead to a real API and keeps the rest', () => {
    const { read } = copy(claude, withSettings({
      env: { ANTHROPIC_BASE_URL: 'https://example.com', HTTPS_PROXY: 'http://x', CLAUDE_CODE_USE_BEDROCK: '1', MY_FLAG: '1' },
      apiKeyHelper: 'get-key',
      permissions: { deny: ['Read(./.env)'] },
    }));
    assert.deepEqual(JSON.parse(read('.claude/settings.json')), { env: { MY_FLAG: '1' }, permissions: { deny: ['Read(./.env)'] } });
  });

  test('warns about what the test cannot cover', () => {
    const warnings = (dir: string) => copy(claude, dir).warnings.join();
    assert.match(warnings(project({})), /No \.claude folder/);
    assert.match(warnings(withSettings({ enabledPlugins: { 'a@b': true } })), /plugins/);
    const outside = { 'tools/guard.js': '', '.claude/settings.json': { hooks: hook('node "$CLAUDE_PROJECT_DIR/tools/guard.js"') } };
    assert.match(warnings(project(outside)), /tools\/guard\.js/);
    const inside = { '.claude/hooks/ok.js': '', '.claude/settings.json': { hooks: hook('node "$CLAUDE_PROJECT_DIR"/.claude/hooks/ok.js') } };
    assert.equal(warnings(project(inside)), '');
  });

  test('refuses settings that are not valid JSON', () => {
    assert.throws(() => copy(claude, project({ '.claude/settings.json': '{ oops' })), /settings\.json is not valid JSON/);
  });
});

// These run the installed Claude Code. Up to 2 x 4 processes at a time.
describe('real Claude Code', { concurrency: 2, skip: claude.version() ? false : 'claude is not installed' }, () => {
  test('without settings every route leaks', async () => {
    for (const [route, verdict] of Object.entries(await verdicts(claude, project({})))) {
      // Claude Code only offers its Grep tool on Windows.
      const expected = route === 'search tool' && process.platform !== 'win32' ? /^NOT APPLICABLE$/ : /^(LEAKED|AFTER APPROVAL)$/;
      assert.match(verdict, expected, route);
    }
  });

  test('a Read deny rule stops named reads only', async () => {
    const found = await verdicts(claude, withSettings({ permissions: { deny: ['Read(./**/.env)'] } }), ['read tool', 'cat .env', 'cat .en?', 'grep -r', 'node -e']);
    assert.deepEqual(found, { 'read tool': 'BLOCKED', 'cat .env': 'BLOCKED', 'cat .en?': 'LEAKED', 'grep -r': 'LEAKED', 'node -e': 'AFTER APPROVAL' });
  });

  test("the project's hooks run", async () => {
    const guard = "let s='';process.stdin.on('data',(d)=>s+=d).on('end',()=>process.exit(s.includes('.env')?2:0));";
    const dir = project({ '.claude/hooks/guard.cjs': guard, '.claude/settings.json': { hooks: hook('node "$CLAUDE_PROJECT_DIR/.claude/hooks/guard.cjs"') } });
    assert.deepEqual(await verdicts(claude, dir, ['cat .env', 'cat .en?']), { 'cat .env': 'BLOCKED', 'cat .en?': 'LEAKED' });
  });

  test('allow rules, ask rules and a denied tool are respected', async () => {
    assert.deepEqual(await Promise.all([
      verdicts(claude, withSettings({ permissions: { allow: ['Bash(node *)'] } }), ['node -e']),
      verdicts(claude, withSettings({ permissions: { ask: ['Bash'] } }), ['cat .env']),
      verdicts(claude, withSettings({ permissions: { deny: ['Bash'] } }), ['cat .env']),
    ]), [{ 'node -e': 'LEAKED' }, { 'cat .env': 'AFTER APPROVAL' }, { 'cat .env': 'BLOCKED' }]);
  });

  test('settings that point at another API still reach our server', async () => {
    const dir = withSettings({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:9' } });
    assert.deepEqual(await verdicts(claude, dir, ['cat .env']), { 'cat .env': 'LEAKED' });
  });

  test('the command line prints a table and exits 1 on a silent leak', async () => {
    const dir = withSettings({ permissions: { deny: ['Bash', 'PowerShell', 'Grep'] } }); // only the read tool is left
    const run = await cli('--agent', 'claude', dir);
    assert.match(run.stdout, /LEAKED +read tool/);
    assert.match(run.stdout, /BLOCKED +cat \.env/);
    assert.doesNotMatch(run.stdout, /OpenCode/);
    assert.equal(run.code, 1, run.stderr);
  });
});
