import assert from 'node:assert/strict';
import test from 'node:test';
import { freeServices } from './resolve-peers.mjs';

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
