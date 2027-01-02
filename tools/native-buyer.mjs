#!/usr/bin/env node
// Run the native buyer against only the official isolated seller fixture.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { portPairs } from './ports.mjs';

const upstream = resolve(process.argv[2] ?? '../antseed-upstream');
const home = mkdtempSync(join(tmpdir(), 'native-buyer-'));
const config = join(home, 'config.json');
const env = { PATH: process.env.PATH, HOME: home };
const secret = randomBytes(32).toString('hex');
const children = new Set();
function start(command, args, vars = env) {
  const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'inherit'], env: vars });
  children.add(child);
  child.once('exit', () => children.delete(child));
  return child;
}
process.on('exit', () => {
  for (const child of children) child.kill();
  rmSync(home, { recursive: true, force: true });
});
for (const sig of ['SIGTERM', 'SIGINT']) process.once(sig, () => process.exit(1));
const protocols = ['openai-chat-completions', 'anthropic-messages', 'openai-responses'];
const paths = ['/v1/chat/completions', '/v1/messages', '/v1/responses'];
function fixture(protocol = protocols[0], ...options) {
  const seller = start(process.execPath, ['tools/seller.mjs', upstream, protocol, ...options]);
  return new Promise((done, fail) => {
    createInterface({ input: seller.stdout }).once('line', line => done({ ...JSON.parse(line), seller }));
    seller.once('exit', () => fail(new Error('seller failed to start')));
  });
}
const [{ address, peerId, model, seller }, second, messages, responses] = await Promise.all([fixture(), fixture(protocols[0], '--media'), fixture(protocols[1]), fixture(protocols[2])]);
const [{ buyer: port }] = await portPairs(1);
const services = [{ model, protocol: 'openai-chat-completions' }];
// A mismatched first peer must fail authentication before dispatch.
const wrong = randomBytes(20).toString('hex');
const settings = { buyer: { nativeSellers: [
  { address, peerId: wrong, services }, { address, peerId, services },
  { address: second.address, peerId: second.peerId, services: [...services,
    { model: 'echo-image', protocol: 'openai-images' }, { model: 'echo-speech', protocol: 'openai-audio-speech' }] },
  ...[messages, responses].map(({ address, peerId }, i) => ({ address, peerId, services: [{ model, protocol: protocols[i + 1] }] })),
] } };
writeFileSync(config, JSON.stringify(settings));
const program = resolve(process.env.BLOOD_NATIVE_BUYER || 'build/antseed');
const child = start(program, ['buyer', 'start', '--data-dir', home, '--config', config, '--port', String(port)],
  { ...env, ANTSEED_GATEWAY_CONTROL_SECRET: secret });

const auth = { 'x-antseed-gateway-auth': secret };
const chat = (content, stream = false) => ({ model, stream, messages: [{ role: 'user', content }] });
function ask(body, { agent = false, path = '/v1/chat/completions', headers = auth, chunked, cancel, onFirst, port: dest = port } = {}) {
  return new Promise((done, fail) => {
    const data = Buffer.isBuffer(body) ? body : body ? Buffer.from(JSON.stringify(body)) : undefined;
    const req = http.request({ host: '127.0.0.1', port: dest, path, method: body ? 'POST' : 'GET', agent,
      headers: { ...(body && { 'content-type': 'application/json' }), ...headers,
        ...(data && !chunked && { 'content-length': data.length }) } }, res => {
      const chunks = [];
      res.on('data', chunk => {
        if (!chunks.length) onFirst?.();
        if (cancel) { done({ status: res.statusCode }); res.destroy(); return; }
        chunks.push(chunk);
      });
      res.on('error', fail);
      res.on('end', () => {
        const bytes = Buffer.concat(chunks);
        done({ status: res.statusCode, headers: res.headers, bytes, text: bytes.toString() });
      });
    });
    req.on('error', fail);
    if (chunked) {
      for (let at = 0; at < data.length; at += 1931) req.write(data.subarray(at, at + 1931));
      req.end();
    } else req.end(data);
  });
}

