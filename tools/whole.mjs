#!/usr/bin/env node
// Runs the whole chain on this machine: a client, this gateway, Antseed's real buyer, and an official seller
// with a fake model. Everything has a home and a wallet of its own, made for this run, and the buyer knows
// neither the public network nor a real blockchain. On a Mac, the official programs can't reach the internet
// at all.
//
//   node tools/whole.mjs <antseed checkout, built> [build/gateway]
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

const [upstreamArg, program = 'build/gateway'] = process.argv.slice(2);
if (!upstreamArg) {
  console.error('usage: node tools/whole.mjs <antseed checkout, built> [build/gateway]');
  process.exit(2);
}
const upstream = resolve(upstreamArg);
const cli = join(upstream, 'apps/cli/dist/cli/index.js');
const root = mkdtempSync(join(tmpdir(), 'antseed-blood-whole-'));
const home = join(root, 'home');
const data = join(home, 'data');
const logFile = join(root, 'log');
const children = [];

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
/** Everything that runs on this test's data folder. */
const running = () => execFileSync('/bin/ps', ['-axo', 'pid=,rss=,args=']).toString().split('\n').filter((line) => line.includes(data)).map((line) => {
  const [pid, rss, ...args] = line.trim().split(/\s+/);
  return { pid: Number(pid), mib: Math.round(rss / 1024), what: args.includes('buyer') ? 'buyer' : args.includes('gateway') ? "Antseed's gateway" : 'this gateway' };
});
process.on('exit', () => {
  for (const child of children) child.kill('SIGKILL');
  for (const { pid } of running()) { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }
  rmSync(root, { recursive: true, force: true });
});
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(1));

const freePort = () => new Promise((done) => {
  const server = net.createServer().listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => done(port)); });
});

// --- the official programs ---

const offline = join(root, 'offline.sb');
writeFileSync(offline, '(version 1)\n(allow default)\n(deny network-outbound)\n(allow network-outbound (remote ip "localhost:*"))\n');
const node = process.platform === 'darwin' ? ['/usr/bin/sandbox-exec', '-f', offline, process.execPath] : [process.execPath];

mkdirSync(join(root, 'seller'));
const seller = spawn(node[0], [...node.slice(1), fileURLToPath(new URL('seller.mjs', import.meta.url)), upstream],
  { env: { PATH: process.env.PATH, HOME: join(root, 'seller') }, stdio: ['ignore', 'pipe', 'ignore'] });
children.push(seller);
const { dhtPort, peerId, model } = await new Promise((done, fail) => {
  createInterface({ input: seller.stdout }).once('line', (line) => done(JSON.parse(line)));
  seller.once('exit', () => fail(new Error('the seller did not start')));
});

const plugins = join(home, '.antseed/plugins');
mkdirSync(join(plugins, 'node_modules/@antseed'), { recursive: true });
symlinkSync(join(upstream, 'plugins/router-local'), join(plugins, 'node_modules/@antseed/router-local'));
writeFileSync(join(plugins, 'package.json'), '{"private":true,"dependencies":{"@antseed/router-local":"*"}}');
const config = join(home, 'config.json');
writeFileSync(config, JSON.stringify({
  network: { noOfficialBootstrap: true, bootstrapNodes: [`127.0.0.1:${dhtPort}`], bindHost: '127.0.0.1', natTraversal: false, allowPrivateIPs: true, dhtPort: 0, signalingPort: 0 },
  payments: { crypto: { chainId: 'base-local', rpcUrl: 'http://127.0.0.1:1' } },
}));
const antseed = join(root, 'antseed');
writeFileSync(antseed, `#!/bin/sh\nexec ${[...node, cli].map((part) => `"${part}"`).join(' ')} "$@"\n`);
chmodSync(antseed, 0o755);

const { GatewayStore } = await import(pathToFileURL(join(upstream, 'apps/cli/dist/gateway/store.js')).href);
const store = new GatewayStore(data);
const noCaps = { daily: null, weekly: null, monthly: null, total: null };
const open = store.createKey({ label: 'open', limits: noCaps, expiresAt: null }).secret;
const capped = store.createKey({ label: 'capped', limits: { ...noCaps, daily: 90_000_000 }, expiresAt: null }).secret;
store.close();

// --- this gateway ---

