#!/usr/bin/env node
// Runs one official Antseed seller on this machine, for live tests. Its model is fake: it streams
// back what it was asked. It serves for free, with no wallet or funds, and only this machine can reach
// it: it listens on 127.0.0.1, doesn't ask the router to open ports, and has its own empty DHT.
//
//   node tools/seller.mjs <antseed checkout>
//
// Prints one JSON line with its address and peer id, then runs until it is stopped.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const upstream = process.argv[2];
if (!upstream) {
  console.error('usage: node tools/seller.mjs <antseed checkout>');
  process.exit(2);
}
// A home of its own, so nothing here can read or write the user's ~/.antseed.
const home = mkdtempSync(join(tmpdir(), 'antseed-blood-seller-'));
process.env.HOME = home;
process.on('exit', () => rmSync(home, { recursive: true, force: true }));

const load = (path) => import(pathToFileURL(join(resolve(upstream), path)).href);
const { AntseedNode, toPeerId } = await load('packages/node/dist/index.js');
const { DHTNode } = await load('packages/node/dist/discovery/index.js');

const MODEL = 'echo-1';
const priced = process.argv.includes('--mixed-prices');
const rates = { inputUsdPerMillion: 1, outputUsdPerMillion: 2 };
const chat = 'openai-chat-completions';
const protocol = process.argv[3] ?? chat;
const adapter = protocol === chat ? null : await load('apps/cli/dist/proxy/service-api-adapter.js');
const media = process.argv.includes('--media') ? {
  'echo-image': ['openai-images'], 'echo-speech': ['openai-audio-speech'],
} : {};
const mediaRequest = req => req.path === '/v1/images/edits' || req.path === '/v1/images/generations' || req.path === '/v1/audio/speech';
const encode = (text) => new TextEncoder().encode(text);
const toolCalls = [
  { id: 'call_1', type: 'function', function: { name: 'city', arguments: JSON.stringify({ city: 'Zürich' }) } },
  { id: 'call_2', type: 'function', function: { name: 'count', arguments: JSON.stringify({ list: ['}', 2] }) } },
];
const withTools = words => words.at(-1) === '[tools]' || words.at(-1) === '[calls]';
const withThoughts = words => withTools(words) || words.at(-1) === '[think]';
let releaseStream;
const provider = {
  name: 'openai',
  services: [MODEL, ...Object.keys(media), ...(priced ? ['echo-priced'] : [])],
  serviceApiProtocols: { [MODEL]: [protocol], ...media, ...(priced && { 'echo-priced': [protocol] }) },
  pricing: { defaults: process.argv.includes('--zero-price') ? { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } : rates,
    ...(priced && { services: { 'echo-priced': rates } }) },
  maxConcurrency: 50,
  getCapacity: () => ({ current: 0, max: 50 }),
  reply(req) {
    const input = adapter ? adapter.transformRequest(req, { from: protocol, to: chat }).request : req;
    const body = JSON.parse(new TextDecoder().decode(input.body));
    const said = body.messages.at(-1).content;
    // A long question is answered with its size, so an upload test can check every byte arrived.
    const pause = Number(/^wait (\d+)$/.exec(said)?.[1] ?? 0) * 1000;
    return { pause, model: body.model ?? MODEL, stream: body.stream === true, words: said.length > 1000 ? [`${said.length} characters`] : `You said: ${said}`.split(/(?<= )/) };
  },
  async handleRequest(req) {
    if (mediaRequest(req)) {
      if (req.path === '/v1/images/edits') {
        const form = await new Response(req.body, { headers: req.headers }).formData();
        return { requestId: req.requestId, statusCode: form.get('model') === 'echo-image' ? 200 : 400,
          headers: { 'content-type': 'application/octet-stream' }, body: new Uint8Array(await form.get('image').arrayBuffer()) };
      }
      const audio = req.path === '/v1/audio/speech';
      return { requestId: req.requestId, statusCode: 200, headers: { 'content-type': audio ? 'audio/wav' : 'application/octet-stream' },
        body: audio ? Uint8Array.from([0, 128, 240, 255, 13, 10]) : req.body };
    }
    const { words, stream, model } = this.reply(req);
    if (words.join('') === 'You said: [rate limited]') {
      return { requestId: req.requestId, statusCode: 429, headers: { 'content-type': 'application/json', 'retry-after': '37' },
        body: encode(JSON.stringify({ error: { type: 'rate_limit_error', message: 'slow down' } })) };
    }
    if (words.join('') === 'You said: [payment required]') {
      return { requestId: req.requestId, statusCode: 402, headers: {}, body: encode('untrusted invoice') };
    }
    const answer = {
      id: 'chatcmpl-echo', object: 'chat.completion', created: 1, model,
      choices: [{ index: 0, message: { role: 'assistant', content: words.join('') }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 7, completion_tokens: words.length, total_tokens: 7 + words.length },
    };
    if (withTools(words)) {
      answer.choices[0].message.tool_calls = toolCalls;
      if (words.at(-1) === '[calls]') answer.choices[0].message.content = null;
      answer.choices[0].finish_reason = 'tool_calls';
    }
    if (withThoughts(words)) answer.choices[0].message.reasoning_content = 'fixture 🧩';
    const response = { requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: encode(JSON.stringify(answer)) };
    return adapter ? adapter.transformResponseWithOutcome(response, { from: chat, to: protocol,
      fallbackModel: MODEL, streamRequested: stream, includeReasoning: true }).response : response;
  },
  async handleRequestStream(req, callbacks) {
    if (mediaRequest(req)) return this.handleRequest(req);
    const { pause, stream, words, model } = this.reply(req);
    if (!stream) return this.handleRequest(req);
    const headers = { 'content-type': 'text/event-stream' };
    // The provider marks a streamed answer, as the official ones do. Without it a buyer stops at the start.
    callbacks.onResponseStart({ requestId: req.requestId, statusCode: 200, headers: { ...headers, 'x-antseed-streaming': '1' }, body: new Uint8Array(0) });
    if (adapter) {
      const result = await this.handleRequest(req);
      // Send the official adapter's bytes across arbitrary boundaries, including inside UTF-8.
      for (let at = 0; at < result.body.length; at += 43) {
        await callbacks.onResponseChunk({ requestId: req.requestId, data: result.body.subarray(at, at + 43), done: false });
      }
      await callbacks.onResponseChunk({ requestId: req.requestId, data: new Uint8Array(0), done: true });
      return result;
    }
    const base = { id: 'chatcmpl-echo', object: 'chat.completion.chunk', created: 1, model };
    const calls = withTools(words) ? [false, true].map(tail => ({ ...base, choices: [{ index: 0, delta: {
      tool_calls: toolCalls.map(({ id, type, function: fn }, index) => tail
        ? { index, function: { arguments: fn.arguments.slice(11) } }
        : { index, type, id, function: { name: fn.name, arguments: fn.arguments.slice(0, 11) } }),
    }, finish_reason: null }] })) : [];
    const lines = [
      ...(withThoughts(words) ? ['fix', 'ture 🧩'].map(reasoning_content =>
        ({ ...base, choices: [{ index: 0, delta: { reasoning_content }, finish_reason: null }] })) : []),
      ...(words.at(-1) === '[calls]' ? [] : words).map((content) => ({ ...base, choices: [{ index: 0, delta: { content }, finish_reason: null }] })),
      ...calls,
      { ...base, choices: [{ index: 0, delta: {}, finish_reason: calls.length ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 7, completion_tokens: words.length, total_tokens: 7 + words.length } },
    ].map((event) => `data: ${JSON.stringify(event)}\n\n`).concat('data: [DONE]\n\n');
    if (words.join('') === 'You said: [truncated]') lines.splice(-2);
    for (const line of lines) {
      await callbacks.onResponseChunk({ requestId: req.requestId, data: encode(line), done: false });
      if (line === lines[0] && words.join('') === 'You said: [hold]' && process.send) {
        await new Promise(done => { releaseStream = done; process.send('holding'); });
      }
      await new Promise((r) => setTimeout(r, line === lines[0] ? pause + 5 : 5));
    }
    await callbacks.onResponseChunk({ requestId: req.requestId, data: new Uint8Array(0), done: true });
    return { requestId: req.requestId, statusCode: 200, headers, body: encode(lines.join('')) };
  },
};

const dht = new DHTNode({ bindHost: '127.0.0.1', peerId: toPeerId('0'.repeat(40)), port: 0, bootstrapNodes: [], reannounceIntervalMs: 60_000, operationTimeoutMs: 5_000 });
await dht.start();
const seller = new AntseedNode({
  role: 'seller', dataDir: join(home, 'seller'), dhtPort: 0, signalingPort: 0,
  bootstrapNodes: [{ host: '127.0.0.1', port: dht.getPort() }], allowPrivateIPs: true, noOfficialBootstrap: true,
  bindHost: '127.0.0.1', natTraversal: false,
});
seller.registerProvider(provider);
await seller.start();
if (process.send) process.on('message', async action => {
  if (action === 'release') { releaseStream(); return; }
  if (action === 'withdraw') await seller.pauseAdvertising('test');
  else if (action === 'restore') {
    seller.resumeAdvertising();
    await seller.refreshSellerMetadata();
  } else throw Error('unknown seller action');
  process.send(action);
});
console.log(JSON.stringify({ address: `127.0.0.1:${seller.signalingPort}`, peerId: seller.peerId, model: MODEL, dhtPort: dht.getPort() }));

const stop = async () => {
  await seller.stop().catch(() => {});
  await dht.stop().catch(() => {});
  process.exit(0);
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
