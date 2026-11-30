// CommonJS consumption fixture - the half that a `"type": "module"` package can get
// wrong without noticing, and the reason the package publishes dual rather than
// ESM-only.
const assert = require('node:assert/strict');
const {
  NexusClient,
  NexusError,
  NexusConfigError,
  NOOP_LOGGER,
  LOG_FIELD_COMPONENT,
  WIFProviderAWSIAM,
} = require('@westyx-nexus/sdk-nodejs');

assert.equal(typeof NexusClient.create, 'function');
assert.ok(new NexusConfigError('ttl', 0, 'must be positive') instanceof NexusError);
assert.equal(LOG_FIELD_COMPONENT, 'component');
assert.equal(WIFProviderAWSIAM, 'aws_iam');
assert.equal(typeof NOOP_LOGGER.warn, 'function');

assert.rejects(
  () => NexusClient.create({ endpoint: 'https://svc.example.dev', apiKey: 'wxs_x', ttl: 0 }),
  /"ttl" must be at least 1000ms/,
).then(() => console.log('cjs fixture ok'), (err) => { console.error(err); process.exit(1); });
