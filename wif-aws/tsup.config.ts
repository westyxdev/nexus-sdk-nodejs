import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm', 'cjs'],
  // tsup's declaration build injects `baseUrl`, which TypeScript 6 reports as deprecated;
  // the type-check tsconfig carries no such exemption.
  dts: { compilerOptions: { ignoreDeprecations: '6.0' } },
  sourcemap: true,
  clean: true,
  target: 'es2022',
  treeshake: true,
  // The core SDK is a peer dependency and the AWS packages are real dependencies -
  // neither belongs inside this bundle.
  external: ['@westyx-nexus/sdk-nodejs'],
  // Matches the package.json fields: ESM → dist/index.js, CommonJS → dist/index.cjs.
  outExtension({ format }) {
    return { js: format === 'esm' ? '.js' : '.cjs' };
  },
});
