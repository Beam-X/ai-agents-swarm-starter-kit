import assert from 'node:assert/strict';
import { mkdirSync, openSync, closeSync, ftruncateSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { git } from '../tools/swarm/evidence.mjs';
import { ready } from './fixture.mjs';

function docker(t, root) {
  const bin = join(root, '..', 'fake-docker');
  mkdirSync(bin);
  const old = process.env.PATH;
  process.env.PATH = bin + ':' + old;
  t.after(() => { process.env.PATH = old; });
  writeFileSync(join(bin, 'docker'), `#!/usr/bin/env node
const fs = require('node:fs');
const out = name => __dirname + '/' + name;
const cmd = process.argv[2];
if (cmd === 'build') {
  const buf = Buffer.alloc(65536);
  let length = 0, bytes;
  while ((bytes = fs.readSync(0, buf, 0, buf.length, null))) length += bytes;
  fs.writeFileSync(out('size'), String(length));
} else if (cmd === 'image') console.log('sha256:' + 'a'.repeat(64));
else if (cmd === 'run') {
  const input = JSON.parse(fs.readFileSync(0, 'utf8'));
  fs.appendFileSync(out('calls'), JSON.stringify(input) + '\\n');
  if (input.mode === 'control') { console.error('Control survived'); process.exitCode = 1; }
} else process.exit(2);
`, { mode: 0o700 });
  return (name) => readFileSync(join(bin, name), 'utf8').trim();
}

test('a checkout above 40 MB reaches Docker in full and a surviving control refuses delivery', async (t) => {
  const root = ready(t);
  const output = docker(t, root);
  const file = openSync(join(root, 'large.bin'), 'w');
  ftruncateSync(file, 45_000_000);
  closeSync(file);
  git(root, 'add', 'large.bin');
  git(root, 'commit', '-m', 'Include a large tracked file');
  const base = git(root, 'rev-parse', 'HEAD').trim();
  const { prepare, verify } = await import(pathToFileURL(join(root, 'tools/swarm/sandbox.mjs')));
  prepare(root, base);
  assert.ok(Number(output('size')) > 45_000_000);
  const tests = { 'tests/words.test.mjs': 'test', 'tests/cases.js': 'helper' };
  const files = { 'src/words.mjs': 'code', ...tests };
  const result = await verify(root, { base, id: 'WORDS-01', files }, undefined, () => {});
  assert.equal(result.ok, false);
  assert.match(result.message, /Control survived/);
  const calls = output('calls').split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(calls.map((entry) => entry.mode), ['verify', 'control']);
  assert.deepEqual(calls[0].files, files);
  assert.deepEqual(calls[1].files, tests);
  assert.deepEqual(calls[1].changed, ['src/words.mjs']);
});
