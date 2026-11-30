/**
 * One process can hold both builds - an application importing the SDK and a
 * dependency requiring it. Runs against `dist/`: the sources are one module, the
 * published package is two, and only the artifacts show it.
 */
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

interface ErrorClass {
  new (): Error;
  readonly errorName: string;
}

/** Only the classes these assertions construct; the export set is checked separately. */
interface Build {
  NexusError: ErrorClass;
  NexusBillingError: ErrorClass;
  NexusInitError: ErrorClass;
  NexusPublicKeyError: ErrorClass;
  NexusNotFoundError: ErrorClass;
}

const here = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.join(here, '..', 'dist');

const require = createRequire(import.meta.url);
const cjs = require(path.join(distDir, 'index.cjs')) as Build;
// A computed specifier: the declarations are not on the type-check path, and the
// point of the test is what the runtime resolves rather than what the compiler does.
const esm = (await import(path.join(distDir, 'index.js'))) as Build;

describe('the two builds in one process', () => {
  it('really are two separate module instances', () => {
    // Guards the test itself: if a bundler ever collapsed them, every assertion
    // below would pass for the wrong reason.
    expect(cjs.NexusError).not.toBe(esm.NexusError);
    expect(cjs.NexusBillingError).not.toBe(esm.NexusBillingError);
  });

  it('recognises an error across the build boundary, subclass and base alike', () => {
    const fromCjs = new cjs.NexusBillingError();
    const fromEsm = new esm.NexusBillingError();

    expect(fromCjs).toBeInstanceOf(esm.NexusBillingError);
    expect(fromCjs).toBeInstanceOf(esm.NexusError);
    expect(fromEsm).toBeInstanceOf(cjs.NexusBillingError);
    expect(fromEsm).toBeInstanceOf(cjs.NexusError);
  });

  it('still answers false for a sibling class across the boundary', () => {
    expect(new cjs.NexusBillingError()).not.toBeInstanceOf(esm.NexusInitError);
    expect(new esm.NexusPublicKeyError()).not.toBeInstanceOf(cjs.NexusNotFoundError);
  });

  it('still answers false for a plain Error and for a non-error value', () => {
    expect(new Error('x')).not.toBeInstanceOf(esm.NexusError);
    expect({}).not.toBeInstanceOf(cjs.NexusError);
    expect(undefined).not.toBeInstanceOf(cjs.NexusError);
  });

  it('carries the class name as a string literal that survives the build', () => {
    // `Function.name` is rewritten by a bundler; `errorName` is what the check
    // actually compares, so it must reach the artifact intact.
    expect(cjs.NexusBillingError.errorName).toBe('NexusBillingError');
    expect(esm.NexusBillingError.errorName).toBe('NexusBillingError');
  });

  it('exports the same set of names from both builds', () => {
    const names = (build: Build): string[] => Object.keys(build).sort();
    expect(names(cjs)).toEqual(names(esm));
    expect(names(cjs).length).toBeGreaterThan(20);
  });

  it('embeds the package.json version in the X-Nexus-SDK value of both builds', async () => {
    const { readFile } = await import('node:fs/promises');
    const pkg = JSON.parse(await readFile(path.join(here, '..', 'package.json'), 'utf8')) as {
      version: string;
    };
    for (const file of ['index.js', 'index.cjs']) {
      const text = await readFile(path.join(distDir, file), 'utf8');
      expect(text).toContain(JSON.stringify(pkg.version));
      expect(text).not.toContain('__NEXUS_SDK_VERSION__');
    }
  });
});
