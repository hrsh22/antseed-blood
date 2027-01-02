import assert from 'node:assert/strict';

export function quality(stock, blood, compare) {
  const mime = 'text/event-stream';
  const encode = (data, name) => Buffer.from((name ? 'event: ' + name + '\n' : '') + 'data: ' + JSON.stringify(data) + '\n\n');
  const chat = (content, finish_reason = null, index = 0) => encode({ id: 'x', object: 'chat.completion.chunk', created: 123,
    model: 'model', choices: [{ index, delta: { content }, finish_reason }] });
  const msg = text => encode({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }, 'content_block_delta');
  const response = delta => encode({ type: 'response.output_text.delta', output_index: 0, delta }, 'response.output_text.delta');
  const ready = Buffer.from(': start\n\n'), done = Buffer.from('data: [DONE]\n\n');
  const terminal = encode({ type: 'message_stop' }, 'message_stop');
  const error = encode({ type: 'error', error: { message: 'unavailable' } }, 'error');
  const run = (api, chunks) => {
    const t = new api.SseStreamTracker(mime);
    for (const chunk of chunks) t.feed(chunk);
    return t.finish();
  };
  for (const data of [chat(''), chat('x'), chat('Δ'), chat(''), chat(' ', 'length'), chat('', 'tool_calls'), msg('hi'),
    msg('  '), msg('\u00a0'), msg('\u0085'), msg('\ufeff'), msg(' Δ'), msg('"x'), response('a'), response('\u00a0'), done, terminal, error, encode({ type: 'response.failed' }),
    encode({ error: {} }), encode({ type: 'error', choices: [] }), encode({ choices: [{ delta: { tool_calls: [{}] } }] }),
    Buffer.from('data: {"type":"error","type":"message_stop"}\n\n'), Buffer.from('event: error\r\ndata: {}\r\n\r\n')]) {
    for (const prefix of [[ready], [ready, chat('x', null, 1)], [msg('OK')], [Buffer.from('data: ')]]) {
      for (const suffix of [[], [done], [chat('', 'stop')], [terminal, error]]) {
        const chunks = [...prefix, data, ...suffix];
        assert.deepEqual(run(blood, chunks), run(stock, chunks));
      }
    }
  }
  for (const [key, token] of [['chat', chat('hello')], ['messages', msg('hello')], ['responses', response('hello')], ['unicode', msg(' Δ')]]) {
    const feed = api => {
      const tracker = new api.SseStreamTracker(mime);
      tracker.feed(ready);
      return () => tracker.feed(token);
    };
    compare('quality ' + key, feed(stock), feed(blood), 200);
  }
  console.log('ok   stream content, multiple choices, completion and errors');
}
