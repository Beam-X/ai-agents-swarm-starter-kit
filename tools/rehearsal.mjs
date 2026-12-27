import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { queue } from '../agents/plan.mjs';
import { directory, git, read } from './swarm/evidence.mjs';
import { call } from './swarm/workspace.mjs';
import { controlFiles } from './swarm/sandbox.mjs';
import { jobFile, supervise } from './swarm/supervisor.mjs';

export function discovery(packet) {
  const cite = (path, quote, finding) => {
    const source = packet.sources.find((s) => s.path === path);
    const [line] = source.lines.find(([, value]) => value.includes(quote));
    return { source: source.id, line, quote, finding };
  };
  const observations = [
    cite('docs/goal.md', 'any run of whitespace', 'The goal includes tabs and line breaks.'),
    cite('src/words.js', "split(' ')", 'Only literal spaces currently split words.'),
  ];
  const { id, issue, scope } = packet.task;
  return {
    proposal: {
      id,
      issue,
      scope,
      observations,
      assignment: 'Treat runs of whitespace as word separators in countWords.',
      success: 'Two words separated by a tab count as two.',
      failure: 'A tab and a newline on their own must count as zero words.',
      verification:
        'Run node --test tests/words.test.js and confirm both new assertions detect the old splitter.',
      gaps: [],
    },
    review: {
      decision: 'approve',
      challenge:
        'A literal-space splitter counts a newline as a word. The blank-input case catches this.',
      citations: [
        cite(
          'src/words.js',
          'filter(Boolean)',
          'Filtering empty tokens alone cannot remove a tab.',
        ),
        cite('docs/goal.md', 'Blank input has zero words', 'All whitespace must produce zero.'),
      ],
      concerns: [],
    },
  };
}

const regression = String.raw`
test('counts mixed whitespace and excludes blank input', () => {
  assert.equal(countWords('red\tgreen\nblue'), 3);
  assert.equal(countWords('\t\n'), 0);
});
`;
async function respond(client, _model, prompt, _signal, { phase }, session) {
  const data = JSON.parse(prompt.split('\n').at(-1));
  assert.equal(client, ['discover', 'write'].includes(phase) ? 'claude' : 'codex');
  if (phase === 'discover' || phase === 'audit') {
    const pair = discovery(data.packet);
    return JSON.stringify(phase === 'discover' ? pair.proposal : pair.review);
  }
  const config = read(session.file);
  const tool = (name, args) => call(config, name, args);
  const path = 'tests/words.test.js';
  if (phase === 'write') {
    await tool('read_file', { path });
    const tests = readFileSync(join(config.root, path), 'utf8');
    await tool('write_file', { path, content: tests + regression });
    await tool('edit_file', { path: 'src/words.js', old: "split(' ')", new: 'split(/\\s+/)' });
    return JSON.stringify({ summary: 'Added mixed whitespace checks and changed the splitter.' });
  }
  assert.equal(phase, 'review');
  assert.deepEqual(config.write, []);
  assert.match(data.diff, /counts mixed whitespace/);
  assert.match(await tool('read_file', { path: 'src/words.js' }), /split\(\/\\s\+\//);
  return JSON.stringify({
    decision: 'approve',
    reason: 'The assertions exercise the public counter on both mixed and blank input.',
  });
}

// The rehearsal only runs the fixed local fixture. Live changes always use Docker.
async function verifyFixture(root, job, _signal, progress) {
  const task = queue.find((t) => t.id === job.id);
  for (const [mode, files] of [
    ['verify', job.files],
    ['control', controlFiles(task, job.files)],
  ]) {
    const cwd = mkdtempSync(join(tmpdir(), 'swarm-stage-'));
    try {
      for (const item of ['agents', 'tools', 'examples', 'src', 'tests', 'package.json'])
        cpSync(join(root, item), join(cwd, item), { recursive: true });
      writeFileSync(
        join(cwd, 'stage.mjs'),
        "import { check } from './tools/swarm/check-candidate.mjs'; import { readFileSync } from 'node:fs'; await check(JSON.parse(readFileSync(0,'utf8')));",
      );
      const result = execFileSync(process.execPath, ['stage.mjs'], {
        cwd,
        input: JSON.stringify({ id: task.id, mode, files }),
        encoding: 'utf8',
        timeout: 30000,
      });
      if (mode === 'control') assert.match(result, /Detected defect in counts mixed whitespace/);
      progress(mode, 0, result);
      console.log(
        mode === 'verify'
          ? '✓ New and existing tests pass.'
          : '✓ The new assertion fails on the original code.',
      );
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }
  return { ok: true };
}
export function ports() {
  return {
    refresh() {},
    checkIssue() {
      return 'simulated';
    },
    imageFor() {},
    subscription: respond,
    verify: verifyFixture,
    publish() {
      throw Error('The demo cannot publish');
    },
  };
}
export const options = { ids: ['WORDS-01'], jobs: 1, discoveryOnly: false, publish: false };
if (import.meta.main) {
  const root = process.cwd();
  assert.equal(git(root, 'remote').trim(), '');
  assert.equal(git(root, 'log', '-1', '--format=%s').trim(), 'Initial example');
  await supervise(root, options, ports());
  const job = read(jobFile(directory(root), 'WORDS-01'));
  assert.equal(job.phase, 'ready');
  assert.equal(job.proof.review.decision, 'approve');
  assert.equal(job.reviewed, job.verified);
  assert.equal(git(job.lease.path, 'rev-parse', 'HEAD').trim(), job.commit);
  assert.equal(git(root, 'status', '--porcelain'), '');
  console.log(
    '✓ Ready on',
    job.lease.branch,
    '·',
    git(job.lease.path, 'log', '-1', '--format=%s').trim(),
  );
}