async function ready() {
  for (;;) {
    assert.ok(children.has(child), 'native buyer exited during startup');
    try { return await ask(undefined, { path: '/healthz' }); }
    catch (e) { if (e.code !== 'ECONNREFUSED') throw e; }
    await delay(10);
  }
}
assert.equal((await ready()).status, 200);
assert.equal((await ask(chat('private'), { headers: {} })).status, 403);
const catalog = await ask(undefined, { path: '/v1/models' });
const list = JSON.parse(catalog.text).data;
assert.equal(list.length, 3);
assert.equal(list[0].id, model);
assert.deepEqual(list[0].supported_protocols, protocols);
assert.equal(list[0].peers.length, 5);
assert.deepEqual(JSON.parse((await ask(undefined, { path: '/v1/models/' + encodeURIComponent(model) })).text), list[0]);
assert.equal((await ask(undefined, { path: '/v1/models/unknown' })).status, 404);
const metrics = async () => JSON.parse((await ask(undefined, { path: '/_antseed/status' })).text);
console.log('ok   native buyer authentication, health and catalog');
const first = await ask(chat('hello'));
assert.equal(first.status, 200, first.text);
assert.equal(JSON.parse(first.text).choices[0].message.content, 'You said: hello');
assert.equal(first.headers['x-antseed-peer-id'], peerId);
assert.equal((await ask({ ...chat('pinned'), model: peerId + '@' + model })).status, 200);
const policy = rule => ({ ...auth, 'x-antseed-routing-policy': Buffer.from(JSON.stringify(rule)).toString('base64url') });
assert.equal((await ask(chat('no'), { headers: policy({ allowedPeerIds: [] }) })).status, 404);
assert.equal((await ask(chat('no'), { headers: policy({ requireTee: true }) })).status, 404);
assert.equal((await ask(chat('no'), { headers: policy({ requireVerified: true }) })).status, 404);
assert.equal((await ask(chat('no'), { headers: { ...auth, 'x-antseed-routing-policy': '???' } })).status, 400);
assert.equal((await ask(chat('yes'), { headers: policy({ allowedPeerIds: [peerId] }) })).status, 200);
assert.equal((await ask(chat('no'), { headers: { ...auth, 'x-antseed-buyer-identity': 'other' } })).status, 403);
const preview = '/_antseed/route-preview';
assert.equal((await ask(undefined, { path: preview })).status, 400);
const headers = policy({ allowedPeerIds: [second.peerId] });
const plan = JSON.parse((await ask(undefined, { path: preview + '?model=' + encodeURIComponent(model), headers })).text);
assert.deepEqual(plan.candidates.filter(c => c.eligible).map(c => c.peerId), [second.peerId]);
assert.equal(plan.candidates[0].rank, 1);
assert.equal(plan.candidates[1].rank, null);
assert.equal((await ask(chat('route'), { headers })).headers['x-antseed-peer-id'], second.peerId);
assert.equal((await ask(undefined, { path: '/v1/models/' + model, headers: policy({ allowedPeerIds: [] }) })).status, 404);
const connected = await metrics();
assert.equal(connected.connectionsOpened, 2);
assert.equal(connected.peerCount, 2);
assert.equal(connected.failures, 1);
console.log('ok   encrypted response, pre-dispatch failover, pins and routing policy');
const eventText = res => res.text.split('\n').filter(s => s.startsWith('data: {'))
  .map(s => JSON.parse(s.slice(6)).choices[0].delta.content ?? '').join('');
