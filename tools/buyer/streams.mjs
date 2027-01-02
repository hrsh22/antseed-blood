import assert from 'node:assert/strict';

const chat = 'openai-chat-completions';
const messages = 'anthropic-messages';
const responses = 'openai-responses';
const frame = (data, event = '') => Buffer.from((event ? 'event: ' + event + '\n' : '') + 'data: ' + JSON.stringify(data) + '\n\n');
const block = (type, data) => frame({ type, ...data }, type);
const info = { id: 'id"α', model: 'test\\model' };
const choice = (delta, finish_reason = null) => frame({ ...info, choices: [{ index: 0, delta, finish_reason }] });
const text = {
  [chat]: content => choice({ content }),
  [messages]: text => block('content_block_delta', { index: 0, delta: { type: 'text_delta', text } }),
  [responses]: delta => block('response.output_text.delta', { output_index: 0, content_index: 0, delta }),
};
const start = {
  [chat]: choice({ role: 'assistant', content: '' }),
  [messages]: block('message_start', { message: { ...info, usage: { input_tokens: 123 } } }),
  [responses]: block('response.created', { response: info }),
};
const end = {
  [chat]: [choice({}, 'stop'), Buffer.from('data: [DONE]\n\n')],
  [messages]: [block('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 91 } }), block('message_stop', {})],
  [responses]: [block('response.completed', { response: { ...info, output: [], usage: { input_tokens: 123, output_tokens: 91 } } })],
};
const tools = {
  [messages]: [
    block('content_block_delta', { index: 0, delta: { type: 'thinking_delta', thinking: 'why?' } }),
    block('content_block_start', { index: 1, content_block: { type: 'tool_use', id: 'call_1', name: 'weather' } }),
    ...['{"city":', '"Zürich"}'].map(partial_json => block('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json } })),
    block('content_block_stop', { index: 1 }),
  ],
  [chat]: [
    choice({ reasoning_content: 'one' }), choice({ reasoning_content: 'two' }),
    choice({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'weather', arguments: '' } }] }),
    ...['{"city":', '"Zürich"}'].map(args => choice({ tool_calls: [{ index: 0, function: { arguments: args } }] })),
  ],
};
const chunk = (data, done = false) => ({ requestId: 'fixture', data, done });

function callStart(from, index, id) {
  if (from === chat) return choice({ tool_calls: [{ index, id, type: 'function', function: { name: 'lookup', arguments: '' } }] });
  if (from === messages) return block('content_block_start', { index, content_block: { type: 'tool_use', name: 'lookup', id } });
  return block('response.output_item.added', { output_index: index, item: { type: 'function_call', call_id: id, name: 'lookup' } });
}

function callPart(from, index, part) {
  if (from === chat) return choice({ tool_calls: [{ index, function: { arguments: part } }] });
  if (from === messages) return block('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: part } });
  return block('response.function_call_arguments.delta', { output_index: index, delta: part });
}

function toolBatches(from, to, check, native) {
  const kinds = [chat, messages, responses];
  const normalizer = { source: kinds.indexOf(from), parser: { getId: () => info.id, getModel: () => info.model } };
  const convert = data => native.deltaRun(data, normalizer, kinds.indexOf(to), 4, 1, 'fc_call', info.id, info.model, 7, 'call');
  const first = callStart(from, 7, 'id"😀'), second = callStart(from, 3, 'fc_other');
  const part = value => callPart(from, 7, value);
  const fragments = ['{"q":"', 'a', 'Ω', '😀', '\\"', '}', '","n":', '2', '}'];
  const group = Buffer.concat(fragments.map(part));
  const result = convert(group);
  assert.ok(result);
  assert.equal(result[1], fragments.join(''));
  assert.equal(result[2], fragments.length);
  const prefix = [start[from], text[from]('answer'), first];
  check([...prefix, group, ...end[from]]);
  check([...prefix, group, part(' '), second, callPart(from, 3, '{}'), ...end[from]]);
  check([...prefix, part('{"a":'), second, callPart(from, 3, '{'), callPart(from, 3, '}'),
    Buffer.concat([part('1'), part('}')]), text[from]('after tools'), ...end[from]]);
  const split = group.indexOf('😀');
  for (const pos of [1, 5, split + 1, split + 3, group.length - 1]) {
    check([...prefix, group.subarray(0, pos), group.subarray(pos), ...end[from]]);
  }
  const other = callPart(from, 3, '{}');
  const error = block('error', { error: { message: 'limited', type: 'rate_limit_error' } });
  for (const tail of [other, second, error, part(''), part('\ud800'), text[from]('answer'), ...end[from]]) {
    const mixed = Buffer.concat([group, tail]);
    assert.equal(convert(mixed), null);
    check([...prefix, mixed, ...end[from]]);
  }
  if (from === chat) {
    const changed = choice({ tool_calls: [{ index: 7, id: 'different', function: { name: 'read', arguments: '{}' } }] });
    assert.equal(convert(changed), null);
    check([...prefix, group, changed, part(' '), ...end[from]]);
  }
}

function collect(create, options, frames, fail = false) {
  const adapter = create(options);
  const result = [adapter.adaptStart({ requestId: 'fixture', status: 200, headers: {}, body: frames[0] })];
  for (const data of frames.slice(1)) result.push(adapter.adaptChunk(chunk(data)));
  if (fail) result.push(adapter.failStream('fixture', 'provider limited', 'rate_limit_error'));
  result.push(adapter.adaptChunk(chunk(Buffer.alloc(0), true)), adapter.outcome());
  return result;
}

export function streams(original, migrated, native, compare) {
  // Prove the native encoder accepts the fast cases, independently of fallback.
  const escaped = '\n\r"\\\b\t\f' + String.fromCharCode(...Array.from({ length: 32 }, (_, i) => i)) + '😀'.repeat(500);
  const input = { type: 'text_delta', delta: escaped };
  assert.ok(native.chatDelta(input, info.id, info.model, 1, true));
  assert.equal(native.chatDelta({ ...input, delta: '\ud800' }, info.id, info.model, 1, true), null);
  const scan = (data, source) => native.readEvents({ aligned: true, _block: [] }, null, Buffer.from(data), false, source);
  const token = (line, anthropic) => scan(line + '\n\n', anthropic ? 1 : 2)[0]?.token ?? null;
  assert.deepEqual(scan('event: old\nevent:new\r\ndata: a\r\ndata:b\r\n\r\n:x\n\ndata:\n\n', 0),
    [{ event: 'new', data: 'a\nb' }, { event: null, data: '' }]);
  for (const from of [messages, responses]) {
    const line = text[from]('hi').toString().trimEnd();
    const anthropic = from === messages;
    assert.ok(token(line, anthropic));
    assert.equal(token(line.replace('{', '{"error":true,'), anthropic), null);
    assert.equal(token(line.replace('{', '{"type":"error",'), anthropic), null);
    assert.equal(token(line.replace('{', '{"err\\u006fr":true,'), anthropic), null);
    assert.equal(token(line.replace(/^event: .*/, 'event: error'), anthropic), null);
    assert.equal(token(line + '\ndata: {}', anthropic), null);
  }
  for (const from of [chat, messages, responses]) {
    for (const to of [chat, messages, responses]) {
      const options = { from, to, includeReasoning: true };
      if (to === from) { assert.equal(migrated(options), null); continue; }
      const tokens = ['hello', ' ', '€😀', '\ud800', escaped, 'last'].map(text[from]);
      const frames = [start[from], ...tokens, ...end[from]];
      const check = (items, settings = options, fail = false) => assert.deepEqual(
        collect(migrated, settings, items, fail), collect(original, settings, items, fail), from + ' -> ' + to);
      check(frames);
      check([Buffer.concat(frames)]);
      check([start[from], Buffer.concat(tokens), ...end[from]]);
      check([start[from], Buffer.concat([tokens[0], tokens[1].subarray(0, 5)]), tokens[1].subarray(5), ...end[from]]);
      const euro = tokens[2].indexOf('€');
      check([start[from], tokens[2].subarray(0, euro + 1), tokens[2].subarray(euro + 1), tokens[0], ...end[from]]);
      const malformed = Buffer.from(tokens[2]);
      malformed[euro] = 255;
      check([start[from], malformed, tokens[0], ...end[from]]);
      check(frames.map(data => Buffer.from(data.toString().replaceAll('\n', '\r\n'))));
      check([start[from], Buffer.from('data: {bogus}\n\n'), ...tokens, ...end[from]]);
      check([start[from], Buffer.from(tokens[0].toString().replace('{', '{"error":{"message":"stop"},')), ...end[from]]);
      const bytes = Buffer.concat([start[from], ...tokens.slice(0, 3), ...end[from]]);
      check([...bytes].map(b => Buffer.from([b])));
      const crlf = Buffer.from('\ufeff' + bytes.toString().replaceAll('\n', '\r\n'));
      for (let i = 0; i <= crlf.length; i++) check([crlf.subarray(0, i), Buffer.alloc(0), crlf.subarray(i)]);
      for (const stride of [1, 7, 41]) {
        const parts = [];
        for (let i = 0; i < crlf.length; i += stride) parts.push(crlf.subarray(i, i + stride));
        check(parts);
      }
      check([start[from], ...[...malformed].map(b => Buffer.from([b])), ...end[from]]);
      check([start[from], tokens[0]]);
      check([start[from], tokens[0]], options, true);
      check([start[from], block('error', { error: { type: 'rate_limit_error', message: 'limited' } }), ...tokens, ...end[from]]);
      if (from === chat && to === messages) {
        const call = (index, part, first = false) => choice({ tool_calls: [{ index,
          ...(first && { id: 'call_' + index, type: 'function' }),
          function: { ...(first && { name: 'read' }), arguments: part } }] });
        const parallel = parts => [start[chat], call(0, parts[0], true), call(1, '{', true), call(1, '}'),
          ...parts.slice(1).map(p => call(0, p)), ...end[chat]];
        for (const s of [' {"q":"escaped \\" } \\\\", "a":[{"b":42}]}', '[[],{}]', '42', 'false',
          '"foo"', 'null', '[]x', '{"oops":}', '{', '{"x":"😀"}', ' [[}] ', '  ']) check(parallel([...s]));
        const scanner = native.openArguments();
        for (const obj of [{ query: '"}\\', nested: [{ x: 1 }] }, ['a', 'é', '🙂'], {}, { n: 'a'.repeat(3000) }]) {
          const json = JSON.stringify(obj);
          for (const stride of [1, 3, 4, 15, 127, 128, 512]) {
            scanner.reset();
            for (let at = 0; at < json.length; at += stride) {
              scanner.push(json.slice(at, at + stride));
              assert.equal(scanner.complete(), at + stride >= json.length);
            }
            scanner.push('x');
            assert.equal(scanner.complete(), false);
          }
        }
        const parts = ['{"rows":[', ...Array(255).fill('{"x":"' + 'a'.repeat(96) + '"},'), '{}]}'];
        const batch = parallel(parts);
        check(batch);
        compare('parallel tools with 256 fragments', () => collect(original, options, batch), () => collect(migrated, options, batch));
      }
      if (tools[from]) {
        const calls = [start[from], ...tools[from], ...end[from]];
        check(calls);
        check(calls, { ...options, includeReasoning: false });
      }
      // Terminals, late errors and data interleaved in the same network
      // packet must not reopen a stream or emit an answer twice.
      for (const prefix of [[], [text[from]('   ')], [text[from]('answer')]]) {
        const failure = block('error', { error: { message: 'late', type: 'rate_limit_error' } });
        check([start[from], ...prefix, ...end[from], failure, text[from]('late')], options, true);
        check([start[from], ...prefix, Buffer.concat([failure, ...end[from], text[from]('ignored')])]);
        check([start[from], ...prefix, Buffer.concat([...end[from], failure, text[from]('ignored')])]);
      }
      if (from === chat) for (const reason of ['stop', 'length', 'tool_calls', 'content_filter', 'schema_enforcement_failed']) {
        check([start[from], choice({}, reason), end[chat][1]]);
        check([start[from], tokens[0], choice({}, reason), end[chat][1]]);
      }
      {
        const run = Buffer.concat(Array.from({ length: 64 }, (_, i) => text[from](i % 2 ? '世界' : 'a')));
        const mixed = Buffer.concat([run, ...end[from]]);
        const protocols = [chat, messages, responses];
        const normalizer = { source: protocols.indexOf(from), parser: { getId: () => info.id, getModel: () => info.model } };
        const convert = data => native.deltaRun(data, normalizer, protocols.indexOf(to), 17, 3, 'msg', info.id, info.model);
        for (const bad of [mixed, malformed, tokens[3], run.subarray(0, -1),
          Buffer.from(tokens[0].toString().replace('{', '{"err\\u006fr":true,')),
          Buffer.concat([run, block('error', { error: { message: 'stop' } })])]) {
          assert.equal(convert(bad), null);
          check([start[from], tokens[0], bad, tokens[1], ...end[from]]);
        }
        if (from === chat) {
          for (const extra of [{ id: 'changed' }, { model: 'changed' },
            { usage: { prompt_tokens: 43, completion_tokens: 37 } },
            { choices: [{ delta: { content: 'x', reasoning: 'thought' } }] }]) {
            const part = frame({ ...info, choices: [{ delta: { content: 'text' } }], ...extra });
            assert.equal(convert(part), null);
            check([start[from], tokens[0], Buffer.concat([run, part]), ...end[from]]);
          }
          check([start[chat], tokens[0], choice({ reasoning_content: '__ENCRYPTED_' }), run, ...end[chat]]);
          check([start[chat], tokens[0], ...end[chat], run]);
        }
        check([start[from], tokens[0], text[from](''), run, ...end[from]]);
        const blank = Buffer.concat([tokens[0], text[from](''), tokens[1]]);
        assert.equal(convert(blank), null);
        check([start[from], tokens[0], blank, ...end[from]]);
        const unicode = Buffer.from(tokens[0].toString().replace('hello', '\\ud83d\\ude80\\/\\u0022\\u0000'));
        assert.ok(convert(unicode));
        check([start[from], tokens[0], unicode, ...end[from]]);
        // An identical envelope alone is insufficient. A second field in
        // the variable span must not be treated as part of the string.
        const key = from === chat ? 'content' : from === messages ? 'text' : 'delta';
        const duplicate = Buffer.from(tokens[0].toString().replace('hello', 'a","' + key + '":"changed'));
        const changed = Buffer.concat([tokens[0], duplicate]);
        assert.equal(convert(changed), null);
        check([start[from], tokens[0], changed, ...end[from]]);
        const varying = Buffer.concat(Array.from({ length: 64 }, (_, i) =>
          Buffer.from(text[from]('Δ' + i).toString().replace('{', '{"sequence_number":' + i + ','))));
        assert.ok(convert(varying));
        check([start[from], tokens[0], varying, ...end[from]]);
        for (const bad of ['01', '', '1e', '2,"error":true']) {
          const invalid = Buffer.from(varying.toString().replace('"sequence_number":11,', '"sequence_number":' + bad + ','));
          assert.equal(convert(invalid), null);
          check([start[from], tokens[0], invalid, ...end[from]]);
        }
        check([start[from], tokens[0], run, mixed]);
        check([start[from], tokens[0], run.subarray(0, 12), run.subarray(12), ...end[from]]);
        const batch = (create, frames) => {
          const adapter = create(options);
          adapter.adaptChunk(chunk(start[from]));
          adapter.adaptChunk(chunk(tokens[0]));
          return () => adapter.adaptChunk(chunk(frames));
        };
        const special = Buffer.from(text[from]('line\n"\\😀').toString().replaceAll('\n', '\r\n').repeat(64));
        for (const [name, frames] of [['plain', run], ['escaped CRLF', special], ['varying sequence', varying]]) {
          const result = convert(frames);
          assert.ok(result);
          if (to === responses) {
            const expected = name === 'plain' ? 'a世界'.repeat(32) : name === 'escaped CRLF'
              ? 'line\n"\\😀'.repeat(64) : Array.from({ length: 64 }, (_, i) => 'Δ' + i).join('');
            assert.equal(result[1], expected);
            assert.equal(result[2], 64);
          }
          check([start[from], tokens[0], frames, tokens[1], frames, ...end[from]]);
          compare('64 ' + name + ' ' + from + ' → ' + to, batch(original, frames), batch(migrated, frames));
        }
      }
      toolBatches(from, to, check, native);
      const calls = [callStart(from, 1, 'id'), callPart(from, 1, '{"query":"')];
      const single = callPart(from, 1, 'a');
      const manyCalls = Buffer.concat(Array.from({ length: 64 }, (_, i) => callPart(from, 1, i % 2 ? 'Δ' : '\\"')));
      check([start[from], ...calls, manyCalls, ...end[from]]);
      const args = (create, frames) => {
        const adapter = create(options);
        for (const item of [start[from], ...calls]) adapter.adaptChunk(chunk(item));
        return () => adapter.adaptChunk(chunk(frames));
      };
      compare('64 arguments ' + from + ' → ' + to, args(original, manyCalls), args(migrated, manyCalls));
      compare('one argument ' + from + ' → ' + to, args(original, single), args(migrated, single), 80);
      const token = chunk(text[from](' Δ'));
      function steady(create) {
        const adapter = create(options);
        adapter.adaptChunk(chunk(start[from]));
        adapter.adaptChunk(token);
        return () => adapter.adaptChunk(token);
      }
      compare(from + ' → ' + to, steady(original), steady(migrated), 100);
      const splitAt = token.data.indexOf('Δ') + 1;
      const a = chunk(token.data.subarray(0, splitAt)), b = chunk(token.data.subarray(splitAt));
      const fragmented = create => {
        const adapter = create(options);
        adapter.adaptChunk(chunk(start[from]));
        adapter.adaptChunk(token);
        return () => { adapter.adaptChunk(a); return adapter.adaptChunk(b); };
      };
      compare('split ' + from + ' → ' + to, fragmented(original), fragmented(migrated), 50);
      if (from === messages && to === chat) {
        const big = text[from]('hello '.repeat(10000));
        const parts = [];
        for (let i = 0; i < big.length; i += 1024) parts.push(chunk(big.subarray(i, i + 1024)));
        const many = create => {
          const adapter = create(options);
          adapter.adaptChunk(chunk(start[from]));
          return () => { let answer; for (const p of parts) answer = adapter.adaptChunk(p); return answer; };
        };
        compare('split 60 KB', many(original), many(migrated));
      }
    }
  }
  console.log('ok   six stream conversions, splits, usage, tools, errors and cutoffs');
}
