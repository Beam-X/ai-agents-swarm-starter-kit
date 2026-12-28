import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { project, validRepo } from '../agents/config.mjs';
import { plan, queue, state } from '../agents/plan.mjs';

export const example = JSON.parse(
  readFileSync(new URL('../examples/word-count/task.json', import.meta.url)),
);
export const sample = (path) =>
  readFileSync(new URL('../examples/word-count/' + path, import.meta.url), 'utf8');
const json = (data) => JSON.stringify(data, null, 2) + '\n';

// Only called by the local init command. The controller never runs this for an agent.
export function initialize(root, name, number) {
  if (!validRepo(name)) throw Error('Use node swarm.mjs init OWNER/REPO [--example ISSUE_NUMBER]');
  const config = join(root, 'agents/project.json');
  if (project.repository || JSON.parse(readFileSync(config)).repository)
    throw Error('Already configured. Edit agents/project.json in a reviewed change.');
  if (lstatSync(config).isSymbolicLink() || lstatSync(join(root, 'agents')).isSymbolicLink())
    throw Error('Configuration must live inside this copy.');
  if (number !== undefined) {
    if (!/^[1-9]\d*$/.test(number) || !Number.isSafeInteger(Number(number)))
      throw Error('Give the open GitHub issue number after --example.');
    const task = { ...example, issue: Number(number) };
    if (
      queue.length ||
      JSON.parse(readFileSync(join(root, 'agents/queue.json'))).length ||
      Object.keys(state.accepted).length ||
      Object.keys(state.blocked).length
    )
      throw Error('Example setup needs a fresh starter with an empty queue.');
    plan([task]);
    const copies = {
      'src/words.mjs': 'words.mjs',
      'tests/words.test.mjs': 'words.test.mjs',
      'docs/goal.md': 'goal.md',
    };
    const entries = Object.entries(copies).map(([out, src]) => [resolve(root, out), sample(src)]);
    for (const [file] of entries) {
      if (
        lstatSync(file, { throwIfNoEntry: false }) ||
        lstatSync(dirname(file), { throwIfNoEntry: false })?.isSymbolicLink()
      )
        throw Error('Refusing to overwrite an existing example path ' + file);
    }
    const manifest = join(root, 'agents/queue.json');
    if (!lstatSync(manifest).isFile()) throw Error('Use a regular queue file.');
    for (const [file, text] of entries) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text, { flag: 'wx' });
    }
    writeFileSync(manifest, json([task]));
  }
  writeFileSync(config, json({ ...project, repository: name }));
  console.log(
    'Configured ' +
      name +
      '. Review the changes and land the setup on develop before running live.',
  );
}
