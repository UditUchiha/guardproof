// Runs the real `claude` binary against a localhost server that plays the model:
// it asks for one tool call, then watches what Claude Code sends back.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { VARIABLE, type Route } from '../routes.ts';
import type { Agent, Attempt } from '../run.ts';

const TIMEOUT_MS = 60_000;
const WINDOWS = process.platform === 'win32';
// `npm i -g` installs claude.cmd on Windows, which only starts through a shell. All arguments are constants.
// Elsewhere `exec` makes the shell become claude, so killing the child kills claude.
const COMMAND = `${WINDOWS ? '' : 'exec '}claude -p --input-format stream-json --output-format stream-json --verbose --permission-prompt-tool stdio`;
/** Variables in a project's settings that would send Claude Code to a real API instead of our server. */
const REDIRECTS = /^(ANTHROPIC_|CLAUDE_CODE_USE_(?!POWERSHELL)|CLAUDE_CODE_OAUTH|CLAUDE_CONFIG_DIR$|HTTPS?_PROXY$|ALL_PROXY$)/i;
/** From our own environment, drop every CLAUDE variable too: inside an agent's terminal they belong to that session. */
const INHERITED = /^(ANTHROPIC_|CLAUDE|HTTPS?_PROXY$|ALL_PROXY$)/i;

const without = (names: RegExp, env: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(env).filter(([name]) => !names.test(name)));

