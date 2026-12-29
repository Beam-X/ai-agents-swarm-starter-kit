#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { issueText } from './agents/plan.mjs';
import { example, initialize } from './tools/init.mjs';

const [command, ...args] = process.argv.slice(2);
const help = `AI Agents Swarm Starter Kit

  node swarm.mjs demo                             Rehearse a task offline in a temporary Git repository
  node swarm.mjs example                          Print a sample issue title and body
  node swarm.mjs init OWNER/REPO [--example N]    Configure a fresh copy, optionally for open issue N
  node swarm.mjs list                             List queued tasks and active worktrees
  node swarm.mjs issue TASK                       Print the issue text for a queued task
  node swarm.mjs inspect TASK                     Preview the evidence for discovery
  node swarm.mjs doctor                           Check sign-ins, Git and Docker
  node swarm.mjs discover TASK --live             Run discovery and an independent audit
  node swarm.mjs start TASK --live                Work through review and testing, stopping at a local commit
  node swarm.mjs status                           Show jobs, worktrees and the current batch
  node swarm.mjs report TASK                      Inspect the recorded outcome
  node swarm.mjs usage [TASK] [--month YYYY-MM]   Show local usage and available estimates
  node swarm.mjs publish TASK                     Push a verified branch and open a PR into develop

More commands and recovery steps in docs/operations.md. Only --live can invoke models.`;
try {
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
        throw Error('Use node swarm.mjs init OWNER/REPO [--example ISSUE_NUMBER]');
      initialize('.', args[0], args[2]);
    } else if (['list', 'issue', 'brief', 'scope', 'refresh', 'close', 'pr'].includes(command)) {
      if (args.length !== (command === 'list' ? 0 : 1)) throw Error('See node swarm.mjs help');
      await import('./tools/agents.mjs');
    } else await import('./tools/swarm.mjs');
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
