#!/usr/bin/env node
// Runs the whole chain on this machine: a client, this gateway, Antseed's real buyer, and an official seller
// with a fake model. Everything has a home and a wallet of its own, made for this run, and the buyer knows
// neither the public network nor a real blockchain. On a Mac, the official programs can't reach the internet
// at all.
//
//   node tools/whole.mjs <antseed checkout, built> [build/gateway]
//   Set EXPECT_KEY_READS=1 with the local buyer extension to require both
//   key reads to work without the full gateway.
//   COUNT_BENCH=1 times the free preflight and a preflight followed by a chat.
//   COMPARE_REPORT_HELPER=1 repeats the console polls through the helper.
import { once } from 'node:events';
import { isDeepStrictEqual } from 'node:util';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { portPairs } from './ports.mjs';

const [upstreamArg, program = 'build/gateway'] = process.argv.slice(2);
if (!upstreamArg) {
  console.error('usage: node tools/whole.mjs <antseed checkout, built> [build/gateway]');
  process.exit(2);
}
const upstream = resolve(upstreamArg);
const nativeBuyer = process.env.BLOOD_NATIVE_BUYER && resolve(process.env.BLOOD_NATIVE_BUYER);
const browse = process.env.BLOOD_NETWORK_SERVICES === '1';
const discovery = process.env.BLOOD_DISCOVERY && resolve(process.env.BLOOD_DISCOVERY);
const dual = process.env.BLOOD_ACCOUNT_BUYER === '1';
const mixed = discovery && dual;
if (dual && !nativeBuyer) throw Error('BLOOD_ACCOUNT_BUYER requires the native buyer');
const freeRun = !dual && (!!nativeBuyer || process.env.FREE_BENCH === '1');
const cli = process.env.BLOOD_BUYER_CLI ? resolve(process.env.BLOOD_BUYER_CLI) : join(upstream, 'apps/cli/dist/cli/index.js');
const root = mkdtempSync(join(tmpdir(), 'antseed-blood-whole-'));
const home = join(root, 'home');
const data = join(home, 'data');
const logFile = join(root, 'log');
const children = [];

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
/** Everything that runs on this test's data folder. */
const running = () => execFileSync('/bin/ps', ['-axo', 'pid=,rss=,args=']).toString().split('\n').filter((line) => line.includes(data)).map((line) => {
  const [pid, rss, ...args] = line.trim().split(/\s+/);
  return { pid: Number(pid), mib: Math.round(rss / 1024), what: args.includes('buyer') ? (dual && args.includes(nativeBuyer) ? 'free buyer' : 'buyer') : args.includes('gateway') ? "Antseed's gateway" : 'this gateway' };
});
process.on('exit', () => {
  for (const child of children) child.kill('SIGKILL');
  for (const { pid } of running()) { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }
  rmSync(root, { recursive: true, force: true });
});
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(1));

// --- the official programs ---

const offline = join(root, 'offline.sb');
writeFileSync(offline, '(version 1)\n(allow default)\n(deny network-outbound)\n(allow network-outbound (remote ip "localhost:*"))\n');
// Sandbox the whole process tree so --antseed can point at the real CLI.
const sandbox = process.platform === 'darwin' ? ['/usr/bin/sandbox-exec', '-f', offline] : [];
const node = [...sandbox, process.execPath];

mkdirSync(join(root, 'seller'));
const seller = spawn(node[0], [...node.slice(1), fileURLToPath(new URL('seller.mjs', import.meta.url)), upstream,
  ...(discovery ? ['openai-chat-completions', '--zero-price'] : []), ...(mixed ? ['--mixed-prices'] : [])],
  { env: { PATH: process.env.PATH, HOME: join(root, 'seller') }, stdio: ['ignore', 'pipe', 'ignore', ...(discovery ? ['ipc'] : [])] });
children.push(seller);
const { address, dhtPort, peerId, model } = await new Promise((done, fail) => {
  createInterface({ input: seller.stdout }).once('line', (line) => done(JSON.parse(line)));
  seller.once('exit', () => fail(new Error('the seller did not start')));
});

