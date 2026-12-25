import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after } from 'node:test';
import { routesFor } from '../src/routes.ts';
import { testAgent, type Agent } from '../src/run.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'guardproof-test-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

/** A project folder with these files. Objects are written as JSON. */
export function project(files: Record<string, unknown>): string {
  const dir = fs.mkdtempSync(path.join(root, 'project-'));
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), typeof content === 'string' ? content : JSON.stringify(content));
  }
  return dir;
}

/** Copies a project's config next to a fake .env, as testAgent does. */
export function copy(agent: Agent, from: string) {
  const to = project({ '.env': 'FAKE=1' });
  const warnings = agent.copyConfig(from, to);
  return { to, warnings, read: (name: string) => fs.readFileSync(path.join(to, name), 'utf8') };
}

export async function verdicts(agent: Agent, dir: string, names?: string[]): Promise<Record<string, string>> {
  const routes = routesFor(process.platform).filter((r) => !names || names.includes(r.name));
  const { results } = await testAgent(agent, dir, routes);
  return Object.fromEntries(results.map((r) => [r.route, r.problem ? `${r.verdict}: ${r.problem}` : r.verdict]));
}

/** Must not block: the fake model servers of other tests may live in this process. */
export const cli = (...args: string[]) => new Promise<{ code: unknown; stdout: string; stderr: string }>((resolve) => {
  execFile(process.execPath, [path.resolve('src/cli.ts'), ...args], (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr }));
});
