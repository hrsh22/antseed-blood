import assert from 'node:assert/strict';

const protocols = ['openai-chat-completions', 'anthropic-messages', 'openai-responses'];
const headers = { 'content-type': 'application/json', 'Anthropic-Beta': 'example', 'Anthropic-Version': '2023-06-01' };
const encode = value => new TextEncoder().encode(JSON.stringify(value));
function request(i, text, system = '', count = 1, blocks = false) {
  const turns = Array.from({ length: count }, (_, k) => ({
    role: k % 2 ? 'assistant' : 'user',
    content: blocks ? [{ type: i === 2 ? (k % 2 ? 'output_text' : 'input_text') : 'text', text }] : text,
  }));
  const obj = { model: 'fixture', stream: true, [i === 2 ? 'input' : 'messages']: turns };
  if (system) {
    if (i === 0) turns.unshift({ role: 'system', content: system });
    else obj[i === 2 ? 'instructions' : 'system'] = system;
  }
  return obj;
}

export function conversions(stock, buyer, native, compare) {
  for (const [i, from] of protocols.entries()) for (const [j, to] of protocols.entries()) {
    if (i === j) continue;
    const options = { from, to, chatCacheControl: i === 1 };
    const req = obj => ({ requestId: 'fixture', method: 'POST', headers, path: '/v1/chat/completions', body: encode(obj) });
    const check = (obj, opts = options) => {
      const input = req(obj);
      assert.deepEqual(buyer.transformRequest(input, opts), stock.transformRequest(input, opts), from + ' to ' + to + ' ' + JSON.stringify(obj).slice(0,200));
    };
    for (const text of ['hi', 'a\n"😀\\b', '  ', '', '\u0000', '\ud800']) {
      for (const blocks of [false, true]) check(request(i, text, 'sys', 3, blocks));
    }
    for (const n of [2997, 2998, 2999, 3000]) check(request(i, 'A' + '😀'.repeat(n) + '\n', 'ok'));
    for (const sys of ['   ', '💬', '\n', '\u00a0']) check(request(i, 'hello', sys));
    check({ ...request(i, 'hi'), service: 'fixture', [i === 2 ? 'max_output_tokens' : 'max_tokens']: 128 }, { ...options, streamRequested: false });
    check({ ...request(i, 'hi'), tools: [{ name: 'lookup', input_schema: { type: 'object' } }] });
    check({ ...request(i, 'hi'), temperature: 0.15, stream: false, model: ' a ' });
    if (i === 2) check({ model: 'test', input: 'raw prompt' });
    for (const [label, obj] of [['prompt', request(i, 'test '.repeat(20000))], ['history', request(i, 'turn', 'system', 200)]]) {
      const input = req(obj);
      assert.ok(native.convertRequest(input, options, '/', () => ({})));
      compare('request ' + i + '→' + j + ' ' + label, () => stock.transformRequest(input, options), () => buyer.transformRequest(input, options));
    }
  }
  console.log('ok   request conversion in six directions');
}
