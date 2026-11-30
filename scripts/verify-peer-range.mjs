#!/usr/bin/env node
/**
 * Asserts every sub-package's peer floor on the core names the released version.
 *
 * Sub-packages build against the core through `file:..`; a consumer resolves it
 * from the registry at whatever the range allows. Both failure modes are silent:
 * a missing member reads as `undefined`, and a changed value (`serverId` gained
 * the port in 0.15.0) is undetectable by any other means.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const core = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

const SUBPACKAGES = ['openfeature', 'wif-aws', 'nestjs'];
let failed = false;

for (const dir of SUBPACKAGES) {
  const pkg = JSON.parse(readFileSync(join(root, dir, 'package.json'), 'utf8'));
  const range = pkg.peerDependencies?.[core.name];

  if (range === undefined) {
    console.error(`${pkg.name} declares no peer dependency on ${core.name}.`);
    failed = true;
    continue;
  }

  const floor = /^>=\s*(\d+\.\d+\.\d+(?:-[\w.]+)?)$/.exec(range.trim())?.[1];
  if (floor === undefined) {
    console.error(
      `${pkg.name} declares "${core.name}": "${range}", which this check cannot read.\n` +
        'Use a ">=X.Y.Z" range so the floor can be compared with the released version.',
    );
    failed = true;
    continue;
  }

  if (floor !== core.version) {
    console.error(
      `${pkg.name} requires ${core.name} >=${floor}, but this repository releases ${core.version}.\n` +
        `A consumer may resolve ${core.name}@${floor}, which does not carry what was added since.\n` +
        `Raise the peer range in ${dir}/package.json to ">=${core.version}".`,
    );
    failed = true;
    continue;
  }

  if (pkg.version !== core.version) {
    console.error(
      `${pkg.name} is at ${pkg.version} while the core is at ${core.version}.\n` +
        'All four packages publish from one tag, so their manifest versions must agree.',
    );
    failed = true;
    continue;
  }

  console.log(`${pkg.name} ${pkg.version} requires ${core.name} >=${floor} - matches`);
}

process.exit(failed ? 1 : 0);
