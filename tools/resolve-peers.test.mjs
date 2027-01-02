import assert from 'node:assert/strict';
import test from 'node:test';
import { freeServices, resolvePeers } from './resolve-peers.mjs';

const model = 'echo', protocol = 'openai-chat-completions';
const zero = { inputUsdPerMillion: 0, outputUsdPerMillion: 0 };
const provider = { services: [model], defaultPricing: zero, serviceApiProtocols: { [model]: [protocol] } };
const offers = (...providers) => freeServices({ providers });

test('require explicit free prices, a protocol, and no additional billing', () => {
  assert.deepEqual(offers(provider, provider), [{ model, protocol }]);
  for (const changes of [
    { defaultPricing: undefined },
    { defaultPricing: { inputUsdPerMillion: 0 } },
    { defaultPricing: { ...zero, cachedInputUsdPerMillion: 1 } },
    { servicePricing: { [model]: { ...zero, outputUsdPerMillion: 1 } } },
    { serviceUnitBillingModels: { [model]: { [protocol]: {} } } },
    { serviceHealth: { [model]: { status: 'failing' } } },
  ]) {
    const conflicting = { ...provider, ...changes };
    assert.deepEqual(offers(conflicting), []);
    assert.deepEqual(offers(conflicting, provider), []);
    assert.deepEqual(offers(provider, conflicting), []);
  }
  assert.deepEqual(offers({ ...provider, serviceApiProtocols: {} }), []);
  assert.deepEqual(offers({ ...provider, services: ['constructor', '__proto__'] }), []);
});

test('supply both SDK configurations and keep bootstrap and service selection local', async () => {
  const peerId = 'a'.repeat(40);
  let stopped = false;
  const sdk = {
    DEFAULT_DHT_CONFIG: { operationTimeoutMs: 17, reannounceIntervalMs: 23, bootstrapNodes: [], port: 6881 },
    DEFAULT_LOOKUP_CONFIG: { maxResults: 12, maxAnnouncementAgeMs: 42, maxClientServerClockSkewMs: 9 },
    DHTNode: class {
      constructor(options) {
        assert.equal(options.operationTimeoutMs, 17);
        assert.equal(options.reannounceIntervalMs, 23);
        assert.equal(options.bindHost, '127.0.0.1');
        assert.equal(options.port, 0);
        assert.deepEqual(options.bootstrapNodes, [{ host: '127.0.0.1', port: 1234 }]);
      }
      async start() {}
      async stop() { stopped = true; }
    },
    HttpMetadataResolver: class {},
    PeerLookup: class {
      constructor(options) {
        assert.equal(options.maxResults, 12);
        assert.equal(options.maxAnnouncementAgeMs, 42);
        assert.equal(options.maxClientServerClockSkewMs, 9);
        assert.equal(options.requireValidSignature, true);
        assert.equal(options.allowStaleMetadata, false);
      }
      async findByPeerId(id) {
        assert.equal(id, peerId);
        return [{ host: '127.0.0.1', port: 4000, metadata: { timestamp: 100, peerId, providers: [provider] } }];
      }
    },
  };
  const rows = await resolvePeers(sdk, [JSON.stringify({ loopback: true, bootstrapNodes: ['127.0.0.1:1234'] }), peerId]);
  assert.equal(stopped, true);
  assert.deepEqual(rows, [{ peerId, address: '127.0.0.1:4000', validUntil: 142, services: [{ model, protocol }] }]);
});
