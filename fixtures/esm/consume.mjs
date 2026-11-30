// ESM consumption fixture. Runs against dist/, not src/: a broken `exports` map is
// invisible to a test that imports the TypeScript sources, and the exports map is
// exactly what this round changed.
import assert from 'node:assert/strict';
import {
  NexusClient,
  NexusError,
  NexusConfigError,
  NexusClientClosedError,
  NexusResponseTooLargeError,
  NexusTimeoutError,
  NOOP_LOGGER,
  NOOP_STREAM_OBSERVER,
  LOG_FIELD_COMPONENT,
  FALLBACK_REASON_MAX_ERRORS,
  WIFProviderAWSIAM,
} from '@westyx-nexus/sdk-nodejs';

assert.equal(typeof NexusClient.create, 'function');
assert.ok(new NexusConfigError('ttl', 0, 'must be positive') instanceof NexusError);
assert.equal(LOG_FIELD_COMPONENT, 'component');
assert.equal(FALLBACK_REASON_MAX_ERRORS, 'max-errors');
assert.equal(WIFProviderAWSIAM, 'aws_iam');
assert.deepEqual(NOOP_STREAM_OBSERVER, {});
assert.equal(typeof NOOP_LOGGER.debug, 'function');
for (const E of [NexusClientClosedError, NexusResponseTooLargeError, NexusTimeoutError]) {
  assert.equal(typeof E, 'function');
}

// The construction-time validation has to be present in the built artifact too.
await assert.rejects(
  () => NexusClient.create({ endpoint: 'https://svc.example.dev', apiKey: 'wxs_x', ttl: 0 }),
  /"ttl" must be at least 1000ms/,
);
await assert.rejects(
  () => NexusClient.create({ endpoint: 'http://svc.example.dev', apiKey: 'wxs_x' }),
  /must use https/,
);

console.log('esm fixture ok');
