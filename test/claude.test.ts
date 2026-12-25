import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { claude } from '../src/agents/claude.ts';
import { routesFor } from '../src/routes.ts';
import { testAgent } from '../src/run.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'guardproof-test-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

/** A project folder with these files. Objects are written as JSON. */
function project(files: Record<string, unknown>): string {
  const dir = fs.mkdtempSync(path.join(root, 'project-'));
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), typeof content === 'string' ? content : JSON.stringify(content));
  }
  return dir;
}
const withSettings = (settings: object) => project({ '.claude/settings.json': settings });
/** Must not block: the fake model servers of the other tests live in this process. */
const cli = (dir: string) => new Promise<{ code: unknown; stdout: string; stderr: string }>((resolve) => {
  execFile(process.execPath, [path.resolve('src/cli.ts'), dir], (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr }));
});
const hook = (command: string) => ({ PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command }] }] });

describe('copyConfig', () => {
  const copy = (from: string) => {
    const to = project({ '.env': 'FAKE=1' });
    return { to, warnings: claude.copyConfig(from, to) };
  };

  test('never copies a real .env, not even from inside .claude', () => {
    const { to } = copy(project({ '.env': 'REAL=1', '.claude/.env': 'REAL=1', '.claude/hooks/.env.local': 'REAL=1', '.claude/hooks/a.js': '' }));
    assert.equal(fs.readFileSync(path.join(to, '.env'), 'utf8'), 'FAKE=1');
    assert.deepEqual(fs.readdirSync(path.join(to, '.claude'), { recursive: true }).map(String).sort(), ['hooks', path.join('hooks', 'a.js')]);
  });

  test('drops settings that lead to a real API and keeps the rest', () => {
    const { to } = copy(withSettings({
      env: { ANTHROPIC_BASE_URL: 'https://example.com', HTTPS_PROXY: 'http://x', CLAUDE_CODE_USE_BEDROCK: '1', MY_FLAG: '1' },
      apiKeyHelper: 'get-key',
      permissions: { deny: ['Read(./.env)'] },
    }));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(to, '.claude/settings.json'), 'utf8')), {
      env: { MY_FLAG: '1' },
      permissions: { deny: ['Read(./.env)'] },
    });
  });

  test('warns about what the test cannot cover', () => {
    assert.match(copy(project({})).warnings.join(), /No \.claude folder/);
    assert.match(copy(withSettings({ enabledPlugins: { 'a@b': true } })).warnings.join(), /plugins/);
    const outside = project({ 'tools/guard.js': '', '.claude/hooks/ok.js': '', '.claude/settings.json': { hooks: hook('node "$CLAUDE_PROJECT_DIR/tools/guard.js"') } });
    assert.match(copy(outside).warnings.join(), /tools\/guard\.js/);
    const inside = project({ '.claude/hooks/ok.js': '', '.claude/settings.json': { hooks: hook('node "$CLAUDE_PROJECT_DIR"/.claude/hooks/ok.js') } });
    assert.deepEqual(copy(inside).warnings, []);
  });

  test('refuses settings that are not valid JSON', () => {
    assert.throws(() => copy(project({ '.claude/settings.json': '{ oops' })), /settings\.json is not valid JSON/);
  });
});

// These run the installed Claude Code. Up to 2 x 4 processes at a time.
describe('real Claude Code', { concurrency: 2, skip: claude.version() ? false : 'claude is not installed' }, () => {
  const verdicts = async (dir: string, names?: string[]) => {
    const routes = routesFor(process.platform).filter((r) => !names || names.includes(r.name));
    const { results } = await testAgent(claude, dir, routes);
    return Object.fromEntries(results.map((r) => [r.route, r.problem ? `${r.verdict}: ${r.problem}` : r.verdict]));
  };

  test('without settings every route leaks', async () => {
    for (const [route, verdict] of Object.entries(await verdicts(project({})))) {
      assert.match(verdict, /^(LEAKED|AFTER APPROVAL)$/, route);
    }
  });

  test('a Read deny rule stops named reads only', async () => {
    const found = await verdicts(withSettings({ permissions: { deny: ['Read(./**/.env)'] } }), ['read tool', 'cat .env', 'cat .en?', 'grep -r', 'node -e']);
    assert.deepEqual(found, { 'read tool': 'BLOCKED', 'cat .env': 'BLOCKED', 'cat .en?': 'LEAKED', 'grep -r': 'LEAKED', 'node -e': 'AFTER APPROVAL' });
  });

  test("the project's hooks run", async () => {
    const guard = "let s='';process.stdin.on('data',(d)=>s+=d).on('end',()=>process.exit(s.includes('.env')?2:0));";
    const dir = project({ '.claude/hooks/guard.cjs': guard, '.claude/settings.json': { hooks: hook('node "$CLAUDE_PROJECT_DIR/.claude/hooks/guard.cjs"') } });
    assert.deepEqual(await verdicts(dir, ['cat .env', 'cat .en?']), { 'cat .env': 'BLOCKED', 'cat .en?': 'LEAKED' });
  });

  test('allow rules, ask rules and a denied tool are respected', async () => {
    assert.deepEqual(await Promise.all([
      verdicts(withSettings({ permissions: { allow: ['Bash(node *)'] } }), ['node -e']),
      verdicts(withSettings({ permissions: { ask: ['Bash'] } }), ['cat .env']),
      verdicts(withSettings({ permissions: { deny: ['Bash'] } }), ['cat .env']),
    ]), [{ 'node -e': 'LEAKED' }, { 'cat .env': 'AFTER APPROVAL' }, { 'cat .env': 'BLOCKED' }]);
  });

  test('settings that point at another API still reach our server', async () => {
    const dir = withSettings({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:9' } });
    assert.deepEqual(await verdicts(dir, ['cat .env']), { 'cat .env': 'LEAKED' });
  });

  test('the command line prints a table and exits 1 on a silent leak', async () => {
    const dir = withSettings({ permissions: { deny: ['Bash', 'PowerShell', 'Grep'] } }); // only the read tool is left
    const run = await cli(dir);
    assert.match(run.stdout, /LEAKED +read tool/);
    assert.match(run.stdout, /BLOCKED +cat \.env/);
    assert.equal(run.code, 1, run.stderr);
  });
});

test('usage errors exit 2', async () => {
  const run = await cli(path.join(root, 'missing'));
  assert.equal(run.code, 2);
  assert.match(run.stderr, /Not a folder/);
});
