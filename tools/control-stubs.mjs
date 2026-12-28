// Preloaded only for comparisons. Leave the checkout and existing exports intact.
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';

// Consume the runner's private argument before the test reads process.argv.
const prefix = '--swarm-stubs=';
const entries = process.argv.at(-1)?.startsWith(prefix)
  ? JSON.parse(process.argv.pop().slice(prefix.length)) : [];
const files = new Map();
for (const { path, format, name } of entries) {
  const url = pathToFileURL(path).href;
  const file = files.get(url) ?? { format, names: [], added: false };
  if (name) file.names.push(name);
  else file.added = true;
  files.set(url, file);
}

const stub = 'function () { throw new Error("Missing implementation in this revision") }';
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith('file:') && /^\.{1,2}\//.test(specifier)) {
      const request = new URL(specifier, context.parentURL).href;
      for (const entry of entries) {
        if (entry.request && pathToFileURL(entry.request).href === request)
          return { url: pathToFileURL(entry.path).href, format: entry.format, shortCircuit: true };
      }
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    // Node 24.2 can assign a file URL to a CommonJS builtin such as node:test.
    // Its hook validator then rejects the default null source. Builtins ignore source.
    if (context.format === 'builtin' && !url.startsWith('node:'))
      return { format: 'builtin', source: '', shortCircuit: true };
    const file = files.get(url);
    if (!file) return next(url, context);
    const { format, names, added } = file;
    let source = added ? '' : readFileSync(new URL(url), 'utf8');
    if (format === 'commonjs') {
      if (added) source = `module.exports = new Proxy(${stub}, { get: () => ${stub} });`;
      for (const name of names) source += `\n;module.exports.${name} = ${stub};`;
    } else {
      for (const [index, name] of names.entries()) {
        const id = '__swarmStub' + index;
        source += `\n;const ${id} = ${stub}; export { ${id} as ${name} };`;
      }
    }
    return { format, source, shortCircuit: true };
  },
});