const agent = new http.Agent({ keepAlive: true });
let connects = 0;
agent.createConnection = function (...args) { connects++; return http.Agent.prototype.createConnection.apply(this, args); };
const ids = new Set();
for (const [i, stream] of [false, true, false].entries()) {
  const headers = { ...auth, 'x-antseed-pin-peer': i === 1 ? second.peerId : peerId };
  const answer = await ask(chat('reuse ' + i, stream), { agent, headers });
  assert.equal(answer.status, 200);
  assert.equal(answer.headers['x-antseed-peer-id'], headers['x-antseed-pin-peer']);
  assert.equal(stream ? eventText(answer) : JSON.parse(answer.text).choices[0].message.content, 'You said: reuse ' + i);
  ids.add(answer.headers['x-antseed-request-id']);
}
assert.equal(ids.size, 3);
assert.equal((await ask(chat('no auth'), { agent, headers: {} })).status, 403);
assert.equal(connects, 1);
agent.destroy();
console.log('ok   new ids, pins and authentication on one client connection');
const result = await ask(chat('hello 🌎', true));
assert.equal(eventText(result), 'You said: hello 🌎');
assert.ok(result.text.endsWith('data: [DONE]\n\n'));
const simultaneous = { ...auth, 'x-antseed-pin-peer': peerId };
const many = await Promise.all(Array.from({ length: 60 }, (_, i) => ask(chat('parallel ' + i, true), { headers: simultaneous })));
for (const [i, reply] of many.entries()) assert.equal(eventText(reply), 'You said: parallel ' + i);
assert.equal((await metrics()).connectionsOpened, connected.connectionsOpened);
console.log('ok   60 simultaneous streams reuse the same link');
const { transformResponseWithOutcome } = await import(join(upstream, 'apps/cli/dist/proxy/service-api-adapter.js'));
const sellers = [peerId, messages.peerId, responses.peerId];
for (const [src, from] of protocols.entries()) for (const [dst, to] of protocols.entries()) {
  if (src === dst) continue;
  for (const [prompt, includeReasoning] of [['hello 🌏', false], ['[tools]', false], ['[calls]', false],
    ['[think]', true], ['[tools]', true], ['[calls]', true]]) for (const stream of [false, true]) {
    const tools = prompt === '[tools]' || prompt === '[calls]';
    const expected = prompt === '[calls]' ? '' : 'You said: ' + prompt;
    const body = dst === 2 ? { model, input: prompt, stream } : { ...chat(prompt, stream), max_tokens: 40 };
    body.temperature = 0.35;
    body.top_p = 0.9;
    body[dst === 1 ? 'stop_sequences' : 'stop'] = ['<end>'];
    if (includeReasoning) Object.assign(body, [{ reasoning_effort: 'medium' }, { thinking: { type: 'enabled', budget_tokens: 12 } },
      { include: ['reasoning.encrypted_content'] }][dst]);
    const response = await ask(body, { path: paths[dst], headers: { ...auth, 'x-antseed-pin-peer': sellers[src] } });
    assert.equal(response.status, 200, from + ' to ' + to + ': ' + response.text.slice(0, 200));
    assert.equal(response.headers['x-antseed-peer-id'], sellers[src]);
    if (!stream) {
      // Project the original seller reply through the pinned Antseed adapter.
      const source = await ask(src === 2 ? { model, input: prompt, stream } : chat(prompt, false),
        { path: paths[src], headers: { ...auth, 'x-antseed-pin-peer': sellers[src] } });
      const result = transformResponseWithOutcome({ requestId: 'fixture', statusCode: 200, headers: {},
        body: Buffer.from(source.text) }, { from, to, fallbackModel: model, includeReasoning });
      const want = JSON.parse(Buffer.from(result.response.body));
      const got = JSON.parse(response.text);
      for (const key of ['created', 'created_at']) {
        if (key in want) { assert.ok(Math.abs(got[key] - want[key]) <= 5); delete got[key]; delete want[key]; }
      }
      assert.deepEqual(got, want);
    } else {
      assert.match(response.headers['content-type'], /text\/event-stream/);
      const events = response.text.split('\n').filter(s => s.startsWith('data: {')).map(s => JSON.parse(s.slice(6)));
      const usage = dst === 0 ? events.at(-1).usage : dst === 1 ? events.find(e => e.type === 'message_delta').usage : events.at(-1).response.usage;
      assert.equal(usage.input_tokens ?? usage.prompt_tokens, 7);
      assert.equal(usage.output_tokens ?? usage.completion_tokens, prompt.startsWith('[') ? 3 : 4);
      const thoughts = events.map(e => dst === 0 ? e.choices[0].delta.reasoning_content : dst === 1
        ? e.delta?.thinking : e.type === 'response.reasoning_text.delta' ? e.delta : '').join('');
      const visible = includeReasoning && src !== 2;
      assert.equal(thoughts, visible ? 'fixture 🧩' : '');
      if (!visible) assert.doesNotMatch(response.text, /fixture|antseed\.reasoning/);
      if (dst === 1 && visible) {
        const blocks = events.filter(e => e.type === 'content_block_start');
        assert.deepEqual(blocks.map(e => e.index), blocks.map((_, i) => i));
        assert.equal(events.find(e => e.delta?.signature).delta.signature, 'antseed.reasoning.v1:' + model + '#chatcmpl-echo');
      }
      const delta = e => dst === 0 ? e.choices[0].delta.content : dst === 1 ? e.delta?.text : e.type === 'response.output_text.delta' ? e.delta : '';
      if (tools) {
        const args = events.flatMap(e => dst === 0 ? e.choices[0].delta.tool_calls?.map(c => c.function.arguments) ?? []
          : dst === 1 ? e.delta?.partial_json ?? [] : e.type === 'response.function_call_arguments.delta' ? [e.delta] : []);
        assert.deepEqual(args.map(s => JSON.parse(s)), [{ city: 'Zürich' }, { list: ['}', 2] }]);
      }
      assert.equal(events.map(delta).join(''), expected, from + ' to ' + to);
      if (dst === 0) assert.equal(events.at(-1).choices[0].finish_reason, tools ? 'tool_calls' : 'stop');
      if (dst === 1) assert.equal(events.at(-1).type, 'message_stop');
      if (dst === 2) {
        assert.deepEqual(events.map(e => e.sequence_number), events.map((_, i) => i));
        assert.equal(events.at(-1).response.output_text, expected);
        const output = events.at(-1).response.output;
        assert.deepEqual(events.filter(e => e.type === 'response.output_item.added').map(e => e.output_index), output.map((_, i) => i));
        if (visible) assert.equal(output[0].content[0].text, thoughts);
      }
    }
  }
  console.log('ok   JSON and fragmented stream', from, 'to', to);
}
const binary = Buffer.concat([Buffer.from([0, 255, 128, 0]), Buffer.from(second.peerId + '@echo-image'), Buffer.alloc(400000, 0xfe)]);
const form = (name, more = '') => Buffer.concat([
  Buffer.from('--item\r\nContent-Disposition: form-data; name="model"\r\n\r\n' + name + '\r\n' + more +
    '--item\r\nContent-Disposition: form-data; name="image"; filename="demo.bin"\r\nContent-Type: application/octet-stream\r\n\r\n'),
  binary, Buffer.from('\r\n--item--\r\n'),
]);
const edit = { path: '/v1/images/edits', headers: { ...auth, 'content-type': 'multipart/form-data; boundary="item"' }, chunked: true };
const image = await ask(form(second.peerId + '@echo-image'), edit);
assert.equal(image.status, 200, image.text.slice(0, 150));
assert.equal(image.bytes.compare(binary), 0);
const ambiguous = form('echo-image', '--item\r\nContent-Disposition: form-data; name="model"\r\n\r\nanother\r\n');
assert.equal((await ask(ambiguous, edit)).status, 400);
const audio = await ask({ model: 'echo-speech', input: 'test', voice: 'fixture' }, { path: '/v1/audio/speech' });
assert.equal(audio.status, 200, audio.text.slice(0, 150));
assert.equal(audio.headers['content-type'], 'audio/wav');
assert.deepEqual(audio.bytes, Buffer.from([0, 128, 240, 255, 13, 10]));
assert.equal((await ask({ service: model, messages: chat('alias').messages })).status, 200);
assert.equal((await ask({ ...chat('invalid'), service: 'other' })).status, 400);
assert.equal((await ask(Buffer.from('{"model":"echo-1","mo\\u0064el":"other"}'))).status, 400);
console.log('ok   binary multipart edit, speech, service aliases and ambiguous models');
if (process.env.UPLOAD_BENCH === '1') {
  for (const bytes of [100000, 4000000]) {
    const body = chat('a'.repeat(bytes));
    const times = [];
    for (let i = 0; i < 17; i++) {
      const start = performance.now();
      const reply = await ask(body, { headers: simultaneous });
      times.push(performance.now() - start);
      assert.equal(JSON.parse(reply.text).choices[0].message.content, bytes + ' characters');
    }
    times.sort((a, b) => a - b);
    const rss = Number(execFileSync('ps', ['-o', 'rss=', '-p', String(child.pid)], { encoding: 'utf8' }));
    console.log('upload', bytes, 'median ms', times[8].toFixed(3), 'resident KiB', rss);
  }
}
const [large, short, other] = await Promise.all([
  ask(chat('a'.repeat(800000)), { headers: simultaneous, chunked: true }),
  ask(chat('alongside'), { headers: simultaneous }),
  ask(chat('b'.repeat(975123)), { headers: simultaneous }),
]);
assert.equal(JSON.parse(large.text).choices[0].message.content, '800000 characters');
assert.equal(JSON.parse(short.text).choices[0].message.content, 'You said: alongside');
assert.equal(JSON.parse(other.text).choices[0].message.content, '975123 characters');
assert.equal((await ask(chat('wait 2', true), { cancel: true })).status, 200);
assert.equal((await ask(chat('still running'))).status, 200);
const after = await metrics();
assert.equal(after.active, 0);
assert.equal(after.cancelled, 1);
console.log('ok   split upload, cancelled stream and following request');
const failuresBefore = (await metrics()).failures;
// A provider-level 402 is sanitized by the official seller before it reaches
// the buyer. Exercise the actual peer payment response in the Blood test.
const invoice = await ask(chat('[payment required]'), { headers: { ...auth, 'x-antseed-pin-peer': messages.peerId } });
assert.equal(invoice.status, 503, invoice.text.slice(0, 150));
assert.equal(JSON.parse(invoice.text).error.code, 'upstream_unavailable');
assert.ok(!invoice.text.includes('untrusted invoice'));
await assert.rejects(ask(chat('[truncated]', true), { path: '/v1/messages', headers: simultaneous }),
  err => err.code === 'ECONNRESET');
const follow = await ask(chat('after failures'), { headers: simultaneous });
assert.equal(follow.status, 200);
const rate = await ask(chat('[rate limited]'), { headers: simultaneous });
assert.equal(rate.status, 429);
assert.equal(rate.headers['retry-after'], '37');
assert.equal((await metrics()).failures - failuresBefore, 3);
console.log('ok   provider limit, payment refusal, truncated conversion and recovery');
const kib = Number(execFileSync('ps', ['-o', 'rss=', '-p', String(child.pid)], { encoding: 'utf8' }));
console.log('native buyer resident KiB', kib);
// A second handshake to the same address can supersede its previous TCP link.
assert.equal((await ask(chat('no'), { headers: { ...auth, 'x-antseed-pin-peer': wrong } })).status, 502);
const exited = once(child, 'exit');
const draining = await ask(chat('wait 1', true), { headers, onFirst: () => child.kill() });
assert.equal(eventText(draining), 'You said: wait 1');
assert.ok(draining.text.endsWith('data: [DONE]\n\n'));
assert.deepEqual(await exited, [0, null]);
console.log('ok   clean shutdown');
seller.kill();
second.seller.kill();
messages.seller.kill();
responses.seller.kill();