const plugins = join(home, '.antseed/plugins');
mkdirSync(join(plugins, 'node_modules/@antseed'), { recursive: true });
symlinkSync(join(upstream, 'plugins/router-local'), join(plugins, 'node_modules/@antseed/router-local'));
writeFileSync(join(plugins, 'package.json'), '{"private":true,"dependencies":{"@antseed/router-local":"*"}}');
const config = join(home, 'config.json');
const services = [model, ...(mixed ? ['echo-priced'] : [])].map(model => ({ model, protocol: 'openai-chat-completions' }));
writeFileSync(config, JSON.stringify({
  ...(nativeBuyer && { buyer: browse ? { nativeNetworkServices: services } : { nativeSellers: [{ address: discovery ? 'discover' : address, peerId, services }] } }),
  network: { noOfficialBootstrap: true, bootstrapNodes: [`127.0.0.1:${dhtPort}`], bindHost: '127.0.0.1', natTraversal: false, allowPrivateIPs: true, dhtPort: 0, signalingPort: 0 },
  payments: { crypto: { chainId: 'base-local', rpcUrl: 'http://127.0.0.1:1' } },
}));

const { GatewayStore } = await import(pathToFileURL(join(upstream, 'apps/cli/dist/gateway/store.js')).href);
const store = new GatewayStore(data);
const noCaps = { daily: null, weekly: null, monthly: null, total: null };
const { secret: open, key: openKey } = store.createKey({ label: 'open', limits: noCaps, expiresAt: null });
const zero = nativeBuyer && store.createKey({ label: 'free only', limits: { ...noCaps, daily: 0 }, expiresAt: null }).secret;
const capped = store.createKey({ label: 'capped', limits: { ...noCaps, daily: 90_000_000 }, expiresAt: null }).secret;
const { AuthDb } = await import(pathToFileURL(join(upstream, 'apps/cli/dist/gateway/auth/db.js')).href);
const auth = new AuthDb(store.database, Date.now);
const session = who => 'antseed_console=' + auth.createSession(who, { userAgent: null, ip: null });
const cookie = session({ kind: 'key', keyId: openKey.id });
const ownerCookie = session({ kind: 'member', memberId: store.createOwner({ label: 'Test owner', email: null }).id });
store.close();

// --- this gateway ---

const retail = http.createServer((_req, res) => {
  res.end(JSON.stringify({ data: [{ id: model, pricing: { prompt: '0.00001', completion: '0.00002' } }] }));
});
await new Promise(done => retail.listen(0, '127.0.0.1', done));
const [{ port, buyer }, account] = await portPairs(dual ? 2 : 1);
const log = openSync(logFile, 'a');
const binary = [...sandbox, resolve(program)];
const gateway = spawn(binary[0], [...binary.slice(1), ...(nativeBuyer ? ['--native-buyer', nativeBuyer] : []),
  ...(dual ? ['--with-account-buyer', String(account.buyer)] : []),
  ...(discovery ? ['--native-discovery', discovery] : []), '--data-dir', data, '--config', config, '--antseed', cli, '--port', String(port), '--buyer-port', String(buyer)], {
  env: { PATH: process.env.PATH, HOME: home, ANTSEED_SKIP_PLUGIN_UPDATE_CHECK: '1', ANTSEED_NO_UPDATE_CHECK: '1', ANTSEED_TELEMETRY: '0', DO_NOT_TRACK: '1',
    ANTSEED_COMPARABLE_PRICES_URL: `http://127.0.0.1:${retail.address().port}/models` },
  stdio: ['ignore', log, log],
});
children.push(gateway);
let ended = null;
gateway.on('exit', (code, signal) => { ended = code ?? signal; });

