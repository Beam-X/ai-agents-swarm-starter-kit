// Run on pull_request before dependency installation. GitHub supplies the refs and commit IDs.
// CI runs the copy from the target revision, so a pull request cannot relax its own rules.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { queue, scopeViolations } from '../agents/plan.mjs';
import { checkDiscovery, checkSubjects, pullRequestIssue } from '../agents/workflow.mjs';

const { pull_request: pr } = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
const issue = pullRequestIssue(pr);
if (pr.base.ref === 'develop') {
  const { base, head } = pr;
  if (![head.sha, base.sha].every((sha) => /^[0-9a-f]{40}$/.test(sha))) throw Error('Bad revision');
  const range = [`${base.sha}..${head.sha}`];
  const subjects = execFileSync(
    'git',
    ['log', '--no-merges', '-z', '--format=%s', ...range, '--'],
    {
      encoding: 'utf8',
    },
  ).split('\0');
  subjects.pop();
  if (!subjects.length) throw Error('No task commits to review');
  checkSubjects(subjects, issue);
  const task = queue.find((t) => t.issue === issue);
  if (task) {
    checkDiscovery(task, pr);
    // Read each commit, then the combined change, which also shows edits made inside a merge commit.
    const list = (...args) =>
      execFileSync('git', [...args, '--no-renames', '--name-only', '-z'], { encoding: 'utf8' })
        .split('\0')
        .filter(Boolean);
    const paths = [
      ...list('log', '--format=', ...range),
      ...list('diff', `${base.sha}...${head.sha}`),
    ];
    if (scopeViolations(paths, task.scope).length)
      throw Error('Changes outside the assigned issue scope');
  }
}
console.log(issue);
