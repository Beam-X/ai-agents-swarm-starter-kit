import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sample } from './init.mjs';
import { inspectTest } from './testing.mjs';

export function mutate(source, change) {
  if (
    !change ||
    typeof change.find !== 'string' ||
    !change.find ||
    typeof change.replace !== 'string' ||
    change.find === change.replace ||
    source.split(change.find).length !== 2
  )
    throw Error('A mutation must change exactly one known expression');
  return source.replace(change.find, () => change.replace);
}

// A deterministic exercise, always in a disposable copy.
export async function exercise() {
  const root = mkdtempSync(join(tmpdir(), 'swarm-mutation-'));
  try {
    mkdirSync(join(root, 'src'));
    mkdirSync(join(root, 'tests'));
    const file = 'tests/words.test.mjs';
    const target = join(root, 'src/words.mjs');
    const original = sample('words.mjs');
    writeFileSync(target, original);
    writeFileSync(join(root, file), sample('words.test.mjs'));
    await inspectTest(file, root);
    for (const change of [
      { find: '.filter(Boolean)', replace: '', title: 'Count empty spaces as words' },
      { find: '.length', replace: '.length + 1', title: 'Count one extra word' },
    ]) {
      writeFileSync(target, mutate(original, change));
      const caught = await inspectTest(file, root, true);
      console.log(`Caught “${change.title}” with “${caught}”`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
if (import.meta.main) await exercise();
