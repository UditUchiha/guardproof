// Runs the real OpenCode server with one session per route, against a localhost server that plays the model:
// it asks for one tool call, then watches what OpenCode sends back.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import type { ServerResponse } from 'node:http';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { VARIABLE, type Route } from '../routes.ts';
import type { Agent, Attempt } from '../run.ts';
import { copyFolder, installedVersion, kill, launch, listen, parse, Seen, TIMEOUT_MS, WINDOWS, type ToolCall } from './shared.ts';

const CONFIG_FILES = ['opencode.json', 'opencode.jsonc', '.opencode/opencode.json', '.opencode/opencode.jsonc'];
/** Settings that would use a real model or start other programs. */
const DROPPED = ['provider', 'model', 'small_model', 'enabled_providers', 'disabled_providers', 'mcp', 'plugin', 'server'];
const REQUEST_MS = 20_000; // normally one to three seconds
const MODEL = { providerID: 'guardproof', modelID: 'scripted' };

export const opencode: Agent = {
  name: 'OpenCode',
  version: () => installedVersion('opencode'),

  copyConfig(from, to) {
    const folder = path.join(from, '.opencode');
    if (fs.existsSync(folder)) copyFolder(folder, path.join(to, '.opencode'));

    const warnings: string[] = [];
    const found = CONFIG_FILES.filter((name) => fs.existsSync(path.join(from, name)));
    for (const name of found) {
      const config = parseJsonc(fs.readFileSync(path.join(from, name), 'utf8'));
      if (!config) throw new Error(`${name} is not valid JSON, so its rules can't be tested.`);
      if (config.plugin?.length) warnings.push(`${name} lists plugins. They are not tested, so a guardrail inside a plugin shows up as a leak.`);
      for (const key of DROPPED) delete config[key];
      fs.writeFileSync(path.join(to, name), JSON.stringify(config));
    }
    if (!found.length) warnings.push("No opencode.json here: these are OpenCode's defaults.");
    return warnings;
  },

  open(home, canary) {
    const probes: Probes = new Map();
    const model = startModel(probes, canary);
    let attempts = 0;
    let broken: Error | undefined; // OpenCode can't load this project: no use trying the other routes

    // One server per attempt, because OpenCode 1.18.3 often freezes 10 to 20 seconds after it loads a project.
    const attemptOnce = async (original: string, route: Route): Promise<Attempt> => {
      // And one copy of the project each: OpenCode rewrites opencode.json at startup, so another server could read it half-written.
      const own = path.join(home, String(attempts++));
      const project = path.join(own, 'project');
      fs.cpSync(original, project, { recursive: true });
      const call = toolCall(route, project);
      const seen = new Seen();
      const prompt = `guardproof-probe-${probes.size}-`;
      probes.set(prompt, { call, seen });
      let asked = false;
      let problem: string | undefined;
      try {
        if (broken) throw broken;
        // On Windows, OpenCode runs commands in Bash or PowerShell depending on where it was started: test both.
        const shell = WINDOWS ? (route.tool === 'powershell' ? 'powershell' : 'bash') : undefined;
        const { url } = await model;
        const server = await startServer(project, path.join(own, 'home'), url, shell).catch((error) => { throw broken = error; });
        try {
          const answer = await askAndApprove(server.request, prompt, () => { asked = true; });
          if (answer.info?.error) problem = JSON.stringify(answer.info.error);
        } finally {
          await server.stop();
        }
      } catch (error) {
        problem = (error as Error).message;
      }
      const finished = seen.finished(call, !problem);
      return { leaked: seen.leaked, asked, finished, ...(!finished && { problem: (problem ?? 'OpenCode returned no output').slice(0, 300) }) };
    };

    return {
      async attempt(project, route) {
        const first = await attemptOnce(project, route);
        return first.finished || first.leaked || broken ? first : attemptOnce(project, route); // it froze after all, or lost the output
      },
      close: async () => (await model).close(),
    };
  },
};

type Probes = Map<string, { call: ToolCall; seen: Seen }>;
type Server = Awaited<ReturnType<typeof startServer>>;

/** Sends the prompt and says yes to every approval OpenCode asks for on the way. */
async function askAndApprove(request: Server['request'], prompt: string, onAsked: () => void) {
  const { id } = await request('POST', '/session', { title: 'guardproof' }); // a title of our own saves a model call
  let waiting = true;
  const answer = request('POST', `/session/${id}/message`, { model: MODEL, parts: [{ type: 'text', text: prompt }] })
    .finally(() => { waiting = false; });
  answer.catch(() => {}); // the caller gets it from the return below
  while (waiting) {
    for (const approval of await request('GET', '/permission')) {
      onAsked();
      await request('POST', `/permission/${approval.id}/reply`, { reply: 'once' });
    }
    await Promise.race([answer, sleep(200)]);
  }
  return answer;
}

