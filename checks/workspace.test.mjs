import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { candidate, candidateDiff, whitespace } from '../tools/swarm/candidate.mjs';
import { git, steadily } from '../tools/swarm/evidence.mjs';

function worktree(t, config = {}) {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'swarm-workspace-')));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const root = join(temp, 'tree');
  const modules = join(temp, 'packages');
  mkdirSync(join(modules, 'node_modules', 'demo-package'), { recursive: true });
  writeFileSync(join(modules, 'node_modules', 'demo-package', 'package.json'), '{}');
  mkdirSync(join(root, 'apps/web/[id]'), { recursive: true });
  writeFileSync(join(root, '.gitignore'), '.env\nnode_modules\n');
  writeFileSync(join(root, '.env'), 'TOKEN=private');
  writeFileSync(join(root, 'apps/web/[id]/page.tsx'), 'one\ntwo\ntwo\nthree');
  writeFileSync(join(root, 'policy.md'), 'Only a maintainer changes this');
  symlinkSync(join(temp, 'outside.txt'), join(root, 'apps/web/link.ts'));
  writeFileSync(join(temp, 'outside.txt'), 'outside');
  git(root, 'init', '-b', 'develop');
  git(root, 'add', '.');
  git(root, '-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-m', 'Fixture');
  const file = join(temp, 'session.json');
  const log = join(temp, 'session.jsonl');
  const settings = {
    id: 'DEMO-01',
    root,
    modules,
    scope: ['apps/web'],
    log,
    branch: 'develop',
  };
  settings.base = git(root, 'rev-parse', 'HEAD').trim();
  writeFileSync(file, JSON.stringify({ ...settings, write: ['apps/web'], ...config }));
  return { temp, root, file, log };
}
function connect(t, file, env = process.env) {
  const child = spawn(process.execPath, ['tools/swarm/workspace.mjs', file], { env });
  t.after(() => child.kill());
  const waiting = new Map();
  createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    waiting.get(message.id)(message);
  });
  let id = 0;
  const request = (method, params) =>
    new Promise((done) => {
      waiting.set(++id, done);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  const call = async (name, args) => {
    const { result } = await request('tools/call', { name, arguments: args });
    return { text: result.content[0].text, isError: result.isError };
  };
  return { child, request, call };
}

test('a writer can search, read and edit its paths over the protocol', async (t) => {
  const { root, file, log } = worktree(t);
  const { request, call } = connect(t, file);
  const { result } = await request('initialize', { protocolVersion: '2025-06-18' });
  assert.equal(result.protocolVersion, '2025-06-18');
  const names = (await request('tools/list')).result.tools.map((entry) => entry.name);
  assert.deepEqual(names, ['list_files', 'search', 'read_file', 'edit_file', 'write_file']);
  assert.equal((await request('unknown')).error.code, -32601);

  const page = 'apps/web/[id]/page.tsx';
  assert.match((await call('list_files', { path: 'apps' })).text, /\[id\]\/page\.tsx/);
  assert.match((await call('search', { pattern: 'thr..' })).text, /page\.tsx:4:three/);
  assert.match(
    (await call('read_file', { path: page, first: 2, last: 2 })).text,
    /^2\ttwo\nLines 2-2/,
  );
  assert.match(
    (await call('edit_file', { path: page, old: 'two', new: '2' })).text,
    /exactly once/,
  );
  await call('edit_file', { path: page, old: 'one\ntwo', new: 'one\n$& literal' });
  assert.equal(readFileSync(join(root, page), 'utf8'), 'one\n$& literal\ntwo\nthree');
  await call('write_file', { path: 'apps/web/new/view.ts', content: 'export {};' });
  assert.match((await call('search', { pattern: 'export' })).text, /new\/view\.ts/);
  assert.match(
    (await call('list_files', { path: 'node_modules/demo-package' })).text,
    /package\.json/,
  );

  const history = readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(history[0].ready, true);
  assert.deepEqual(history.at(-2), { ...history.at(-2), tool: 'search', ok: true });
});
test('scope, ignored files, links and Git metadata stay out of reach', async (t) => {
  const { temp, root, file } = worktree(t);
  const { call } = connect(t, file);
  for (const path of ['policy.md', 'apps/web2/a.ts', 'apps/web/link.ts', 'apps/web/.env'])
    assert.ok((await call('write_file', { path, content: 'x' })).isError, path);
  for (const path of [
    '.git/config',
    '../outside.txt',
    join(temp, 'outside.txt'),
    'apps/../policy.md',
  ])
    for (const [name, rest] of [
      ['read_file', {}],
      ['write_file', { content: 'x' }],
    ])
      assert.match(
        (await call(name, { path, ...rest })).text,
        /relative to the repository|Outside/,
      );
  for (const path of ['.env', 'apps/web/link.ts', 'node_modules/../.env'])
    assert.ok((await call('read_file', { path })).isError, path);
  assert.equal((await call('search', { pattern: 'incoming' })).text, 'No matches');
  assert.match(
    (await call('write_file', { path: 'node_modules/a.js', content: 'x' })).text,
    /Outside/,
  );
  assert.equal(readFileSync(join(temp, 'outside.txt'), 'utf8'), 'outside');
  assert.equal(git(root, 'status', '--porcelain'), '');
});
test('a reviewer gets no write tools, and checks run only through the container', async (t) => {
  const { temp, root, file } = worktree(t, { write: [], image: `sha256:${'a'.repeat(64)}` });
  const docker = join(temp, 'docker');
  // Stand in for the container runtime. Record what the check receives.
  writeFileSync(
    docker,
    `#!/bin/sh\necho "$@" > ${temp}/args\ncat > ${temp}/input\necho 1 failing\nexit 1\n`,
  );
  chmodSync(docker, 0o700);
  const { request, call } = connect(t, file, {
    ...process.env,
    PATH: `${temp}:${process.env.PATH}`,
  });
  const names = (await request('tools/list')).result.tools.map((entry) => entry.name);
  assert.deepEqual(names, ['list_files', 'search', 'read_file', 'run_check']);
  assert.match(
    (await call('write_file', { path: 'apps/web/a.ts', content: 'x' })).text,
    /Unknown tool/,
  );
  for (const args of [
    { check: 'shell' },
    { check: 'test' },
    { check: 'lint', path: 'tests/a.test.ts' },
  ])
    assert.ok((await call('run_check', args)).isError);
  writeFileSync(join(root, 'apps/web/a.ts'), 'candidate');
  const { text } = await call('run_check', { check: 'test', path: 'tests/unit/a.test.js' });
  assert.match(text, /^Exit code 1\n1 failing/);
  assert.match(readFileSync(join(temp, 'args'), 'utf8'), /--network=none/);
  const input = JSON.parse(readFileSync(join(temp, 'input'), 'utf8'));
  assert.deepEqual(input.files, { 'apps/web/a.ts': 'candidate' });
  assert.equal(input.mode, 'check');
});
test('a session leaves the worktree alone once its branch changes', async (t) => {
  const { root, file } = worktree(t);
  const { call } = connect(t, file);
  const page = 'apps/web/[id]/page.tsx';
  const full = join(root, page);
  await call('read_file', { path: page });
  git(root, 'switch', '-c', 'save-my-progress');
  writeFileSync(full, 'one\nonly on the other branch');
  const state = () => [
    readFileSync(full, 'utf8'),
    git(root, 'ls-files', '--stage'),
    git(root, 'status', '--porcelain'),
  ];
  const before = state();
  const attempts = [
    ['write_file', { path: page, content: 'model' }],
    ['write_file', { path: 'apps/web/new.ts', content: 'model' }],
    ['edit_file', { path: page, old: 'one', new: 'model' }],
    // Another branch is not part of what the provider may see.
    ['read_file', { path: page }],
    ['search', { pattern: 'only' }],
    ['list_files', {}],
  ];
  for (const change of [[], ['switch', '--detach']]) {
    if (change.length) git(root, ...change);
    for (const [name, args] of attempts) {
      const { text, isError } = await call(name, args);
      assert.deepEqual(state(), before, name);
      assert.ok(isError, name);
      assert.match(text, /Branch changed.*develop/);
    }
  }
  git(root, 'switch', 'develop');
  assert.ok(!(await call('edit_file', { path: page, old: 'one', new: 'model' })).isError);
  assert.equal(readFileSync(full, 'utf8'), 'model\nonly on the other branch');
});
test('replacing a file needs its current text, so an edit by a person survives', async (t) => {
  const { root, file } = worktree(t);
  const { call } = connect(t, file);
  const page = 'apps/web/[id]/page.tsx';
  const full = join(root, page);
  const replace = (content) => call('write_file', { path: page, content });
  assert.match((await replace('blind')).text, /Read all of its current text/);
  await call('read_file', { path: page });
  writeFileSync(full, 'one\nby hand');
  assert.match((await replace('stale')).text, /Read all of its current text/);
  // An exact edit keeps the rest, but the session still has not seen it.
  assert.ok(!(await call('edit_file', { path: page, old: 'one', new: '1' })).isError);
  assert.match((await replace('stale')).text, /Read all of its current text/);
  assert.equal(readFileSync(full, 'utf8'), '1\nby hand');
  await call('read_file', { path: page });
  assert.ok(!(await replace('two')).isError);
  assert.ok(!(await replace('three')).isError);
  assert.ok(!(await call('edit_file', { path: page, old: 'three', new: 'four' })).isError);
  assert.ok(!(await replace('five')).isError);
  assert.equal(readFileSync(full, 'utf8'), 'five');
});
test('a partial read is not enough to replace a file', async (t) => {
  const { root, file } = worktree(t);
  const { call } = connect(t, file);
  const page = 'apps/web/[id]/page.tsx';
  const full = join(root, page);
  const replace = (content) => call('write_file', { path: page, content });
  const show = async (first, last) => (await call('read_file', { path: page, first, last })).text;
  await show(1, 1);
  assert.match((await replace('model')).text, /Read all of its current text/);
  await show(3);
  assert.ok((await replace('model')).isError);
  await show(2, 2);
  assert.ok(!(await replace('model')).isError);

  // Long files arrive in parts, and the last line of each answer says what was shown.
  const rows = Array.from({ length: 700 }, (_, i) => `${i} ${'x'.repeat(100)}`);
  writeFileSync(full, rows.join('\n'));
  const text = await show();
  const end = Number(text.match(/\nLines 1-(\d+) of 700$/)[1]);
  assert.ok(end < 600);
  assert.ok(text.includes(`\n${end}\t${rows[end - 1]}\n`));
  assert.ok((await replace('model')).isError);
  await show(end + 1);
  assert.ok(!(await replace('model')).isError);
  // A line that is too long to show can still be edited.
  writeFileSync(full, `short\nstart${'y'.repeat(50000)}`);
  assert.match(await show(), /\nLines 1-1 of 2$/);
  await show(2);
  assert.match((await replace('model')).text, /edit_file/);
  assert.ok(!(await call('edit_file', { path: page, old: 'start', new: 'go' })).isError);

  rmSync(full);
  assert.match((await replace('model')).text, /no longer exists/);
  assert.equal(existsSync(full), false);
});
test('no tool works while a Git command holds a lock, and a stale lock is named', async (t) => {
  const { root, file } = worktree(t);
  const { call } = connect(t, file);
  const page = 'apps/web/[id]/page.tsx';
  await call('read_file', { path: page });
  for (const name of ['index', 'HEAD', 'refs/heads/develop']) {
    const lock = join(root, `.git/${name}.lock`);
    writeFileSync(lock, '');
    for (const [tool, args] of [
      ['read_file', { path: page }],
      ['write_file', { path: page, content: 'model' }],
    ]) {
      const { text, isError } = await call(tool, args);
      assert.ok(isError, `${tool} ${name}`);
      assert.match(text, /^Git holds .*try again/);
      assert.ok(text.includes(lock));
    }
    rmSync(lock);
  }
  assert.equal(readFileSync(join(root, page), 'utf8'), 'one\ntwo\ntwo\nthree');
  // A command that ends in time, such as the status check of an editor, does not disturb a session.
  const lock = join(root, '.git/index.lock');
  writeFileSync(lock, '');
  const answer = call('write_file', { path: page, content: 'model' });
  await delay(300);
  rmSync(lock);
  assert.ok(!(await answer).isError);
});
test('no tool reads or changes files while a person switches the branch', async (t) => {
  const { temp, root, file } = worktree(t, { branch: 'task' });
  const page = 'apps/web/[id]/page.tsx';
  const as = ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid'];
  // The other branch changes the page. A slow filter then holds its last file.
  git(root, 'switch', '-c', 'other');
  writeFileSync(join(root, page), 'one\nincoming text');
  writeFileSync(join(root, '.gitattributes'), 'zz.txt filter=slow\n');
  writeFileSync(join(root, 'zz.txt'), 'last');
  git(root, 'add', '.');
  git(root, ...as, 'commit', '-m', 'Other work');
  git(root, 'switch', 'develop');
  const tree = join(temp, 'task');
  git(root, 'worktree', 'add', '-b', 'task', tree);
  const settings = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...settings, root: tree }));

  const [held, go] = [join(temp, 'held'), join(temp, 'go')];
  const hold = `touch '${held}'; while [ -d '${temp}' ] && [ ! -f '${go}' ]; do sleep 0.05; done`;
  const hook = join(root, '.git/hooks/reference-transaction');
  mkdirSync(join(root, '.git/hooks'), { recursive: true });
  const points = {
    'while it replaces the files': () => git(root, 'config', 'filter.slow.smudge', `${hold}; cat`),
    'before it moves the branch': () => {
      git(root, 'config', '--unset', 'filter.slow.smudge');
      writeFileSync(hook, `#!/bin/sh\n[ "$1" = prepared ] || exit 0\n${hold}\n`, { mode: 0o700 });
    },
  };
  for (const [point, prepare] of Object.entries(points))
    await t.test(point, async (t) => {
      prepare();
      const { call } = connect(t, file);
      await call('read_file', { path: page });
      const child = spawn('git', ['-C', tree, 'switch', 'other'], { stdio: 'ignore' });
      t.after(() => child.kill());
      const done = new Promise((resolve) => child.once('exit', resolve));
      while (!existsSync(held) && child.exitCode === null) await delay(20);
      if (child.exitCode === 0)
        return t.skip('This Git version does not run the hook for a switch');
      // Git already wrote the page of the other branch, and still reports the branch of the task.
      assert.match(readFileSync(join(tree, page), 'utf8'), /incoming/);
      assert.equal(git(tree, 'branch', '--show-current').trim(), 'task');
      for (const [name, args] of [
        ['read_file', { path: page }],
        ['search', { pattern: 'incoming' }],
        ['list_files', {}],
        ['edit_file', { path: page, old: 'one', new: 'model' }],
        ['write_file', { path: 'apps/web/new.ts', content: 'model' }],
      ]) {
        const { text, isError } = await call(name, args);
        assert.ok(isError, name);
        assert.doesNotMatch(text, /incoming|zz\.txt/);
      }
      writeFileSync(go, '');
      assert.equal(await done, 0);
      assert.match((await call('read_file', { path: page })).text, /Branch changed/);
      assert.equal(git(tree, 'status', '--porcelain'), '');
      rmSync(hook, { force: true });
      git(tree, 'switch', 'task');
      for (const name of [held, go]) rmSync(name);
    });
});
test('a read that overlaps with a switch is repeated or refused', (t) => {
  const { root } = worktree(t);
  const page = join(root, 'apps/web/[id]/page.tsx');
  const as = ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid'];
  git(root, 'switch', '-c', 'other');
  writeFileSync(page, 'incoming text');
  git(root, ...as, 'commit', '-am', 'Other work');
  git(root, 'switch', 'develop');
  const lease = { path: root, branch: 'develop' };
  let reads = 0;
  const text = steadily(lease, () => {
    if (reads++) return readFileSync(page, 'utf8');
    git(root, 'switch', 'other');
    const incoming = readFileSync(page, 'utf8');
    git(root, 'switch', 'develop');
    return incoming;
  });
  assert.deepEqual([text, reads], ['one\ntwo\ntwo\nthree', 2]);
  const leave = () => {
    git(root, 'switch', 'other');
    return readFileSync(page, 'utf8');
  };
  assert.throws(() => steadily(lease, leave), /Branch changed/);
});
test('settings that could hide or skip a check stay with maintainers', async (t) => {
  const { root, file } = worktree(t);
  const { call } = connect(t, file);
  for (const name of ['.gitignore', '.gitattributes', 'a/.x/b.ts', 'package.json', 'biome.json'])
    assert.match(
      (await call('write_file', { path: `apps/web/${name}`, content: 'x' })).text,
      /Only a maintainer/,
      name,
    );
  const base = git(root, 'rev-parse', 'HEAD').trim();
  writeFileSync(join(root, 'apps/web/next.config.mjs'), 'export default {};');
  assert.throws(() => candidate(root, base, ['apps/web']), /Only a maintainer changes .*next/);
});
test('a Git attribute cannot hide a change from the reviewer', (t) => {
  const { root } = worktree(t);
  const base = git(root, 'rev-parse', 'HEAD').trim();
  writeFileSync(join(root, 'apps/web/new.ts'), 'export const visible = 1; \n');
  assert.match(whitespace(root, base), /new\.ts:1: trailing whitespace/);
  writeFileSync(join(root, '.git/info/attributes'), '* -diff\n');
  assert.doesNotMatch(git(root, 'diff', base), /visible/);
  assert.match(candidateDiff(root, base), /\+export const visible = 1;/);
});
test('the container of a running check is removed when the session ends', async (t) => {
  for (const finish of [(child) => child.kill('SIGTERM'), (child) => child.stdin.end()]) {
    const { temp, file } = worktree(t, { image: `sha256:${'a'.repeat(64)}` });
    const docker = `#!/bin/sh\necho "$1 $2 $3" >> ${temp}/calls\n[ "$1" = run ] && exec sleep 60\nexit 0\n`;
    writeFileSync(join(temp, 'docker'), docker, { mode: 0o700 });
    const env = { ...process.env, PATH: `${temp}:${process.env.PATH}` };
    const { child, call } = connect(t, file, env);
    call('run_check', { check: 'verify' });
    const calls = () => {
      try {
        return readFileSync(join(temp, 'calls'), 'utf8');
      } catch {
        return '';
      }
    };
    while (!calls().startsWith('run')) await delay(20);
    const closed = new Promise((done) => child.once('close', done));
    finish(child);
    await closed;
    assert.match(calls(), /^rm -f swarm-/m);
  }
});
test('a replaced index stops the same session even when the branch name stayed the same', async (t) => {
  const { root, file } = worktree(t);
  const { digest } = await import('../agents/discovery.mjs');
  const { gitPaths } = await import('../tools/swarm/candidate.mjs');
  const settings = JSON.parse(readFileSync(file, 'utf8'));
  settings.index = digest(gitPaths(root, 'ls-files', '--stage', '-z'));
  writeFileSync(file, JSON.stringify(settings));
  const { call } = connect(t, file);
  const page = 'apps/web/[id]/page.tsx';
  assert.ok(!(await call('read_file', { path: page })).isError);
  writeFileSync(join(root, page), 'one\nincoming');
  git(root, 'add', '.');
  for (const [name, args] of [
    ['read_file', { path: page }],
    ['edit_file', { path: page, old: 'one', new: 'two' }],
    ['write_file', { path: 'apps/web/new.ts', content: 'hi' }],
  ]) {
    const result = await call(name, args);
    assert.ok(result.isError);
    assert.match(result.text, /index changed/);
  }
  assert.equal(readFileSync(join(root, page), 'utf8'), 'one\nincoming');
  assert.ok(!existsSync(join(root, 'apps/web/new.ts')));
});
