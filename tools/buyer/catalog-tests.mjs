import assert from 'node:assert/strict';

export function models(stock, buyer, compare) {
  const now = 1700000000000;
  const prefs = { minTrustScore: 60, allowedPeerIds: [], blockedPeerIds: [], maxInputUsdPerMillion: 25, preferFreePeers: false };
  for (const [modelCount, sellers] of [[1, 1], [3, 8], [24, 16], [1, 256]]) {
    const peers = Array.from({ length: sellers }, (_, i) => ({
      peerId: i.toString(16).padStart(40, '0'), capabilities: [], reputationScore: (i * 13) % 100,
    }));
    const offers = peers.flatMap(({ peerId }, i) => Array.from({ length: modelCount }, (_, k) => {
      const speech = k % 3 === 2;
      const capabilities = {
        contextWindow: 32000 + i, maxOutputTokens: 8192 - i,
        inputs: i % 2 ? ['text', 'image'] : ['text'], outputs: ['text'], reasoning: i % 3 !== 0,
        toolUse: i % 2 === 0, structuredOutput: true, supportedParameters: ['tools', 'temperature'],
        speech: { voices: i % 2 ? ['a', 'b'] : ['b', 'c'] },
      };
      if (i % 7 === 2) delete capabilities.toolUse;
      if (i % 4 === 3) delete capabilities.inputs;
      return {
        peerId, serviceId: 'sample-' + k, provider: 'fixture', type: speech ? 'speech' : 'text',
        inputUsdPerMillion: (i % 9) / 10, outputUsdPerMillion: (i % 13) / 5,
        protocol: 'openai-chat-completions', protocols: ['openai-chat-completions', 'anthropic-messages'],
        capabilities: k === 1 && i === 0 ? undefined : capabilities,
      };
    }));
    for (const routingPreferences of [undefined, prefs]) {
      const opts = { offers, routingPreferences };
      const js = () => stock.buildNetworkModels(peers, now, opts);
      const blood = () => buyer.buildNetworkModels(peers, now, opts);
      assert.equal(js().length, modelCount);
      compare('models ' + modelCount + '×' + sellers + (routingPreferences ? ' ranked' : ''), js, blood);
      const duplicate = { ...offers[0], inputUsdPerMillion: 23, provider: 'other' };
      const filtered = { ...opts, offers: [duplicate, ...offers], offerFilter: o => o.type !== 'speech' };
      assert.deepEqual(buyer.buildNetworkModels(peers, now, filtered), stock.buildNetworkModels(peers, now, filtered));
    }
  }
  console.log('ok   catalog filtering, duplicate offers, capability coverage, prices and ranking');
}
