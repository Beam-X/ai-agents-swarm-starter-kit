// Adapt this module and the verifier image together for another test runner.
import { spawnSync } from 'node:child_process';
import { globSync } from 'node:fs';
import { run } from 'node:test';
import { isTest } from '../agents/plan.mjs';

export function suite(cwd = '.', required = []) {
  const files = globSync('tests/**/*.test.{js,mjs,cjs}', { cwd }).sort();
  for (const path of required)
    if (!isTest(path) || !files.includes(path)) throw Error('Missing required test ' + path);
  if (!files.length) {
    console.log('No project tests yet. The kit checks and demo run independently.');
    return;
  }
  const result = spawnSync(process.execPath, ['--test', '--test-timeout=60000', ...files], {
    cwd,
    stdio: ['ignore', 'inherit', 'inherit'],
    timeout: 600000,
  });
  if (result.status !== 0) throw Error('Project tests failed');
}

// Only an assertion can establish that removing a feature broke its test.
// Infrastructure failure, empty tests, skips and timeouts never count.
export async function inspectTest(file, cwd = '.', expectFailure = false) {
  const rows = [];
  for await (const { type, data } of run({ cwd, files: [file], execArgv: [], timeout: 60000 })) {
    if (type !== 'test:pass' && type !== 'test:fail') continue;
    const failure = data.details.error;
    if (
      data.skip ||
      data.todo ||
      (type === 'test:fail' &&
        failure?.cause?.code !== 'ERR_ASSERTION' &&
        failure?.failureType !== 'subtestsFailed')
    ) {
      throw Error(`${file} must run without skips, crashes or setup errors. Check ${data.name}.`);
    }
    rows.push({
      name: data.name,
      failed: type === 'test:fail',
      assertion: failure?.cause?.code === 'ERR_ASSERTION',
    });
  }
  if (!rows.length) throw Error('Missing test results for ' + file);
  const detected = rows.find((row) => row.failed && row.assertion);
  if (expectFailure && !detected)
    throw Error(file + ' passed without the requested behavior. Strengthen its assertions.');
  if (!expectFailure && rows.some((row) => row.failed))
    throw Error('Expected passing tests in ' + file);
  return detected?.name;
}

if (import.meta.main) suite();
