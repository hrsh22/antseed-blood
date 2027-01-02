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

test('browse only by explicit request, prefer pins and the newest signed terms', async () => {
  const pin = '1'.repeat(40), dynamic = '2'.repeat(40), remote = '3'.repeat(40), conflict = '4'.repeat(40);
  const record = (peerId, timestamp, price = zero, host = '127.0.0.1') => ({
    host, port: 4000, metadata: { timestamp, peerId, providers: [{ ...provider, defaultPricing: price }] },
  });
  const paid = { ...zero, outputUsdPerMillion: 1 };
  const sdk = {
    DEFAULT_DHT_CONFIG: {}, DEFAULT_LOOKUP_CONFIG: { maxAnnouncementAgeMs: 10 },
    topicToInfoHash: name => name, ANTSEED_WILDCARD_TOPIC: '*', subnetTopic: i => i, SUBNET_COUNT: 3,
    DHTNode: class {
      async start() {} async stop() {}
      async lookup(topic) { assert.equal(topic, '*'); return [1]; }
      async lookupMany(hashes) { assert.deepEqual(hashes, [0, 1, 2]); return [2, 3]; }
    },
    HttpMetadataResolver: class {},
    PeerLookup: class {
      async findByPeerId(id) { return [record(id, 11), record(dynamic, 999)]; }
      async resolveLookupResults(endpoints) {
        assert.deepEqual(endpoints, [1, 2, 3]);
        return [record(dynamic, 3), record(pin, 12), record(dynamic, 5, paid), record(dynamic, 4),
          record(remote, 10, zero, '192.0.2.1'), record(conflict, 15), record(conflict, 15, paid)];
      }
    },
  };
  const network = { loopback: true, bootstrapNodes: ['127.0.0.1:1234'] };
  await assert.rejects(resolvePeers(sdk, [JSON.stringify(network)]));
  const rows = await resolvePeers(sdk, [JSON.stringify({ ...network, browse: true }), pin]);
  assert.deepEqual(rows.map(r => [r.peerId, r.validUntil, r.services.length]), [[pin, 21, 1], [dynamic, 15, 0], [conflict, 25, 0]]);
});
