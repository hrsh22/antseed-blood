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
    for (const effort of ['none', 'minimal', 'high']) {
      for (const optIn of [false, true]) {
        const controls = [
          { reasoning_effort: effort, stop: 'end\n' },
          { thinking: { type: optIn ? 'adaptive' : 'disabled' }, output_config: { effort }, stop_sequences: ['end', '完'] },
          { reasoning: { effort }, include: optIn ? ['reasoning.encrypted_content'] : [], stop: ['end'] },
        ][i];
        const doc = { ...request(i, 'hi'), ...controls, temperature: 0.35, top_p: 0.9 };
        check(doc);
        const actual = native.convertRequest(req(doc), options, '/', () => ({}));
        assert.ok(actual, from + ' generation options to ' + to);
        assert.equal(actual.includeReasoning, i === 0 ? effort !== 'none' : optIn);
      }
    }
    if (i === 1) check({ ...request(i, 'hi'), thinking: { type: 'enabled', budget_tokens: 128 } });
    const sampling = req({ ...request(i, 'text '.repeat(20000)), temperature: 0.35, top_p: 0.9 });
    compare('sampling ' + i + '→' + j, () => stock.transformRequest(sampling, options), () => buyer.transformRequest(sampling, options));
    for (const [label, obj] of [['prompt', request(i, 'test '.repeat(20000))], ['history', request(i, 'turn', 'system', 200)]]) {
      const input = req(obj);
      assert.ok(native.convertRequest(input, options, '/', () => ({})));
      compare('request ' + i + '→' + j + ' ' + label, () => stock.transformRequest(input, options), () => buyer.transformRequest(input, options));
    }
  }
  richRequests(stock, buyer, native, compare);
  richDirections(stock, buyer, native, compare);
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
    for (const text of ['Hello ✓\\\nworld', '回答', '   ', 'X'.repeat(64000)]) {
      const r = response(text);
      const decoded = JSON.parse(new TextDecoder().decode(r.body));
      const extra = [
        { ...decoded, error: { message: 'failed' } },
        { ...decoded, usage: { input_tokens: 19, output_tokens: 6, cache_creation_input_tokens: 2,
          output_tokens_details: { reasoning_tokens: 4 }, completion_tokens_details: { reasoning_tokens: 4 } } },
        { ...decoded, usage: undefined },
        { ...decoded, id: '', usage: null },
        { ...decoded, ...[
          { choices: [{ message: { content: text, refusal: 'refused' }, finish_reason: 'length' }] },
          { content: [...decoded.content ?? [], { type: 'text', text: 'more' }] },
          { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } },
        ][i] },
      ];
      for (const body of extra) {
        const rr = { ...r, body: encode(body) };
        assert.deepEqual(run(buyer, rr), run(stock, rr));
        const streaming = { ...opts, streamRequested: true };
        assert.deepEqual(buyer.transformResponseWithOutcome(rr, streaming), stock.transformResponseWithOutcome(rr, streaming));
      }
      const raw = new TextDecoder().decode(r.body);
      for (const value of [raw.replace('"id":', '"id":"old","id":'), raw.slice(0, -1), raw + '{}', raw.replace('Hello', 'H\\u0065llo')]) {
        const changed = { ...r, body: new TextEncoder().encode(value) };
        assert.deepEqual(run(buyer, changed), run(stock, changed));
      }
      assert.deepEqual(buyer.transformResponseWithOutcome(r, { ...opts, streamRequested: true }),
        stock.transformResponseWithOutcome(r, { ...opts, streamRequested: true }));
    }
    const short = response("short answer");
    compare("reply " + i + "→" + j, () => run(stock, short), () => run(buyer, short), 100);
    if (i === 1 && j === 0) {
      const unicode = response('漢字'.repeat(16667));
      compare('answer Unicode 100 KB', () => run(stock, unicode), () => run(buyer, unicode));
    }
    const large = response('answer'.repeat(16667));
    compare('answer ' + i + '→' + j, () => run(stock, large), () => run(buyer, large));
    const streamed = { ...opts, streamRequested: true };
    compare('answer to SSE ' + i + '→' + j, () => stock.transformResponseWithOutcome(large, streamed),
      () => buyer.transformResponseWithOutcome(large, streamed));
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
      for (const body of [{ ...obj, temperature: 0.75 }, { messages: [{ content: tag }], input: [tag] }]) {
        const pretty = { ...req, body: new TextEncoder().encode(JSON.stringify(body, null, 2)) };
        const stripped = native.stripHistory(pretty, messages);
        assert.deepEqual(stripped, stock[name](pretty));
        if (body.input?.[0] === tag) assert.equal(stripped, pretty);
      }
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

