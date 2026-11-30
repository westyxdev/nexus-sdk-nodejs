import { readFileSync } from 'node:fs';
import { defineConfig } from 'tsup';

const { version } = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string };

export default defineConfig({
  entry: ['src/index.ts'],
  // Dual output rather than ESM-only. ESM-only is the 2026 default for a new
  // library, and `require(esm)` is unflagged from Node 22.12 - but the declared
  // floor is `>=22`, which includes 22.0-22.11 where it is not, and the sibling
  // packages in this suite already publish dual.
  format: ['esm', 'cjs'],
  // tsup's declaration build injects `baseUrl`, which TypeScript 6 reports as deprecated;
  // the type-check tsconfig carries no such exemption.
  dts: { compilerOptions: { ignoreDeprecations: '6.0' } },
  sourcemap: true,
  clean: true,
  target: 'es2022',
  treeshake: true,
  define: { __NEXUS_SDK_VERSION__: JSON.stringify(version) },
  // Matches the package.json fields: ESM → dist/index.js, CommonJS → dist/index.cjs,
  // with a matching .d.ts / .d.cts pair. With `"type": "module"` set, `.js` is ESM and
  // `.cjs` is CommonJS, so each condition in the exports map resolves to a file Node
  // parses the right way - and each gets the declaration file of the right module
  // kind, which is what `attw` and `publint` check. A single shared `.d.ts` reads as
  // ESM under the `require` condition, so the types only work via dynamic import.
  outExtension({ format }) {
    return { js: format === 'esm' ? '.js' : '.cjs' };
  },
});
