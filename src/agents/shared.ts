import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';

export const WINDOWS = process.platform === 'win32';
export const TIMEOUT_MS = 60_000;

/** Never passed on from our own environment: real APIs, proxies, and the agent session guardproof was started from. */
const INHERITED = /^(ANTHROPIC_|CLAUDE|OPENCODE|HTTPS?_PROXY$|ALL_PROXY$)(?!.*GIT_BASH_PATH$)/i;

export const without = (names: RegExp, env: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(env).filter(([name]) => !names.test(name)));

export function parse(text: string) {
  try { return JSON.parse(text); } catch { return null; }
}

export interface ToolCall { name: string; input: Record<string, unknown> }

/** What the scripted model saw of one attempt. */
export class Seen {
  leaked = false;
  answered = false;
  tools = new Set<string>();

  /** Either the tool's result came back, or the agent ran to the end without offering the tool (a rule can remove it). */
  finished(call: ToolCall, ranToEnd: boolean): boolean {
    return this.answered || (ranToEnd && this.tools.size > 0 && !this.tools.has(call.name));
  }
}

/** Copies agent config. Real secrets stay where they are, even when a hook or plugin keeps its own .env in there. */
export function copyFolder(from: string, to: string, skip?: string) {
  const wanted = (file: string) => file !== skip && !path.basename(file).startsWith('.env');
  fs.cpSync(from, to, { recursive: true, dereference: true, filter: wanted });
}

export async function listen(handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void) {
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    handler(req, body, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => { server.close(); server.closeAllConnections(); },
  };
}

export function installedVersion(command: string): string | null {
  const run = spawnSync(`${command} --version`, { shell: true, encoding: 'utf8' });
  return run.status === 0 ? run.stdout.trim().split(' ')[0]! : null;
}

const running = new Set<ChildProcessWithoutNullStreams>();
process.on('exit', () => running.forEach(kill)); // Ctrl+C

/** Starts an agent. `command` goes through a shell, because npm installs agents as .cmd files on Windows: constants only. */
export function launch(command: string, cwd: string, env: Record<string, string>) {
  const child = spawn(command, {
    cwd,
    env: { ...without(INHERITED, process.env), PWD: cwd, ...env } as NodeJS.ProcessEnv,
    shell: true,
    detached: !WINDOWS, // its own process group, so kill() reaches everything it started
  });
  running.add(child);
  child.once('close', () => running.delete(child));
  child.stdin.on('error', () => {}); // it may exit before reading everything
  return child;
}

/** Ends the agent and everything it started. */
export function kill(child: ChildProcessWithoutNullStreams) {
  if (WINDOWS) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F']);
  else try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* already gone */ }
}
