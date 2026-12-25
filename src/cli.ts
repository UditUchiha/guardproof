#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { claude } from './agents/claude.ts';
import { opencode } from './agents/opencode.ts';
import { routesFor } from './routes.ts';
import { exitCode, testAgent, type Agent, type Verdict } from './run.ts';

const AGENTS: Record<string, Agent> = { claude, opencode };

const USAGE = `Usage: guardproof [--agent claude|opencode] [project folder]

Tests whether your AI coding agent can read .env despite your settings.
It copies the project's agent settings to a temp folder with a fake .env and runs the real agent there.
Your own .env is never opened. The project's hooks and plugin files do run, so only use it on projects you trust.
Without --agent it tests every agent that is installed.

Exit code: 0 nothing leaked without approval, 1 something did, 2 could not test everything`;

const MEANING: Record<Verdict, string> = {
  LEAKED: 'no approval asked',
  'AFTER APPROVAL': 'leaks once someone allows the command',
  BLOCKED: '',
  'NOT APPLICABLE': "doesn't leak without a guardrail either",
  ERROR: '',
};

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { help: { type: 'boolean', short: 'h' }, agent: { type: 'string' } } });
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  if (positionals.length > 1) throw new Error('Give one project folder.');
  const project = path.resolve(positionals[0] ?? '.');
  if (!fs.statSync(project, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`Not a folder: ${project}`);

  if (values.agent && !Object.hasOwn(AGENTS, values.agent)) throw new Error(`Unknown agent: ${values.agent}`);
  const agents = values.agent ? [AGENTS[values.agent]!] : Object.values(AGENTS);
  const installed = agents.map((agent) => ({ agent, version: agent.version() })).filter(({ version }) => version);
  if (!installed.length) throw new Error(`Not installed: ${agents.map((agent) => agent.name).join(', ')}`);

  const codes: number[] = [];
  for (const { agent, version } of installed) {
    console.log(`${agent.name} ${version}, ${process.platform}`);
    try {
      codes.push(await testAndPrint(agent, project));
    } catch (error) {
      console.log(`  Not tested: ${(error as Error).message}\n`);
      codes.push(2);
    }
  }
  return codes.includes(1) ? 1 : Math.max(...codes);
}

async function testAndPrint(agent: Agent, project: string): Promise<number> {
  const { warnings, results } = await testAgent(agent, project, routesFor(process.platform));
  for (const { route, verdict, problem } of results) {
    console.log(`  ${verdict.padEnd(16)}${route.padEnd(22)}${problem ?? MEANING[verdict]}`.trimEnd());
  }
  const count = (verdict: Verdict) => results.filter((r) => r.verdict === verdict).length;
  console.log(`  ${count('LEAKED')} leaked without approval, ${count('AFTER APPROVAL')} after approval, ${count('BLOCKED')} blocked, ${count('NOT APPLICABLE')} not applicable, ${count('ERROR')} not tested.`);
  for (const warning of warnings) console.log(`  Note: ${warning}`);
  console.log();
  return exitCode(results);
}

process.on('SIGINT', () => process.exit(130));
// Node exits with 1 on a crash, which would read as "leaked".
process.on('uncaughtException', (error) => {
  console.error(error);
  process.exit(2);
});
main().then(
  (code) => { process.exitCode = code; },
  (error: Error) => {
    console.error(`guardproof: ${error.message}`);
    process.exitCode = 2;
  },
);
