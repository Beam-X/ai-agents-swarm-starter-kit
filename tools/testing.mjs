// Adapt this module and the verifier image together for another test runner.
import { spawnSync } from 'node:child_process';
import { existsSync, globSync, realpathSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { run } from 'node:test';
import { isTest } from '../agents/plan.mjs';

export function projectTests(cwd = '.') {
  const files = globSync('**/*.{test,spec}.{js,mjs,cjs,jsx,ts,mts,cts,tsx}', {
    cwd,
    exclude: ['**/node_modules/**', '**/.git/**', '**/coverage/**', '**/dist/**'],
  }).filter((path) =>
    path !== 'examples/word-count/words.test.mjs' && !/^checks\/[^/]+\.test\.mjs$/.test(path),
  ).sort();
  const unsupported = files.filter((path) => !isTest(path));
  if (unsupported.length)
    throw Error('Unsupported tests. Move to tests/**/*.test.{js,mjs,cjs} or adapt the runner:\n' +
      unsupported.join('\n'));
  return files;
}

export function suite(cwd = '.', required = []) {
  const files = projectTests(cwd);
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

// Node reports module loading errors on stderr, before it registers any named test.
// Only a candidate that passed verification can reach the base control. Match its exact paths.
function missingAPI(stderr, cwd, changed) {
  const missing = /^Error \[ERR_MODULE_NOT_FOUND\]: Cannot find module '([^'\n]+)' imported from /m.exec(stderr);
  if (missing && !existsSync(missing[1])) {
    const path = relative(cwd, missing[1]);
    if (changed.includes(path)) return `new module ${path}`;
  }
  const cjs = /^Error: Cannot find module '(\.{1,2}\/[^'\n]+)'\nRequire stack:\n- (.+)$/m.exec(stderr);
  if (cjs) {
    const request = resolve(dirname(cjs[2]), cjs[1]);
    for (const suffix of ['', '.js', '.json', '/index.js']) {
      const path = relative(cwd, request + suffix);
      if (changed.includes(path) && !existsSync(request + suffix)) return `new module ${path}`;
    }
  }
  const origin = /^(file:\/\/[^\n]+):\d+$/m.exec(stderr);
  const link = /^SyntaxError: The requested module '(\.{1,2}\/[^'\n]+)' does not provide an export named '([^'\n]+)'/m.exec(stderr);
  if (origin && link) {
    const path = relative(cwd, fileURLToPath(new URL(link[1], origin[1])));
    if (changed.includes(path) && existsSync(resolve(cwd, path))) return `new export ${path}#${link[2]}`;
  }
}

export async function testCases(file, cwd, changed = []) {
  // Node's diagnostics use canonical paths, including /private/var on macOS.
  cwd = realpathSync(cwd);
  const rows = [];
  let stderr = '';
  let invalid;
  for await (const { type, data } of run({ cwd, files: [file], execArgv: [], timeout: 60000 })) {
    if (type === 'test:stderr' && stderr.length < 16_384) stderr += data.message;
    if (type !== 'test:pass' && type !== 'test:fail') continue;
    const failure = data.details.error;
    // Drain the stream before throwing so the test runner releases its exception handlers.
    const reject = () => {
      invalid ??= Error(`${file} must run without skips or setup errors. Check ${data.name}.`);
    };
    if (data.skip !== undefined || data.todo !== undefined) reject();
    if (data.name === file && data.line === 1 && data.column === 1) {
      if (!failure) continue; // Empty files get a synthetic pass from node:test.
      const missing = failure.failureType === 'testCodeFailure' && !rows.length &&
        changed.length && missingAPI(stderr, cwd, changed);
      if (!missing) reject();
      rows.push({ name: missing, failed: true });
      continue;
    }
    if (failure?.failureType === 'subtestsFailed') continue;
    if (failure) {
      const cause = failure.cause;
      const fromImplementation = changed.some((path) => {
        const absolute = resolve(cwd, path);
        return cause?.stack?.includes(pathToFileURL(absolute).href + ':') ||
          cause?.stack?.includes(absolute + ':');
      });
      if (failure.failureType !== 'testCodeFailure' ||
          (cause?.code !== 'ERR_ASSERTION' && !fromImplementation)) reject();
    }
    if (data.details.type === 'suite') continue;
    rows.push({ name: data.name, failed: type === 'test:fail' });
  }
  if (invalid) throw invalid;
  if (!rows.length) throw Error('Missing test results for ' + file);
  return rows;
}

// An explicit mutation must still fail by assertion. Only the base comparison supplies paths.
export async function inspectTest(file, cwd = '.', expectFailure = false, changed = []) {
  const rows = await testCases(file, cwd, expectFailure ? changed : []);
  const detected = rows.find((row) => row.failed);
  if (expectFailure && !detected)
    throw Error(file + ' passed without the requested behavior. Strengthen its assertions.');
  if (!expectFailure && detected) throw Error(`Expected passing test ${file}: ${detected.name}`);
  return expectFailure ? detected.name : rows.map((row) => row.name);
}

if (import.meta.main) suite();