function ask({ path = '/v1/chat/completions', method = 'POST', key = open, body, leaveAfter, headers }) {
  return new Promise((done) => {
    const text = body === undefined ? undefined : JSON.stringify(body);
    const sized = text === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) };
    const req = http.request({ host: '127.0.0.1', port, path, method, agent: false, headers: headers ?? { authorization: `Bearer ${key}`, 'x-antseed-pin-peer': peerId, ...sized } }, (res) => {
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
    if (answer.status === 200 || readFileSync(logFile, 'utf8').includes('not restarting it')) break;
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
check('the buyer starts and answers', a?.status === 200 && JSON.parse(a.answer).choices[0].message.content === 'You said: hello there', a);
if (failed > 0) { console.log(readFileSync(logFile, 'utf8').slice(-3_000)); process.exit(1); }
a = await ask({ body: chat('stream this please', true) });
check('a streamed answer', a.status === 200 && a.answer.includes('please') && a.answer.includes('[DONE]'), a);
a = await ask({ key: capped, body: chat('with a cap') });
check('a key with a spending cap', a.status === 200, a);
a = await ask({ method: 'GET', path: '/v1/models' });
check('the list of models', a.status === 200, a);
const [status, branding, update] = await Promise.all([
  ask({ method: 'GET', path: '/console/api/status', headers: { cookie } }),
  ask({ method: 'GET', path: '/console/api/branding', headers: {} }),
  ask({ method: 'GET', path: '/console/api/update', headers: { cookie: ownerCookie } }),
]);
const live = status.status === 200 && JSON.parse(status.answer);
check('real buyer is reachable without disclosing the bind address to a key',
  live?.buyer?.reachable && live.buyer.uptimeMs > 0 && live.exposure.listenHost === null, status);
check('public branding and owner update information', branding.status === 200 && update.status === 200 &&
  JSON.parse(update.answer).checksDisabled === true, { branding, update });
check('all three console polls leave the helper asleep', !readFileSync(logFile, 'utf8').includes('helper started'), running());
if (freeRun) {
  // Free-only runs deliberately have no account, wallet or retail price service.
  // Only a configured catalog guarantees an entry. A pinned request may precede discovery.
  if (nativeBuyer) check('configured free seller lists the selected model', JSON.parse(a.answer).data.some(m => m.id === model), a);
  check('one gateway and one buyer', running().length === 2, running());
} else {
  a = await ask({ method: 'GET', path: '/v1/key?fresh=1' });
  const info = a.status === 200 && JSON.parse(a.answer).data;
  check('key status includes usage from this key only', info?.label === 'open' && info.usage.requests === 2 && info.buyer_address, a);
  a = await ask({ method: 'GET', path: '/v1/key/savings' });
  const savings = a.status === 200 && JSON.parse(a.answer).data;
  check('key savings at the local retail price', savings?.matched_requests === 2 && savings.saved_usd > 0 && savings.paid_usd === 0, a);
  const repeated = await Promise.all(Array.from({ length: 20 }, (_, i) => ask({ method: 'GET', path: i % 2 ? '/v1/key' : '/v1/key/savings' })));
  check('concurrent key reads agree', repeated.every((r, i) => {
    if (r.status !== 200) return false;
    const data = JSON.parse(r.answer).data;
    return i % 2 ? data?.usage.requests === 2 : data?.matched_requests === 2;
  }), repeated.find(r => r.status !== 200));
  if (process.env.EXPECT_KEY_READS === '1') check('key reads leave the helper asleep', !readFileSync(logFile, 'utf8').includes('helper started'), running());
  console.log(`     memory after key reads: ${running().map(({ what, mib }) => `${what} ${mib} MiB`).join(', ')}`);
}
if (zero) {
  const allowed = await askPatiently({ key: zero, body: chat('free route') });
  check('a zero-spend key uses the same socket as its free-only capability check',
    allowed.status === 200 && allowed.answer.includes('You said: free route'), allowed);
  const visible = await ask({ key: zero, method: 'GET', path: '/v1/models' });
  check('a zero-spend key sees its free model', visible.status === 200 && JSON.parse(visible.answer).data.some(m => m.id === model), visible);
  if (dual) {
    const secret = readFileSync(join(data, 'gateway/buyer-control.secret'), 'utf8').trim();
    const resp = await fetch('http://127.0.0.1:' + buyer + '/_antseed/status', { headers: { 'x-antseed-gateway-auth': secret } });
    const metrics = await resp.json();
    check('only the zero-spend chat reached Blood', metrics.completed === 1, metrics);
    if (mixed) {
      // Both ids are configured on the same authenticated peer. Only the SDK's
      // signed service prices distinguish the free and priced models.
      const priced = { ...chat('metered'), model: 'echo-priced' };
      const { HttpMetadataResolver } = await import(pathToFileURL(join(upstream, 'packages/node/dist/discovery/index.js')).href);
      const resolver = new HttpMetadataResolver({ allowPrivateAddresses: true });
      const offer = await resolver.resolve({ host: '127.0.0.1', port: Number(address.split(':')[1]) });
      const advertised = offer?.providers.find(p => p.services.includes(priced.model));
      const rates = advertised?.servicePricing?.[priced.model];
      check('same peer advertises free defaults and a specific nonzero price',
        offer?.peerId === peerId && advertised?.defaultPricing.inputUsdPerMillion === 0 &&
        rates?.inputUsdPerMillion === 1 && rates.outputUsdPerMillion === 2, rates);
      const paid = await ask({ key: capped, body: priced });
      check('account buyer serves the model advertised at a nonzero rate',
        paid.status === 200 && JSON.parse(paid.answer).model === priced.model, paid);
      const refused = await ask({ key: zero, body: priced });
      check('zero-spend key cannot list or request the priced model',
        !JSON.parse(visible.answer).data.some(m => m.id === priced.model) && refused.status === 404 && refused.answer.includes('model_not_found'), refused);
      const current = await fetch('http://127.0.0.1:' + buyer + '/_antseed/status', { headers: { 'x-antseed-gateway-auth': secret } });
      check('neither priced request reached the free seller connection', (await current.json()).completed === metrics.completed);
    }
    const missing = await ask({ key: zero, body: { ...chat('never retry on the account buyer'), model: 'not-in-catalog' } });
    check('an absent free model fails on the native route', missing.status === 404 && missing.answer.includes('model_not_found'), missing);
  }
}
const lists = await Promise.all(Array.from({ length: 20 }, () => ask({ method: 'GET', path: '/v1/models' })));
check('concurrent model lists from the buyer', lists.every(r => r.status === 200 && Array.isArray(JSON.parse(r.answer).data)), lists[0]);
const reportEnd = Date.now() + 1;
const pollReports = to => Promise.all(Array.from({ length: 20 }, (_, i) => ask({
  method: 'GET', path: (i % 2 ? '/console/api/requests?limit=50' : '/console/api/usage?groupBy=key') + '&to=' + to, headers: { cookie },
})));
const reports = await pollReports(reportEnd);
check('console polls agree on this key and exclude the capped key', reports.every((r, i) => {
  if (r.status !== 200) return false;
  const data = JSON.parse(r.answer);
  if (i % 2) return data.requests.length >= 23 && data.requests.every(row => row.keyId === openKey.id);
  return data.groups.length === 1 && data.groups[0].group === openKey.id && data.totals.requests >= 23;
}), reports.find(r => r.status !== 200) ?? reports[0]);
if (process.env.EXPECT_KEY_READS === '1') check('lists and reports leave the helper asleep', !readFileSync(logFile, 'utf8').includes('helper started'), running());
console.log(`     memory after model lists and console polls: ${running().map(({ what, mib }) => `${what} ${mib} MiB`).join(', ')}`);
if (process.env.COMPARE_REPORT_HELPER === '1') {
  // Both timestamps identify the same millisecond. ISO parsing goes through Antseed.
  const delegated = await pollReports(new Date(reportEnd).toISOString());
  check('same 20 reports via the helper', running().some(p => p.what === "Antseed's gateway") &&
    delegated.every((r, i) => r.status === 200 && isDeepStrictEqual(JSON.parse(r.answer), JSON.parse(reports[i].answer))), delegated[0]);
  console.log(`     memory with the helper: ${running().map(({ what, mib }) => `${what} ${mib} MiB`).join(', ')}`);
}
const { estimateAnthropicPromptTokens } = await import(pathToFileURL(join(upstream, 'apps/cli/dist/proxy/count-tokens.js')).href);
const count = (body) => ask({ path: '/v1/messages/count_tokens', body });
const expectedCount = (body) => JSON.stringify({ input_tokens: estimateAnthropicPromptTokens(Buffer.from(JSON.stringify(body))) });
const prompt = { ...chat('repeat this 🔥'), system: 'Привет! 漢字', tools: [{ name: 'find', input_schema: { type: 'object' } }] };
const counted = await count(prompt);
check('free preflight matches Antseed', counted.status === 200 && counted.answer === expectedCount(prompt), counted);
if (process.env.COUNT_BENCH === '1') {
  for (const [label, body, turn] of [
    ['500 bytes', chat('test '.repeat(100))],
    ['100 kB', chat('test '.repeat(20_000))],
    ['1,000 turns', { model, messages: Array.from({ length: 1_000 }, () => ({ role: 'user', content: 'one more question' })) }],
    ['preflight + 100 kB chat', chat('test '.repeat(20_000)), true],
  ]) {
    const expected = expectedCount(body);
    const times = [];
    for (let i = 0; i < 36; i++) {
      const start = performance.now();
      const answer = await count(body);
      if (answer.status !== 200 || answer.answer !== expected) throw new Error('wrong preflight for ' + label);
      if (turn && (await ask({ body })).status !== 200) throw new Error('chat failed');
      if (i >= 5) times.push(performance.now() - start);
    }
    times.sort((a, b) => a - b);
    console.log(`     ${label} (31 samples) p50 ${times[15].toFixed(3)} ms, p95 ${times[29].toFixed(3)} ms`);
  }
}
retail.close();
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
if (discovery && !dual) {
  // Wait for the seller's signed change and the corresponding buyer snapshot.
  // The stream is deliberately held by the provider through the withdrawal.
  const secret = readFileSync(join(data, 'gateway/buyer-control.secret'), 'utf8').trim();
  const readStatus = async () => {
    const res = await fetch('http://127.0.0.1:' + buyer + '/_antseed/status', { headers: { 'x-antseed-gateway-auth': secret } });
    return res.json();
  };
  async function announce(change) {
    const ready = once(seller, 'message');
    seller.send(change);
    if ((await ready)[0] !== change) throw Error('unexpected seller response');
    const beforeRefresh = (await readStatus()).discoveryGeneration;
    process.kill(before, 'SIGHUP');
    while ((await readStatus()).discoveryGeneration === beforeRefresh) {
      const log = readFileSync(logFile, 'utf8');
      if (/discovery refresh failed|could not (start|read) discovery/.test(log)) throw Error('discovery failed during ' + change);
      await sleep(50);
    }
  }
  const holding = once(seller, 'message');
  const inFlight = ask({ body: chat('[hold]', true) });
  const event = await Promise.race([holding, inFlight.then(reply => ['early response ' + reply.status])]);
  if (event[0] !== 'holding') throw Error('seller did not pause, got ' + event[0]);
  await announce('withdraw');
  const denied = await ask({ body: chat('unavailable') });
  check('withdrawn signed offer stops new dispatch', denied.status === 404, denied);
  seller.send('release');
  const finished = await inFlight;
  check('in-flight answer survives withdrawal', finished.status === 200 && finished.answer.includes('[DONE]'), finished);
  await announce('restore');
  const restored = await ask({ body: chat('back') });
  check('signed offer returns without restarting the buyer', restored.status === 200 && restored.answer.includes('You said: back'), restored);
}
process.kill(before, 'SIGKILL');
await sleep(100);
if (dual) {
  const independent = await ask({ key: zero, body: chat('free stays up') });
  check('the free buyer is independent of account restarts', independent.status === 200 && independent.answer.includes('free stays up'), independent);
}
a = await askPatiently({ body: chat('after a crash') });
check('a buyer that crashed is started again', a.status === 200 && running().find(({ what }) => what === 'buyer')?.pid !== before, a);

if (dual) {
  const free = running().find(({ what }) => what === 'free buyer');
  if (!free) throw Error('free buyer missing');
  process.kill(free.pid, 'SIGKILL');
  await sleep(100);
  a = await ask({ key: zero, body: chat('no fallback') });
  check('free traffic stays closed during a native outage', a.status === 503 && a.answer.includes('buyer_upgrade_required'), a);
  a = await ask({ body: chat('account stays up') });
  check('the account buyer is independent of native restarts', a.status === 200 && a.answer.includes('account stays up'), a);
  a = await askPatiently({ key: zero, body: chat('native restart') });
  check('the native buyer also restarts', a.status === 200 && a.answer.includes('native restart'), a);
}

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
