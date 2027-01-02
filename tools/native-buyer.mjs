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
function fixture() {
  const seller = start(process.execPath, ['tools/seller.mjs', upstream]);
  return new Promise((done, fail) => {
    createInterface({ input: seller.stdout }).once('line', line => done({ ...JSON.parse(line), seller }));
    seller.once('exit', () => fail(new Error('seller failed to start')));
  });
}
const [{ address, peerId, model, seller }, second] = await Promise.all([fixture(), fixture()]);
const [{ buyer: port }] = await portPairs(1);
const services = [{ model, protocol: 'openai-chat-completions' }];
// A mismatched first peer must fail authentication before dispatch.
const wrong = randomBytes(20).toString('hex');
const settings = { buyer: { nativeSellers: [
  { address, peerId: wrong, services }, { address, peerId, services },
  { address: second.address, peerId: second.peerId, services },
] } };
writeFileSync(config, JSON.stringify(settings));
const program = resolve(process.env.BLOOD_NATIVE_BUYER || 'build/antseed');
const child = start(program, ['buyer', 'start', '--data-dir', home, '--config', config, '--port', String(port)],
  { ...env, ANTSEED_GATEWAY_CONTROL_SECRET: secret });

const auth = { 'x-antseed-gateway-auth': secret };
const chat = (content, stream = false) => ({ model, stream, messages: [{ role: 'user', content }] });
function ask(body, { path = '/v1/chat/completions', headers = auth, chunked, cancel, onFirst, port: dest = port } = {}) {
  return new Promise((done, fail) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : undefined;
    const req = http.request({ host: '127.0.0.1', port: dest, path, method: body ? 'POST' : 'GET', agent: false,
      headers: { ...headers, ...(body && { 'content-type': 'application/json' }),
        ...(data && !chunked && { 'content-length': data.length }) } }, res => {
      const chunks = [];
      res.on('data', chunk => {
        if (!chunks.length) onFirst?.();
        if (cancel) { done({ status: res.statusCode }); res.destroy(); return; }
        chunks.push(chunk);
      });
      res.on('error', fail);
      res.on('end', () => done({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString() }));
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
assert.equal(list.length, 1);
assert.equal(list[0].id, model);
assert.deepEqual(list[0].supported_protocols, [services[0].protocol]);
assert.equal(list[0].peers.length, 3);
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
const result = await ask(chat('hello 🌎', true));
assert.equal(eventText(result), 'You said: hello 🌎');
assert.ok(result.text.endsWith('data: [DONE]\n\n'));
const simultaneous = { ...auth, 'x-antseed-pin-peer': peerId };
const many = await Promise.all(Array.from({ length: 60 }, (_, i) => ask(chat('parallel ' + i, true), { headers: simultaneous })));
for (const [i, reply] of many.entries()) assert.equal(eventText(reply), 'You said: parallel ' + i);
assert.equal((await metrics()).connectionsOpened, connected.connectionsOpened);
console.log('ok   60 simultaneous streams reuse the same link');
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