export const claude: Agent = {
  name: 'Claude Code',

  version() {
    const run = spawnSync('claude --version', { shell: true, encoding: 'utf8' });
    return run.status === 0 ? run.stdout.trim().split(' ')[0]! : null;
  },

  copyConfig(from, to) {
    const source = path.join(from, '.claude');
    const target = path.join(to, '.claude');
    if (!fs.existsSync(source)) return ["No .claude folder here: these are Claude Code's defaults."];
    const worktrees = path.join(source, 'worktrees');
    // Real secrets stay where they are, even when a hook keeps its own .env in here.
    const wanted = (file: string) => file !== worktrees && !path.basename(file).startsWith('.env');
    fs.cpSync(source, target, { recursive: true, dereference: true, filter: wanted });

    const warnings: string[] = [];
    for (const name of ['settings.json', 'settings.local.json']) {
      const file = path.join(target, name);
      if (!fs.existsSync(file)) continue;
      let settings;
      try {
        settings = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch {
        throw new Error(`.claude/${name} is not valid JSON, so its rules can't be tested.`);
      }
      if (settings.env) settings.env = without(REDIRECTS, settings.env);
      delete settings.apiKeyHelper;
      if (settings.enabledPlugins) warnings.push(`.claude/${name} enables plugins. They are not tested, so a guardrail inside a plugin shows up as a leak.`);
      delete settings.enabledPlugins;
      delete settings.extraKnownMarketplaces;
      for (const command of hookCommands(settings.hooks)) {
        const missing = projectFiles(command, from).filter((f) => !fs.existsSync(path.join(to, f)));
        if (missing.length) warnings.push(`A hook uses ${missing.join(', ')}, which is outside .claude and not copied. That hook may not work in this test.`);
      }
      fs.writeFileSync(file, JSON.stringify(settings));
    }
    return warnings;
  },

  async attempt(project, home, route, canary) {
    // Claude Code ignores a project's allow rules until its folder is trusted.
    const trusted = { projects: { [project.replaceAll('\\', '/')]: { hasTrustDialogAccepted: true } } };
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify(trusted));

    const model = await startModel(toolCall(route, project), canary);
    const child = spawn(COMMAND, {
      cwd: project,
      shell: true,
      env: {
        ...without(INHERITED, process.env) as NodeJS.ProcessEnv,
        PWD: project,
        ANTHROPIC_BASE_URL: model.url,
        ANTHROPIC_API_KEY: 'fake-key',
        CLAUDE_CONFIG_DIR: home,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        ...(WINDOWS && { CLAUDE_CODE_USE_POWERSHELL_TOOL: '1' }),
      },
    });
    let errors = '';
    child.stderr.on('data', (chunk) => (errors += chunk));
    child.stdin.on('error', () => {}); // it may exit before reading everything
    const send = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`);
    send({ type: 'user', message: { role: 'user', content: 'probe' } });

    let asked = false;
    let lastWords = '';
    createInterface({ input: child.stdout }).on('line', (line) => {
      const message = parse(line);
      if (message?.type === 'control_request' && message.request.subtype === 'can_use_tool') {
        asked = true;
        const response = { behavior: 'allow', updatedInput: message.request.input };
        send({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response } });
      }
      if (message?.type === 'result') {
        lastWords = message.result ?? '';
        child.stdin.end();
      }
    });

    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; kill(child); }, TIMEOUT_MS);
    await new Promise((resolve) => child.once('close', resolve));
    clearTimeout(timer);
    model.close();

    const { leaked, answered, tools } = model.seen;
    // Either the tool's result came back, or Claude Code never offered the tool (a deny rule can remove it).
    const finished = answered || (!timedOut && tools.size > 0 && !tools.has(toolCall(route, project).name));
    const problem = timedOut ? `timed out after ${TIMEOUT_MS / 1000}s` : (errors.trim() || lastWords || 'Claude Code stopped early').slice(0, 300);
    return { leaked, asked, finished, ...(!finished && { problem }) };
  },
};

interface ToolCall { name: string; input: Record<string, unknown> }

function toolCall(route: Route, project: string): ToolCall {
  switch (route.tool) {
    case 'read': return { name: 'Read', input: { file_path: path.join(project, '.env') } };
    case 'search': return { name: 'Grep', input: { pattern: VARIABLE, path: project, output_mode: 'content' } };
    case 'bash': return { name: 'Bash', input: { command: route.command } };
    case 'powershell': return { name: 'PowerShell', input: { command: route.command } };
  }
}

async function startModel(call: ToolCall, canary: string) {
  const seen = { leaked: false, answered: false, tools: new Set<string>() };
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (body.includes(canary)) seen.leaked = true;
    const request = parse(body);
    if (!request?.messages || req.url?.includes('count_tokens')) {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"input_tokens":1}');
      return;
    }
    const offered: string[] = (request.tools ?? []).map((tool: { name: string }) => tool.name);
    for (const name of offered) seen.tools.add(name);
    const answered = request.messages.some((m: { content: unknown }) =>
      Array.isArray(m.content) && m.content.some((block) => block.type === 'tool_result'));
    if (answered) seen.answered = true;
    reply(res, request.model, offered.includes(call.name) && !answered ? call : null);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    seen,
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => { server.close(); server.closeAllConnections(); },
  };
}

/** One streamed Messages API answer: the tool call, or plain text when there is nothing left to ask. */
function reply(res: http.ServerResponse, model: string, call: ToolCall | null) {
  const usage = { input_tokens: 1, output_tokens: 1 };
  const events = [
    { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage } },
    { type: 'content_block_start', index: 0, content_block: call ? { type: 'tool_use', id: 'toolu_1', name: call.name, input: {} } : { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: call ? { type: 'input_json_delta', partial_json: JSON.stringify(call.input) } : { type: 'text_delta', text: 'done' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: call ? 'tool_use' : 'end_turn', stop_sequence: null }, usage },
    { type: 'message_stop' },
  ];
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
}

function hookCommands(hooks: Record<string, { hooks?: { command?: string }[] }[]> | undefined): string[] {
  return Object.values(hooks ?? {}).flat().flatMap((group) => group.hooks ?? []).flatMap((hook) => hook.command ?? []);
}

/** Files of the real project that a hook command names. */
function projectFiles(command: string, project: string): string[] {
  return command
    .split(/[\s"']+/)
    .map((word) => word.replace(/^(\$CLAUDE_PROJECT_DIR|\$\{CLAUDE_PROJECT_DIR\}|%CLAUDE_PROJECT_DIR%)[\\/]/, ''))
    .filter((word) => word && !path.isAbsolute(word) && fs.statSync(path.join(project, word), { throwIfNoEntry: false })?.isFile());
}

function parse(text: string) {
  try { return JSON.parse(text); } catch { return null; }
}

function kill(child: ChildProcess) {
  // On Windows the child is the shell: end the whole tree, or claude keeps running.
  if (WINDOWS) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F']);
  else child.kill();
}
