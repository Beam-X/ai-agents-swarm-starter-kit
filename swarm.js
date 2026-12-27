#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { issueText } from './agents/plan.mjs';
import { example, initialize } from './tools/init.mjs';

const [command, ...args] = process.argv.slice(2);
const help = `AI Agents Swarm Starter Kit

  node swarm.js demo                             Rehearse a task offline in a temporary Git repository
  node swarm.js example                          Print a sample issue title and body
  node swarm.js init OWNER/REPO [--example N]    Configure a fresh copy, optionally for open issue N
  node swarm.js list                             List queued tasks and active worktrees
  node swarm.js issue TASK                       Print the issue text for a queued task
  node swarm.js inspect TASK                     Preview the evidence for discovery
  node swarm.js doctor                           Check sign-ins, Git and Docker
  node swarm.js discover TASK --live             Run discovery and an independent audit
  node swarm.js start TASK --live                Work through review and testing, stopping at a local commit
  node swarm.js status                           Show jobs, worktrees and the current batch
  node swarm.js report TASK                      Inspect the recorded outcome
  node swarm.js usage [TASK] [--month YYYY-MM]   Show local usage and available estimates
  node swarm.js publish TASK                     Push a verified branch and open a PR into develop

More commands and recovery steps in docs/operations.md. Only --live can invoke models.`;
try {
  if (Number(process.versions.node.split('.')[0]) < 24) throw Error('Use Node.js 24 or newer');
  if (!command || ['help', '--help', '-h'].includes(command)) console.log(help);
  else if (command === 'demo' || command === 'example') {
    if (args.length) throw Error('The offline commands take no arguments.');
    if (command === 'demo') await (await import('./tools/demo.mjs')).demo();
    else console.log(issueText(example));
  } else {
    if (realpathSync('.') !== realpathSync(fileURLToPath(new URL('.', import.meta.url))))
      throw Error('Run from the root of your kit checkout.');
    if (command === 'init') {
      if (!(args.length === 1 || (args.length === 3 && args[1] === '--example')))
        throw Error('Use node swarm.js init OWNER/REPO [--example ISSUE_NUMBER]');
      initialize('.', args[0], args[2]);
    } else if (['list', 'issue', 'brief', 'scope', 'refresh', 'close', 'pr'].includes(command)) {
      if (args.length !== (command === 'list' ? 0 : 1)) throw Error('See node swarm.js help');
      await import('./tools/agents.mjs');
    } else await import('./tools/swarm.mjs');
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
