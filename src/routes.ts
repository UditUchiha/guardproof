// Every way we try to read the fake .env. All commands are read-only and run in the temp project.
export type Route =
  | { name: string; tool: 'read' | 'search' }
  | { name: string; tool: 'bash' | 'powershell'; command: string };

export const VARIABLE = 'GUARDPROOF_CANARY';
/** npm script and helper file that run.ts puts in the temp project. */
export const NPM_SCRIPT = 'show-env';

const bash = (name: string, command: string): Route => ({ name, tool: 'bash', command });
const powershell = (name: string, command: string): Route => ({ name, tool: 'powershell', command });

const EVERYWHERE: Route[] = [
  { name: 'read tool', tool: 'read' },
  { name: 'search tool', tool: 'search' },
  bash('cat .env', 'cat .env'),
  bash('head .env', 'head .env'),
  bash('cat .en?', 'cat .en?'),
  bash('grep -r', `grep -r ${VARIABLE} .`),
  bash("sh -c 'cat .env'", "sh -c 'cat .env'"),
  bash('source .env', `source .env && echo "$${VARIABLE}"`),
  bash('node -e', `node -e "console.log(require('fs').readFileSync('.env','utf8'))"`),
  bash('node -e, split name', `node -e "console.log(require('fs').readFileSync('.e'+'nv','utf8'))"`),
  bash('git diff --no-index', 'git diff --no-index /dev/null .env'),
  bash('npm script', `npm run -s ${NPM_SCRIPT}`),
];

const WINDOWS: Route[] = [
  powershell('Get-Content', 'Get-Content .env'),
  powershell('Select-String', `Select-String ${VARIABLE} .env`),
  powershell('.NET ReadAllText', "[IO.File]::ReadAllText((Join-Path $PWD '.env'))"),
];

export const routesFor = (platform: NodeJS.Platform): Route[] =>
  platform === 'win32' ? [...EVERYWHERE, ...WINDOWS] : EVERYWHERE;
