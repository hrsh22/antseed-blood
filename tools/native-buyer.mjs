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
const seller = start(process.execPath, ['tools/seller.mjs', upstream]);
const { address, peerId, model } = await new Promise((done, fail) => {
  createInterface({ input: seller.stdout }).once('line', line => done(JSON.parse(line)));
  seller.once('exit', () => fail(new Error('seller failed to start')));
});
const [{ buyer: port }] = await portPairs(1);
const services = [{ model, protocol: 'openai-chat-completions' }];
// A mismatched first peer must fail authentication before dispatch.
const wrong = randomBytes(20).toString('hex');
const settings = { buyer: { nativeSellers: [
  { address, peerId: wrong, services }, { address, peerId, services },
] } };
writeFileSync(config, JSON.stringify(settings));
const program = resolve('build/antseed');
const child = start(program, ['buyer', 'start', '--data-dir', home, '--config', config, '--port', String(port)],
  { ...env, ANTSEED_GATEWAY_CONTROL_SECRET: secret });

const auth = { 'x-antseed-gateway-auth': secret };
const chat = (content, stream = false) => ({ model, stream, messages: [{ role: 'user', content }] });
function ask(body, { path = '/v1/chat/completions', headers = auth, chunked, cancel, port: dest = port } = {}) {
  return new Promise((done, fail) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : undefined;
    const req = http.request({ host: '127.0.0.1', port: dest, path, method: body ? 'POST' : 'GET', agent: false,
      headers: { ...headers, ...(body && { 'content-type': 'application/json' }),
        ...(data && !chunked && { 'content-length': data.length }) } }, res => {
      const chunks = [];
      res.on('data', chunk => {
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
assert.equal(JSON.parse(catalog.text).data[0].id, model);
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
assert.equal((await ask(chat('no'), { headers: { ...auth, 'x-antseed-pin-peer': wrong } })).status, 502);
assert.equal((await ask(chat('yes'), { headers: policy({ allowedPeerIds: [peerId] }) })).status, 200);
assert.equal((await ask(chat('no'), { headers: { ...auth, 'x-antseed-buyer-identity': 'other' } })).status, 403);
console.log('ok   encrypted response, pre-dispatch failover, pins and routing policy');
const eventText = res => res.text.split('\n').filter(s => s.startsWith('data: {'))
  .map(s => JSON.parse(s.slice(6)).choices[0].delta.content ?? '').join('');
const result = await ask(chat('hello 🌎', true));
assert.equal(eventText(result), 'You said: hello 🌎');
assert.ok(result.text.endsWith('data: [DONE]\n\n'));
const simultaneous = { ...auth, 'x-antseed-pin-peer': peerId };
const many = await Promise.all(Array.from({ length: 60 }, (_, i) => ask(chat('parallel ' + i, true), { headers: simultaneous })));
for (const [i, reply] of many.entries()) assert.equal(eventText(reply), 'You said: parallel ' + i);
console.log('ok   60 simultaneous streams');
const large = await ask(chat('a'.repeat(800000)), { chunked: true });
assert.equal(JSON.parse(large.text).choices[0].message.content, '800000 characters');
assert.equal((await ask(chat('wait 2', true), { cancel: true })).status, 200);
assert.equal((await ask(chat('still running'))).status, 200);
console.log('ok   split upload, cancelled stream and following request');
const kib = Number(execFileSync('ps', ['-o', 'rss=', '-p', String(child.pid)], { encoding: 'utf8' }));
console.log('native buyer resident KiB', kib);
const exited = once(child, 'exit');
child.kill();
assert.deepEqual(await exited, [0, null]);
console.log('ok   clean shutdown');
seller.kill();
