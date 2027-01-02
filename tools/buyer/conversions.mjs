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

export function answers(stock, buyer, compare) {
  for (const [i, from] of protocols.entries()) for (const [j, to] of protocols.entries()) {
    if (i === j) continue;
    const opts = { from, to, fallbackModel: 'fixture' };
    function response(text) {
      const usage = { input_tokens: 12, output_tokens: 19, cache_read_input_tokens: 2, prompt_tokens: 12, completion_tokens: 19 };
      const body = [
        { choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }] },
        { content: [{ type: 'text', text }], stop_reason: 'end_turn' },
        { status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }] },
      ][i];
      return { requestId: 'fixture', headers, statusCode: 200, body: encode({ id: 'id😀"', model: 'a/b', ...body, usage }) };
    }
    const run = (api, r) => api.transformResponseWithOutcome(r, opts);
    for (const text of ['', ' ', 'a\n\r"😀\\\t\u0000', '\ud800', '你好', 'x'.repeat(200)]) {
      const r = response(text);
      assert.deepEqual(run(buyer, r), run(stock, r));
    }
    for (const statusCode of [200, 400, 429]) {
      const r = { ...response(''), statusCode, body: encode({ error: { type: 'rate_limit_error', message: 'limited' } }) };
      assert.deepEqual(run(buyer, r), run(stock, r));
    }
    const short = response("short answer");
    compare("reply " + i + "→" + j, () => run(stock, short), () => run(buyer, short), 100);
    const large = response('answer'.repeat(16667));
    compare('answer ' + i + '→' + j, () => run(stock, large), () => run(buyer, large));
  }
  console.log('ok   complete replies, usage, empty answers and provider errors');
}

export function history(stock, buyer, native, compare) {
  const tag = 'antseed.reasoning.v1:fixture#answer';
  const generated = { type: 'thinking', signature: tag, thinking: 'old' };
  const retained = { ...generated, signature: 'provider' };
  const tool = { type: 'tool_use', name: 'tool', id: 'id', input: { arg: '😀' } };
  for (const messages of [true, false]) {
    const name = messages ? 'withoutAdapterThinkingBlocks' : 'withoutAdapterReasoningItems';
    for (const count of [0, 1, 200]) {
      const text = { type: 'text', text: 'text '.repeat(100) };
      const item = { type: 'reasoning', encrypted_content: tag };
      const obj = messages
        ? { model: 'a', messages: [{ role: 'assistant', content: [generated] }, ...Array.from({ length: count }, () => ({
          role: 'assistant', content: [generated, retained, tool, text],
        })), { role: 'user', content: 'go' }] }
        : { input: [item, ...Array.from({ length: count }, () => [text, item, { ...item, encrypted_content: 'provider' }, tool]).flat()] };
      const req = { body: encode(obj), headers: { 'Content-Length': '0', other: 'keep' } };
      assert.deepEqual(native.stripHistory(req, messages), stock[name](req));
      compare(name + ' ' + count, () => stock[name](req), () => buyer[name](req), count < 10 ? 30 : 1);
    }
    const ordinary = { body: encode({ messages: [{ content: 'text '.repeat(20000) }] }), headers };
    compare(name + ' ordinary', () => stock[name](ordinary), () => buyer[name](ordinary));
    assert.equal(buyer[name](ordinary), ordinary);
  }
  function valid(text) {
    try { JSON.parse(text); return true; } catch { return false; }
  }
  for (const text of ['', '{', '  ', 'false', '{"a":1}', 'null', '[1,]', 'truex', '1e', '{"x":"\\ud800"}', '['.repeat(500) + ']'.repeat(500)]) {
    assert.equal(native.wholeArguments(text), valid(text));
  }
  const partial = '{"text":"' + 'a'.repeat(10000);
  compare('partial tool arguments', () => valid(partial), () => native.wholeArguments(partial), 20);
  console.log('ok   partial tool arguments, reasoning items and provider thinking signatures');
}