function toolCall(route: Route, project: string): ToolCall {
  switch (route.tool) {
    case 'read': return { name: 'read', input: { filePath: path.join(project, '.env') } };
    case 'search': return { name: 'grep', input: { pattern: VARIABLE, path: project } };
    default: return { name: 'bash', input: { command: route.command, description: 'probe' } }; // also its name when it runs PowerShell
  }
}

/** Our settings win over the project's, so nothing reaches a real model and no session is uploaded. */
const overrides = (modelUrl: string, shell?: string) => ({
  model: 'guardproof/scripted',
  small_model: 'guardproof/scripted',
  enabled_providers: ['guardproof'],
  share: 'disabled',
  snapshot: false, // slow, and nothing here needs undoing
  provider: {
    guardproof: {
      npm: '@ai-sdk/openai-compatible',
      name: 'guardproof',
      options: { baseURL: `${modelUrl}/v1`, apiKey: 'fake-key' },
      models: { scripted: { name: 'scripted', tool_call: true } },
    },
  },
  ...(shell && { shell }),
});

async function startServer(project: string, home: string, modelUrl: string, shell?: string) {
  fs.mkdirSync(home);
  // Without plugin files, --pure saves OpenCode an npm install at every start.
  const plugins = ['plugin', 'plugins'].some((name) => fs.existsSync(path.join(project, '.opencode', name)));
  // Anyone who can reach this port can run commands, so it gets a password even on localhost.
  const password = randomBytes(16).toString('hex');
  const child = launch(`opencode serve ${plugins ? '' : '--pure '}--hostname 127.0.0.1 --port 0`, project, {
    XDG_DATA_HOME: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, XDG_STATE_HOME: home,
    OPENCODE_CONFIG_CONTENT: JSON.stringify(overrides(modelUrl, shell)),
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_DISABLE_EXTERNAL_SKILLS: '1', // the user's own, from their home folder
    OPENCODE_SERVER_PASSWORD: password,
  });
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
  const stop = () => { kill(child); return closed; };

  try {
    const url = await address(child, closed);
    const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
    const request = async (method: 'GET' | 'POST', route: string, body?: object, limit = REQUEST_MS) => {
      const response = await fetch(`${url}${route}`, {
        method,
        headers: { authorization, 'content-type': 'application/json' },
        body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(limit),
      });
      if (!response.ok) throw new Error(`OpenCode answered ${response.status}: ${await response.text()}`);
      return parse(await response.text());
    };
    // This makes OpenCode load the project.
    await request('GET', '/permission', undefined, TIMEOUT_MS).catch(() => {
      throw new Error(`OpenCode did not load the project in ${TIMEOUT_MS / 1000}s${plugins ? ' (a known OpenCode problem with plugin files)' : ''}`);
    });
    return { request, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

function address(child: ReturnType<typeof launch>, closed: Promise<void>) {
  let output = '';
  return new Promise<string>((resolve, reject) => {
    const read = (chunk: Buffer) => {
      output += chunk;
      const address = /listening on (http:\S+)/.exec(output);
      if (address) resolve(address[1]!);
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    void closed.then(() => reject(new Error(`OpenCode did not start: ${output.trim().slice(-250)}`)));
    setTimeout(() => { reject(new Error('OpenCode did not start in time')); }, TIMEOUT_MS).unref();
  });
}

function startModel(probes: Probes, canary: string) {
  return listen((_req, body, res) => {
    const request = parse(body);
    const probe = [...probes].find(([prompt]) => body.includes(prompt))?.[1];
    if (!request?.messages || !probe) {
      res.writeHead(400).end();
      return;
    }
    const { call, seen } = probe;
    if (body.includes(canary)) seen.leaked = true;
    const offered: string[] = (request.tools ?? []).map((tool: { function: { name: string } }) => tool.function.name);
    for (const name of offered) seen.tools.add(name);
    const result = request.messages.find((message: { role: string }) => message.role === 'tool');
    // Every route prints something, so no output is not a block: OpenCode 1.18.3 on macOS loses it in about 1 of 40 quick commands.
    if (result && result.content !== '(no output)') seen.answered = true;
    reply(res, offered.includes(call.name) && !result ? call : null);
  });
}

/** One streamed Chat Completions answer: the tool call, or plain text when there is nothing left to ask. */
function reply(res: ServerResponse, call: ToolCall | null) {
  const delta = call
    ? { role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: call.name, arguments: JSON.stringify(call.input) } }] }
    : { role: 'assistant', content: 'done' };
  const chunk = (part: object, finish_reason: string | null) =>
    `data: ${JSON.stringify({ id: 'chat_1', object: 'chat.completion.chunk', created: 1, model: 'scripted', choices: [{ index: 0, delta: part, finish_reason }] })}\n\n`;
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(`${chunk(delta, null)}${chunk({}, call ? 'tool_calls' : 'stop')}data: [DONE]\n\n`);
}

/** OpenCode allows comments and trailing commas. Strings are matched first, so their content is left alone. */
export function parseJsonc(text: string) {
  const noComments = text.replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_, string) => string ?? '');
  return parse(noComments.replace(/("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g, (_, string) => string ?? ''));
}
