// Adapt this module and the verifier image together for another test runner.
import { spawnSync } from 'node:child_process';
import { existsSync, globSync, realpathSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from 'node:test';
import { project } from '../agents/config.mjs';
import { isTest } from '../agents/plan.mjs';

export function projectTests(cwd = '.', required = []) {
  const files = globSync('**/*.{test,spec}.{js,mjs,cjs,jsx,ts,mts,cts,tsx}', {
    cwd,
    exclude: ['**/node_modules/**', '**/.git/**', '**/coverage/**', '**/dist/**'],
  }).filter((path) =>
    path !== 'examples/word-count/words.test.mjs' && !/^checks\/[^/]+\.test\.mjs$/.test(path),
  ).sort();
  const runnable = files.filter(isTest);
  const unsupported = files.filter((path) => !isTest(path) && !project.otherTests?.some((rule) =>
    rule.endsWith('/**') ? path.startsWith(rule.slice(0, -2)) : path === rule));
  const excluded = files.length - runnable.length - unsupported.length;
  if (excluded) console.log(`Skipped ${excluded} files covered by otherTests. Run their own suite in CI.`);
  if (unsupported.length)
    throw Error('Unsupported tests. Move to tests/**/*.test.{js,mjs,cjs} or adapt the runner:\n' +
      unsupported.join('\n'));
  for (const path of required)
    if (!runnable.includes(path)) throw Error('Missing required test ' + path);
  return runnable;
}

export function suite(cwd = '.', required = []) {
  const files = projectTests(cwd, required);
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
// Only comparisons can use stubs, and only for the exact implementation paths that changed.
function missingAPI(stderr, cwd, changed) {
  const missing = /^Error \[ERR_MODULE_NOT_FOUND\]: Cannot find module '([^'\n]+)' imported from /m.exec(stderr);
  if (missing && !existsSync(missing[1])) {
    const path = missing[1];
    if (changed.includes(relative(cwd, path))) return { path, request: path, format: 'module' };
  }
  const cjs = /^Error: Cannot find module '(\.{1,2}\/[^'\n]+)'\nRequire stack:\n- (.+)$/m.exec(stderr);
  if (cjs) {
    const request = resolve(dirname(cjs[2]), cjs[1]);
    for (const suffix of ['', '.js', '/index.js']) {
      const path = request + suffix;
      if (changed.includes(relative(cwd, path)) && !existsSync(path))
        return { path, request, format: 'commonjs' };
    }
  }
  const origin = /^(file:\/\/[^\n]+):\d+$/m.exec(stderr);
  const esm = /^SyntaxError: The requested module '(\.{1,2}\/[^'\n]+)' does not provide an export named '([\w$]+)'/m.exec(stderr);
  const common = /^SyntaxError: Named export '([\w$]+)' not found\. The requested module '(\.{1,2}\/[^'\n]+)' is a CommonJS module/m.exec(stderr);
  if (!origin || !(esm || common)) return;
  const path = fileURLToPath(new URL(esm ? esm[1] : common[2], origin[1]));
  const name = esm ? esm[2] : common[1];
  if (changed.includes(relative(cwd, path)) && /^[a-zA-Z_$][\w$]*$/.test(name))
    return { path, name, format: esm ? 'module' : 'commonjs' };
}

