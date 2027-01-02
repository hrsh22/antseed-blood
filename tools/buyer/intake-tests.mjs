import assert from 'node:assert/strict';

export function intake(stock, buyer, native, compare) {
  const headers = { 'content-type': 'application/json' };
  const stream = (api, body) => api.requestWantsStreaming(headers, body);
  const shape = obj => {
    const cap = [obj.max_tokens, obj.max_completion_tokens, obj.max_output_tokens].find(n =>
      typeof n === 'number' && Number.isFinite(n) && n > 0);
    return { max_tokens: Math.min(2000, cap ?? 400), stream: obj.stream === true };
  };
  for (const value of ['{}', '{"stream":true,"stream":false}', '{"str\\u0065am":true}', '{"stream":"true"}',
    '{"max_tokens":0,"max_output_tokens":29,"max_completion_tokens":39}', '{"max_tokens":0.5}',
    '{"messages":[{"stream":true}],"max_tokens":10000}', '{"max_tokens":-2}', '{"max_tokens":2} {}', '{']) {
    const raw = Buffer.from(value);
    const hints = native.routingHints(raw);
    if (hints) assert.deepEqual(hints, shape(JSON.parse(value)));
    assert.equal(stream(buyer, raw), stream(stock, raw));
    assert.equal(buyer.requestWantsStreaming(headers, raw, { stream: true }), true);
  }
  const pattern = Buffer.from('data'.repeat(25000));
  const collect = parts => new Uint8Array(Buffer.concat(parts));
  for (const parts of [[], [pattern], [pattern.subarray(0, 65536), pattern.subarray(65536)],
    Array.from({ length: 100 }, (_, i) => pattern.subarray(i * 1000, i * 1000 + 1000))]) {
    const copy = native.collectBody(parts);
    assert.deepEqual(copy, collect(parts));
    if (!parts.length) continue;
    assert.notEqual(copy.buffer, pattern.buffer);
    compare('collect 100k ' + parts.length, () => collect(parts), () => native.collectBody(parts), 8);
  }
  for (const n of [32, 100000, 1000000]) {
    const body = Buffer.from(JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'a'.repeat(n) }], stream: true }));
    assert.deepEqual(native.routingHints(body), { max_tokens: 400, stream: true });
    compare('stream flag ' + n, () => stream(stock, body), () => stream(buyer, body), n === 32 ? 100 : 1);
  }
  console.log('ok   upload isolation, routing estimates and streaming flags');
}