const port = await freePort();
const log = openSync(logFile, 'a');
const gateway = spawn(resolve(program), ['--data-dir', data, '--config', config, '--antseed', antseed, '--port', String(port), '--buyer-port', String(await freePort())], {
  env: { PATH: process.env.PATH, HOME: home, ANTSEED_SKIP_PLUGIN_UPDATE_CHECK: '1', ANTSEED_NO_UPDATE_CHECK: '1', ANTSEED_TELEMETRY: '0', DO_NOT_TRACK: '1' },
  stdio: ['ignore', log, log],
});
children.push(gateway);
let ended = null;
gateway.on('exit', (code, signal) => { ended = code ?? signal; });

function ask({ path = '/v1/chat/completions', method = 'POST', key = open, body, leaveAfter }) {
  return new Promise((done) => {
    const text = body === undefined ? undefined : JSON.stringify(body);
    const sized = text === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) };
    const req = http.request({ host: '127.0.0.1', port, path, method, agent: false, headers: { authorization: `Bearer ${key}`, 'x-antseed-pin-peer': peerId, ...sized } }, (res) => {
      let answer = '';
      res.on('data', (chunk) => {
        answer += chunk;
        if (leaveAfter !== undefined && answer.length > leaveAfter) { req.destroy(); done({ status: 'left' }); }
      });
      res.on('end', () => done({ status: res.statusCode, answer }));
      res.on('error', () => done({ status: 'broken' }));
    });
    req.on('error', (error) => done({ status: error.code }));
    req.end(text);
  });
}
const chat = (content, stream = false) => ({ model, stream, messages: [{ role: 'user', content }] });
/** Asks until the buyer is there. */
async function askPatiently(request) {
  let answer;
  for (let i = 0; i < 100 && ended === null; i++) {
    answer = await ask(request);
    if (answer.status === 200) break;
    await sleep(300);
  }
  return answer;
}

let failed = 0;
function check(name, good, got) {
  console.log(`${good ? 'ok  ' : 'FAIL'} ${name}`);
  if (good) return;
  failed += 1;
  console.log(JSON.stringify(got)?.slice(0, 600));
}

// --- the checks ---

let a = await askPatiently({ body: chat('hello there') });
check('the buyer starts and answers', a?.status === 200 && a.answer.includes('hello there'), a);
if (failed > 0) { console.log(readFileSync(logFile, 'utf8').slice(-3_000)); process.exit(1); }
a = await ask({ body: chat('stream this please', true) });
check('a streamed answer', a.status === 200 && a.answer.includes('please') && a.answer.includes('[DONE]'), a);
a = await ask({ key: capped, body: chat('with a cap') });
check('a key with a spending cap', a.status === 200, a);
a = await ask({ method: 'GET', path: '/v1/models' });
check('the list of models', a.status === 200, a);
a = await ask({ method: 'GET', path: '/v1/key' });
check("the key's page, from Antseed's own gateway", a.status === 200, a);
a = await ask({ key: 'nope', body: chat('hello') });
check('a wrong key is refused', a.status === 401, a);

const long = chat(`long ${'word '.repeat(150)}`, true);
await ask({ body: long, leaveAfter: 3_000 });
await sleep(100);
a = await ask({ body: long });
check('an answer that was dropped is picked up again', a.status === 200 && a.answer.includes('[DONE]') && readFileSync(logFile, 'utf8').includes('resumed a dropped stream'), a);

const many = await Promise.all(Array.from({ length: 60 }, (_, i) => ask({ body: chat(`number ${i} of many`, i % 2 === 0) })));
check('60 at once, each with its own answer', many.every((one, i) => one.status === 200 && one.answer.includes(`${i} `)), many.find((one) => one.status !== 200));
console.log(`     memory: ${running().map(({ what, mib }) => `${what} ${mib} MiB`).join(', ')}`);

const before = running().find(({ what }) => what === 'buyer').pid;
process.kill(before, 'SIGKILL');
await sleep(100);
a = await askPatiently({ body: chat('after a crash') });
check('a buyer that crashed is started again', a.status === 200 && running().find(({ what }) => what === 'buyer')?.pid !== before, a);

gateway.kill('SIGTERM');
for (let i = 0; i < 1_200 && ended === null; i++) await sleep(50);
await sleep(200);
check('everything stops', ended === 0 && running().length === 0, { ended, left: running() });
const db = new DatabaseSync(join(data, 'gateway/gateway.db'), { readOnly: true });
const unfinished = db.prepare('SELECT COUNT(*) AS n FROM gateway_requests WHERE finished_at IS NULL').get().n;
check('every request is finished in the log', unfinished === 0, unfinished);
db.close();
console.log(failed === 0 ? 'all good' : `${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