async function collect(file, cwd, { changed, stubs, strict, original }) {
  // On Node 24.2 --import forces CommonJS entry files through the ESM loader,
  // where require() resolves absent files before our hook can supply the stub.
  const loader = fileURLToPath(new URL('./control-stubs.mjs', import.meta.url));
  const execArgv = stubs.length ? ['--require', loader] : [];
  const argv = stubs.length ? ['--swarm-stubs=' + JSON.stringify(stubs)] : [];
  const rows = [];
  let stderr = '';
  let invalid;
  let missing;
  for await (const { type, data } of run({ cwd, files: [file], execArgv, argv, timeout: 60000 })) {
    if (type === 'test:stderr' && stderr.length < 16_384) stderr += data.message;
    if (type !== 'test:pass' && type !== 'test:fail') continue;
    const failure = data.details.error;
    // Drain the stream before throwing so the test runner releases its exception handlers.
    const reject = () => {
      const detail = failure?.cause?.stack || stderr;
      invalid ??= Error(`${file} must run without skips or setup errors. Check ${data.name}.\n${detail}`);
    };
    const skipped = data.skip !== undefined || data.todo !== undefined;
    if (skipped && strict) reject();
    if (data.name === file && data.line === 1 && data.column === 1) {
      if (!failure) continue; // Empty files get a synthetic pass from node:test.
      missing = failure.failureType === 'testCodeFailure' && !rows.length &&
        changed.length && missingAPI(stderr, cwd, changed);
      if (!missing) reject();
      continue;
    }
    if (failure?.failureType === 'subtestsFailed') continue;
    // A missing method or result field throws at the call site in the passing candidate test.
    if (failure && (failure.failureType !== 'testCodeFailure' || data.details.type === 'suite' ||
        (!original && !skipped && !changed.length && failure.cause?.code !== 'ERR_ASSERTION'))) reject();
    if (data.details.type === 'suite') continue;
    // Namespace imports and require() can return undefined without a linker error.
    // A type mismatch alone says nothing about the result of calling the function.
    const cause = failure?.cause;
    const typeOnly = changed.length > 0 && cause?.code === 'ERR_ASSERTION' && (
      (cause.actual === 'undefined' && cause.expected === 'function') ||
      (cause.expected === 'undefined' && cause.actual === 'function')
    );
    rows.push({ name: data.name, failed: type === 'test:fail', skipped, typeOnly, message: cause?.message });
  }
  if (invalid) throw invalid;
  return { rows, missing };
}

async function testCases(file, cwd, { changed = [], strict = true, original = false } = {}) {
  // Node's diagnostics use canonical paths, including /private/var on macOS.
  cwd = realpathSync(cwd);
  const stubs = [];
  for (;;) {
    const { rows, missing } = await collect(file, cwd, { changed, stubs, strict, original });
    if (!missing) {
      if (strict && !rows.length) throw Error('Missing test results for ' + file);
      // The retirement list matches original test names exactly. Annotate only control logs.
      if (stubs.length && !original) {
        const api = stubs.map(({ path, name }) => relative(cwd, path) + (name ? '#' + name : ''));
        for (const row of rows) if (row.failed) row.name += ` (${api.join(', ')})`;
      }
      return rows.filter((row) => !row.skipped);
    }
    // Linking reports only the first absent export. Bound retries and require progress.
    if (stubs.length >= 16 || stubs.some((s) => s.path === missing.path && s.name === missing.name))
      throw Error(`${file} could not load the changed API for comparison. Check test setup.`);
    stubs.push(missing);
  }
}

// Each worker starts one isolated test file at a time. Keep cases attributed to the
// entry file even when a shared helper registers them. Drain workers before restoring files.
export async function projectCases(files, options = {}) {
  const { required = [], original = false, changed = [], retiredTests = [] } = options;
  const pending = files.values();
  const results = new Map();
  async function worker() {
    for (const file of pending) {
      const replay = original && retiredTests.some((entry) => entry.path === file);
      const rows = await testCases(file, '.', {
        strict: required.includes(file), original, changed: replay ? changed : [],
      });
      const failed = rows.find((row) => row.failed);
      if (!original && failed)
        throw Error(`${file} failed in ${failed.name}\n${failed.message ?? ''}`);
      results.set(file, rows);
    }
  }
  const workers = Array.from({ length: Math.min(4, files.length) }, worker);
  const failure = (await Promise.allSettled(workers)).find((r) => r.status === 'rejected');
  if (failure) throw failure.reason;
  return results;
}

// An explicit mutation must still fail by assertion. Only the base comparison supplies paths.
export async function inspectTest(file, cwd = '.', expectFailure = false, changed = []) {
  const rows = await testCases(file, cwd, { changed: expectFailure ? changed : [] });
  const detected = rows.find((row) => row.failed && !row.typeOnly);
  if (!detected && rows.some((row) => row.typeOnly))
    throw Error(file + ' only checks a function type. Call it and exercise the requested behavior.');
  if (expectFailure && !detected)
    throw Error(file + ' passed without the requested behavior. Strengthen its assertions.');
  if (!expectFailure && detected) throw Error(`Expected passing test ${file}: ${detected.name}`);
  return expectFailure ? detected.name : rows.map((row) => row.name);
}

if (import.meta.main) suite();
