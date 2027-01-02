// Only public peer ids and bootstrap endpoints cross this boundary.
// The SDK checks schema, freshness and endpoints. The built helper
// delegates signature checks on both canonical encodings to Blood.
// The native process still authenticates the resulting connection.
import { randomBytes } from 'node:crypto';
import { isIPv4 } from 'node:net';

const own = (obj, key) => obj && Object.hasOwn(obj, key) ? obj[key] : undefined;

export function freeServices(metadata) {
  const entries = new Map();
  for (const provider of metadata.providers) {
    for (const model of provider.services) {
      const price = own(provider.servicePricing, model) ?? provider.defaultPricing;
      const health = own(provider.serviceHealth, model);
      // A conflicting paid offer, unknown price, or separate billing model
      // makes this seller unsuitable even if another provider lists it free.
      if (entries.get(model) === null || price?.inputUsdPerMillion !== 0 || price?.outputUsdPerMillion !== 0 ||
          (price?.cachedInputUsdPerMillion ?? 0) !== 0 || own(provider.serviceUnitBillingModels, model) ||
          health?.status === 'failing') {
        entries.set(model, null);
        continue;
      }
      const protocols = entries.get(model) ?? new Set();
      for (const protocol of own(provider.serviceApiProtocols, model) ?? []) protocols.add(protocol);
      entries.set(model, protocols);
    }
  }
  return Array.from(entries).flatMap(([model, protocols]) => Array.from(protocols ?? [], protocol => ({ model, protocol })));
}

export async function resolvePeers({ DHTNode, HttpMetadataResolver, PeerLookup, DEFAULT_DHT_CONFIG, DEFAULT_LOOKUP_CONFIG,
  topicToInfoHash, ANTSEED_WILDCARD_TOPIC, subnetTopic, SUBNET_COUNT }, [network, ...ids]) {
  const { bootstrapNodes: names, loopback, browse = false } = JSON.parse(network);
  if (!names?.length || (!ids.length && browse !== true) || ids.some(id => !/^[a-f0-9]{40}$/.test(id))) throw Error('Expected bootstrap nodes and peer ids');
  const bootstrapNodes = names.map(name => {
    const match = /^([^:/\s]+):([0-9]+)$/.exec(name);
    if (!match || +match[2] < 1 || +match[2] > 65535) throw Error('Invalid bootstrap endpoint');
    return { host: match[1], port: Number(match[2]) };
  });
  if (loopback && bootstrapNodes.some(n => n.host !== '127.0.0.1')) throw Error('Private discovery requires loopback bootstrap nodes');
  // Both SDK constructors take a complete config. With a missing operationTimeoutMs
  // the SDK schedules an immediate timer and can finish before any UDP reply.
  const dht = new DHTNode({ ...DEFAULT_DHT_CONFIG, peerId: randomBytes(20).toString('hex'), port: 0, bootstrapNodes,
    allowPrivateIPs: loopback, ...(loopback && { bindHost: '127.0.0.1' }) });
  try {
    await dht.start();
    const http = new HttpMetadataResolver({ allowPrivateAddresses: loopback });
    const metadataResolver = { resolve: peer => loopback && peer.host !== '127.0.0.1' ? null : http.resolve(peer) };
    const lookup = new PeerLookup({ ...DEFAULT_LOOKUP_CONFIG, dht, metadataResolver, requireValidSignature: true, allowStaleMetadata: false });
    // Keep per-id lookups for pins. Wider discovery is opt-in, and its
    // results cannot replace an explicit seller's endpoint or model rules.
    const pins = new Set(ids);
    const results = new Map();
    function accept(result, id) {
      const { host, port, metadata } = result;
      const peerId = metadata.peerId.toLowerCase();
      if (!isIPv4(host) || (loopback && host !== '127.0.0.1') ||
          (id ? peerId !== id : pins.has(peerId))) return;
      const validUntil = metadata.timestamp + DEFAULT_LOOKUP_CONFIG.maxAnnouncementAgeMs;
      const previous = results.get(peerId);
      if (previous && previous.validUntil > validUntil) return;
      const services = freeServices(metadata);
      if (previous && previous.validUntil === validUntil) {
        // Simultaneous conflicting statements only authorize their
        // intersection. Never resurrect a paid or withdrawn service.
        previous.services = previous.services.filter(a => services.some(b => a.model === b.model && a.protocol === b.protocol));
        return;
      }
      results.set(peerId, { peerId, address: host + ':' + port, validUntil, services });
    }
    await Promise.all(ids.map(async id => {
      for (const row of await lookup.findByPeerId(id)) accept(row, id);
    }));
    if (browse === true) {
      // Warm the routing table on the wildcard. Issue all subnet queries
      // under one SDK listener, then resolve each endpoint exactly once.
      const wildcard = await dht.lookup(topicToInfoHash(ANTSEED_WILDCARD_TOPIC));
      const hashes = Array.from({ length: SUBNET_COUNT }, (_, i) => topicToInfoHash(subnetTopic(i)));
      const shards = await dht.lookupMany(hashes);
      for (const row of await lookup.resolveLookupResults([...wildcard, ...shards])) accept(row, null);
    }
    return [...results.values()];
  } finally {
    await dht.stop();
  }
}