function richRequests(stock, buyer, native, compare) {
  const schema = {
    type: 'object', properties: { city: { type: 'string' }, units: { enum: ['C', 'F'] } },
    required: ['city', 'units'], additionalProperties: false,
  };
  const tool = { type: 'function', function: { name: 'weather', strict: true, description: 'Forecast ☀', parameters: schema } };
  const response_format = { type: 'json_schema', json_schema: { name: 'forecast', strict: true, schema } };
  const image = (url, detail) => ({ type: 'image_url', image_url: { url, detail } });
  const photo = { role: 'user', content: [
    { type: 'text', text: 'What city?' }, image('data:image/png;base64,YWJj', 'high'),
    image('https://example.invalid/a?foo=1', 'original'),
  ] };
  const call = id => ({ id, type: 'function', function: { name: 'weather', arguments: JSON.stringify({ city: '🌍"\\\n' }) } });
  const round = [
    { role: 'assistant', content: null, tool_calls: [call('abc'), call('fc_2')] },
    { role: 'tool', tool_call_id: 'abc', content: '{"degrees":18}' },
    { role: 'tool', tool_call_id: 'fc_2', content: 'ok' },
  ];
  const mixed = { ...request(0, 'hi', 'rules'), max_tokens: 22, max_completion_tokens: 31, tools: [tool],
    response_format, parallel_tool_calls: false, tool_choice: 'required' };
  mixed.messages.push(photo, ...round);
  const opts = { from: protocols[0], to: protocols[2], structuredOutput: true };
  const run = (obj, label) => {
    const input = { method: 'POST', path: '/v1/chat/completions', headers, body: encode(obj) };
    assert.ok(native.convertRequest(input, opts, '/', () => ({})), label);
    compare(label, () => stock.transformRequest(input, opts), () => buyer.transformRequest(input, opts));
  };
  for (const structuredOutput of [true, false, undefined]) for (const streamRequested of [true, false, undefined]) {
    const options = { ...opts, structuredOutput, streamRequested };
    const input = { method: 'POST', headers, path: '/v1/chat/completions', body: encode(mixed) };
    assert.ok(native.convertRequest(input, options, '/', () => ({})));
    assert.deepEqual(buyer.transformRequest(input, options), stock.transformRequest(input, options));
  }
  for (const extra of [
    { messages: [{ role: 'user', content: [image('data:image/png;base64,', 'auto')] }] },
    { tools: [{ type: 'function', function: { name: 'clock' } }] },
    { reasoning_effort: 'high' }, { response_format: { type: 'json_object' } },
    { tool_choice: { type: 'function', function: { name: 'weather' } } },
    { messages: [{ role: 'assistant', tool_calls: [call('')] }] },
    { messages: [{ role: 'assistant', content: [photo.content[0]], tool_calls: [call('a')] }] },
    { messages: [{ role: 'system', content: 'question' }] },
  ]) {
    const input = { method: 'POST', headers, path: '/v1/chat/completions', body: encode({ ...mixed, ...extra }) };
    assert.equal(native.convertRequest(input, opts, '/', () => ({})), null);
    assert.deepEqual(buyer.transformRequest(input, opts), stock.transformRequest(input, opts));
  }
  for (const content of ['', 'extra', undefined, null]) {
    const messages = [{ role: 'developer', content: 'system' }, photo, { content, role: 'assistant', tool_calls: [call('fc_abc')] }];
    const input = { method: 'POST', headers, path: '/', body: encode({ ...mixed, messages }) };
    assert.ok(native.convertRequest(input, opts, '/', () => ({})));
    assert.deepEqual(buyer.transformRequest(input, opts), stock.transformRequest(input, opts));
  }
  const raw = JSON.stringify(mixed);
  for (const malformed of [
    raw + '!', raw.slice(0, -1), raw.replace('"city":', '"city":false,"city":'),
    raw.replace('"abc"', '"a\\u0062c"'), raw.replace('"id":', '"id":"old","id":'),
    raw.replace('"model":', '"model":"old","model":'), JSON.stringify(mixed, null, 2),
  ]) {
    const input = { method: 'POST', headers, path: '/', body: new TextEncoder().encode(malformed) };
    assert.equal(native.convertRequest(input, opts, '/', () => ({})), null);
    assert.deepEqual(buyer.transformRequest(input, opts), stock.transformRequest(input, opts));
  }
  run(mixed, 'tool + image + schema');
  run({ model: 'a', messages: [{ role: 'user', content: [image('data:image/jpeg;base64,' + 'a'.repeat(100000), 'low')] }] }, 'image 100 KB');
  run({ model: 'a', messages: [photo, ...Array.from({ length: 65 }, () => round).flat()] }, 'parallel calls + outputs');
  run({ ...request(0, 'answer'), tools: Array(60).fill(tool), response_format }, '60 tools + strict schema');
  console.log('ok   Chat → Responses tool history, images and structured output policy');
}

