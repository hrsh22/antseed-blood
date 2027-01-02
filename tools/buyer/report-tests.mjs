import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const encode = value => Buffer.from(JSON.stringify(value));
const event = value => 'data: ' + JSON.stringify(value) + '\n\n';

export function reports(stock, buyer, compare) {
  const peer = { providers: ['openai'], providerPricing: { openai: { defaults: {
    inputUsdPerMillion: 4, outputUsdPerMillion: 10, cachedInputUsdPerMillion: 1,
  } } } };
  const request = { requestId: 'fixture', method: 'POST', path: '/v1/chat/completions',
    headers: { 'content-type': 'application/json' }, body: encode({ model: 'fixture', messages: [{ role: 'user', content: 'hello' }] }) };
  const usage = { prompt_tokens: 12, prompt_tokens_details: { cached_tokens: 3 }, completion_tokens: 7 };
  const nested = { message: { usage: { input_tokens: 84, cache_read_input_tokens: 20, cache_creation_input_tokens: 10 } } };
  const delta = { choices: [{ delta: { content: '🌍' } }] };
  const begin = 'event: message_start\n' + event(nested);
  const end = event({ response: { usage } }) + 'data: [DONE]\n\n';
  const stream = begin + event({ usage: { estimated: true, output_tokens: 40000 } }) + event(delta) + end;
  const response = (body, statusCode = 200) => ({ statusCode, headers: { 'content-type': 'text/event-stream' }, body });
  const result = (api, r, ...rest) => api.computeResponseTelemetry(request, r, peer, ...rest);
  const check = (body, statusCode) => {
    const r = response(body, statusCode);
    assert.deepEqual(result(buyer, r), result(stock, r));
  };

  for (const obj of [{ usage }, nested, { response: { usage } }, { usage: null, ...nested },
    { usage: { output_tokens: 3 }, ...nested, response: { usage } }, { response: {}, ...nested },
    { usage: [], ...nested }, { usage: { input_tokens: 0, output_tokens: 0 }, ...delta },
    { usage: { prompt_tokens: '18', completion_tokens: -15, cache_read_input_tokens: 60 } },
    { choices: [{ message: { role: 'assistant', content: 'estimate this' } }] },
    { usage: { estimated: true, input_tokens: 90 } }, { error: { code: 'rate_limit_error' } }]) {
    for (const status of [200, 429]) {
      check(encode(obj), status);
      check(Buffer.from(event(obj) + stream), status);
    }
  }
  for (const text of [stream, stream.replaceAll('\n', '\r\n'), stream.replaceAll('\n\n', '\n'),
    stream.replaceAll('usage', 'us\\u0061ge'), 'data: {"usage":\ndata: {"output_tokens":7}}\n\n' + end,
    'data: {"usage":{},"usage":{"output_tokens":50}}\n\n' + begin,
    '  data: {"usage":{"output_tokens":64}}\n\n' + end, '\ufeff' + stream,
    'data: {"choices":[{"text":"usage"}]}\n\n' + end, event(delta) + 'data: [DONE]', begin + 'data: {']) {
    check(Buffer.from(text));
  }
  // The middle line looks like a report in isolation, but is nested in
  // an unrelated field when the event is parsed according to the SSE spec.
  check(Buffer.from('data: {"metadata":\ndata: {"usage":{"input_tokens":999}}\ndata: }\n\n' + end));
  check(Buffer.from('data: {"metadata":\nevent: output\ndata: {"usage":{"input_tokens":999}}\ndata: }\n\n' + end));
  const vectors = readFileSync(new URL('../../gateway/vectors_tests.blood', import.meta.url), 'utf8');
  const { streams } = JSON.parse(vectors.split('r##"')[1].split('"##')[0]);
  for (const { before, fill, after, type } of streams) {
    const r = response(Buffer.from(before + 'x'.repeat(fill) + after));
    r.headers['content-type'] = type;
    assert.deepEqual(result(buyer, r), result(stock, r));
  }
  const bytes = Buffer.from(stream);
  const expected = result(stock, response(bytes));
  for (let cut = 1; cut <= bytes.length; cut++) {
    const rest = response(bytes.subarray(cut));
    let joined = false;
    const actual = result(buyer, rest, bytes.subarray(0, cut), () => { joined = true; return bytes; });
    assert.deepEqual(actual, expected, 'stream split ' + cut);
    if (cut === Buffer.byteLength(begin)) assert.equal(joined, false, 'complete opening event needs no join');
  }

  const large = response(encode({ choices: [{ message: { content: 'a'.repeat(100000) } }], usage }));
  large.headers['content-type'] = 'application/json';
  compare('telemetry JSON 100 KB', () => result(stock, large), () => result(buyer, large));
  const prefix = Buffer.from(begin);
  const tail = response(Buffer.from(event(delta).repeat(1000) + end));
  compare('telemetry 1000 deltas', () => result(stock, tail), () => result(buyer, tail));
  const join = () => Buffer.concat([prefix, tail.body]);
  compare('telemetry first frame + 1000 deltas', () => result(stock, { ...tail, body: join() }),
    () => result(buyer, tail, prefix, join));
  console.log('ok   usage envelopes, estimates, every first-frame split and unjoined streams');
}
