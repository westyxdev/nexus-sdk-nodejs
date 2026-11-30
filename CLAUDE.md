# Nexus Node.js SDK

This is one of the Westyx Nexus SDKs - eight backend SDKs (Go, .NET, Node.js, Python, Spring Boot, Kotlin, PHP, Rust) and three browser SDKs (Angular, React, Vue) sharing one wire contract against the Nexus API. Two invariants apply everywhere: `is_public` was removed from the sync contract (2026-05-25) - a public (`wxp_`) key receives all configs and flags with no per-item visibility filter, and a secret operation is refused by key type/service kind instead; and every release is **tag-driven** - a pushed `vX.Y.Z` git tag on a commit reachable from `origin/main` triggers the publish pipeline, a `main` commit alone releases nothing. This file covers only this repository's own identity, build, test and release commands.

## Identity - four packages, one repository

| Directory | Package | Notes |
|---|---|---|
| `.` | `@westyx-nexus/sdk-nodejs` | **Zero runtime dependencies.** CI asserts it. |
| `openfeature/` | `@westyx-nexus/openfeature-provider-nodejs` | `@openfeature/server-sdk` is a peer (one instance in the consumer's tree); `@openfeature/core` is a direct dependency because `server-sdk` declares it as its own peer |
| `wif-aws/` | `@westyx-nexus/wif-aws-nodejs` | the `aws_iam` provider; owns the AWS SDK dependencies |
| `nestjs/` | `@westyx-nexus/sdk-nestjs` | `@nestjs/common` and `@nestjs/core` (`>=11`) are required peers; CI tests 11 and 12 |

- Minimum: Node `>=22` (`engines`). 22 is Maintenance LTS to 2027-04-30; CI runs 22, 24 and 26.
- Every package is **dual ESM + CommonJS** with per-condition type declarations (`.d.ts` for `import`, `.d.cts` for `require`). Getting this wrong is silent, so `attw` and `publint` are blocking CI jobs.

## Build / test

- Install: `npm ci` (never bun - `bun.lock` is gitignored on purpose; two lockfiles cannot both be authoritative)
- Build: `npm run build` (tsup → `dist/index.js` + `dist/index.cjs` + declarations)
- Test: `npm test` · Type-check: `npm run typecheck` · Lint: `npm run lint`
- Package shape: `npm run check:exports` (attw + publint)
- **A sub-package needs the core built first** - each resolves `@westyx-nexus/sdk-nodejs` through a `file:..` dependency, including its types. From a sub-package directory: `(cd .. && npm run build) && npm ci --legacy-peer-deps && npm run lint && npm test`.
- Coverage thresholds in every `vitest.config.ts` are a ratchet: raise them when coverage grows, never lower them.
- The published declarations rely on `@types/node` (`AbortSignal`, `Symbol.asyncDispose`); the `verify:types-floor` fixture type-checks with the oldest supported `@types/node`.

## Repo-specific rules

- **The core must never gain a runtime dependency.** The AWS credential chain lives in `wif-aws/` precisely so a consumer who does not use `aws_iam` neither installs nor loads it: one package and 544 KB against 34 packages and 14 MB. `verify:no-runtime-deps` in CI fails if `dependencies` reappears.
- **Nothing outside `src/observer.ts` may touch a `StreamObserver` hook.** Observer calls happen inside an `EventEmitter` data handler, where a throw is an uncaught exception and ends the process - so every call goes through `ObserverDispatcher`, and an AST walk in `observer.test.ts` fails the build if any other file references `onConnected` / `onEvent` / … directly. Do not add a method elsewhere whose name collides with a hook: the guard is receiver-blind on purpose.
- **Response bodies are accumulated as `Buffer`s and decoded once** (`Buffer.concat(...).toString('utf8')`). Appending each chunk to a string decodes every chunk independently, which corrupts any multi-byte character split across a TCP chunk boundary - silently, since the surrounding JSON still parses.
- **Config values are decoded with `parseJsonLossless`**, not `JSON.parse`. Never introduce a bare `JSON.parse` on a `/v1/sync` or evaluation body.
- **Every option is validated in `resolveConfig`**, at construction, and rejected with `NexusConfigError`. Do not coerce a bad value to a default.
- Tests are type-checked and linted like source; `src/test-helpers.ts` is test support and never reaches `dist/` (tsup bundles from `src/index.ts`).

## Release

Tag-driven. Push a semver tag `vX.Y.Z` on a commit reachable from `origin/main`; the publish job publishes **all four packages** to npmjs.com, gated on the `origin/main` ancestry guard. The version comes from the tag (`GITHUB_REF_NAME`); committing to `main` releases nothing. Wait for the `main` pipeline to be green *before* tagging, then verify each package on npmjs.com - a pushed tag is not a completed publish.

## Docs to update on release

- This repo's own README + CHANGELOG
- This SDK's page in the `public-documentation` repository's `sdks/nodejs` directory, sibling to this repo
