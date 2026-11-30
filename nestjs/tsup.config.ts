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
  // Nest and the core SDK are peer dependencies - none of them belongs in the bundle.
  external: ['@nestjs/common', '@nestjs/core', '@westyx-nexus/sdk-nodejs', 'reflect-metadata'],
  // Nest's container reads constructor parameter types from decorator metadata, which
  // esbuild does not emit. `@Inject` tokens are used at every injection site instead,
  // so the module needs no reflected type information.
  outExtension({ format }) {
    return { js: format === 'esm' ? '.js' : '.cjs' };
  },
});