function richDirections(stock, buyer, native, compare) {
  function history(i, data, strict = true) {
    const url = 'data:image/png;base64,' + data;
    const user = content => ({ role: 'user', content });
    const text = { type: 'text', text: 'Describe 🌍' };
    const name = 'describe', id = 'call_1', output = 'Result 🌈';
    const args = { city: 'Montréal\n"☀"', num: 3 };
    const parameters = { type: 'object', properties: { city: { type: 'string' }, num: { type: 'integer' } },
      required: ['city', 'num'], additionalProperties: false };
    const fn = { name, description: 'Weather', parameters, strict };
    const schema = { name: 'result', schema: parameters, strict };
    const spec = { name, arguments: JSON.stringify(args) };
    return [
      { messages: [
        user([text, { type: 'image_url', image_url: { url } }]),
        { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: spec }] },
        { role: 'tool', tool_call_id: id, content: output },
      ], tools: [{ type: 'function', function: fn }], max_completion_tokens: 33,
        response_format: { type: 'json_schema', json_schema: schema } },
      { messages: [
        user([text, { type: 'image', source: { type: 'base64', media_type: 'image/png', data } }]),
        { role: 'assistant', content: [{ type: 'tool_use', id, name, input: args }] },
        user([{ type: 'tool_result', tool_use_id: id, content: output }]),
      ], tools: [{ name, description: fn.description, input_schema: parameters, strict }], max_tokens: 33,
        output_config: { format: { type: 'json_schema', schema: parameters } } },
      { input: [
        user([{ ...text, type: 'input_text' }, { type: 'input_image', image_url: url }]),
        { type: 'function_call', call_id: id, ...spec },
        { type: 'function_call_output', call_id: id, output },
      ], tools: [{ type: 'function', ...fn }], max_output_tokens: 33,
        text: { format: { type: 'json_schema', ...schema } } },
    ][i];
  }
  for (const [i, from] of protocols.entries()) for (const [j, to] of protocols.entries()) {
    if (i === j) continue;
    const opts = { from, to, structuredOutput: true };
    const req = obj => ({ method: 'POST', headers, path: '/', body: encode({ model: 'fixture', stream: true, ...obj }) });
    const check = (obj, options, fast) => {
      const input = req(obj);
      const result = native.convertRequest(input, options, '/', () => ({}));
      if (fast !== undefined) assert.equal(!!result, fast, from + ' → ' + to);
      assert.deepEqual(buyer.transformRequest(input, options), stock.transformRequest(input, options), from + ' → ' + to);
    };
    for (const strict of [true, false]) for (const structuredOutput of [true, false]) {
      for (const streamRequested of [true, false, undefined]) {
        check(history(i, 'YQ==', strict), { ...opts, streamRequested, structuredOutput }, true);
      }
    }
    const obj = history(i, 'YQ==');
    const turns = obj.input ?? obj.messages;
    turns.pop();
    check(obj, opts, true);
    turns.push({ role: 'user', content: 'test'.repeat(2000) });
    check(obj, opts, j === 1 ? false : true);
    turns.pop();
    turns[0].content[1] = i === 1 ? { type: 'image', source: { type: 'url', url: 'https://example.invalid/' } } :
      i === 2 ? { type: 'input_image', image_url: 'https://example.invalid/' } :
      { type: 'image_url', image_url: { url: 'https://example.invalid/' } };
    check(obj, opts, true);
    turns[0].content.push({ type: 'unknown' });
    check(obj, opts, false);
    const invalid = history(i, 'YQ==');
    const fn = invalid.tools[0].function ?? invalid.tools[0];
    (fn.parameters ?? fn.input_schema).required = [];
    check(invalid, opts, i === 0 && j === 2);
    if (j === 1) {
      const limit = history(i, 'YQ==');
      limit.tools = Array(20).fill(limit.tools[0]);
      check(limit, opts, true);
      limit.tools.push(limit.tools[0]);
      check(limit, opts, false);
      const broken = history(i, 'YQ==');
      const call = i === 0 ? broken.messages[1].tool_calls[0].function : broken.input[1];
      for (const args of ['not JSON', '[1,2]', '{"a":1,"a":2}', '{"n":9007199254740993}']) {
        call.arguments = args;
        check(broken, opts, false);
      }
    }
    const input = req(history(i, 'YWFh'.repeat(25000)));
    assert.ok(native.convertRequest(input, opts, '/', () => ({})));
    compare('rich ' + i + '→' + j + ' image 100 KB', () => stock.transformRequest(input, opts), () => buyer.transformRequest(input, opts));
  }
}
