#!/usr/bin/env node
// Runs Antseed's own gateway and this one side by side, sends both the same requests, and compares what
// clients get, what the buyer gets, and what ends up in the database. The buyer is a fake one, so nothing
// is bought. Both run in a home of their own and never touch ~/.antseed.
//
//   node tools/compare.mjs <antseed checkout, built> [build/gateway] [only this group or case]
//   Use "prompts" to time fully verified fixed-size uploads to the loopback buyer.
//   Use "uploads" as the last argument to check memory with a slow buyer.
//   Use "streams" to verify and time concurrent streaming clients on loopback.
//   Use "reports" to measure console reads on a large, shared request log.
//   Use "startup" to compare the first console HTML request and the next one.
//   Use "idle" to leave the signed-in console open in Chrome for 15 minutes.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, createWriteStream, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { pins } from './upstream.mjs';
import { portPairs } from './ports.mjs';

const [upstreamArg, program = 'build/gateway', only] = process.argv.slice(2);
if (!upstreamArg) {
  console.error('usage: node tools/compare.mjs <antseed checkout, built> [build/gateway] [only this group or case]');
  process.exit(2);
}
const upstream = resolve(upstreamArg);
const root = mkdtempSync(join(tmpdir(), 'antseed-blood-compare-'));
const keep = process.env.KEEP === '1';
const children = [];
process.on('exit', () => {
  for (const child of children) { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ } }
  if (keep) console.log(`kept ${root}`); else rmSync(root, { recursive: true, force: true });
});
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(1));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, ms, what) {
  const end = Date.now() + ms;
  for (;;) {
    const found = await check();
    if (found) return found;
    if (Date.now() > end) throw new Error(`waited too long for ${what}`);
    await sleep(20);
  }
}

// --- the fake buyer ---

const SSE = ['data: {"id":"1","choices":[{"delta":{"content":"Hel"}}]}\n\n', 'data: {"id":"1","choices":[{"delta":{"content":"lo"}}]}\n\n',
  'data: {"id":"1","choices":[],"usage":{"prompt_tokens":120,"completion_tokens":40,"prompt_tokens_details":{"cached_tokens":20}}}\n\n', 'data: [DONE]\n\n'];
const SELLER = 'a'.repeat(40);
const ROUTER = 'B'.repeat(40);
const MODELS = { object: 'list', data: [{ id: 'model-a', object: 'model' }, { id: 'model-b', object: 'model', aliases: ['model-b-latest'] }, { id: 'clip-1', object: 'model', type: 'video' }] };
const CREDITS = { error: { type: 'api_error', code: 'antseed_buyer_fault', message: 'You are out of Antseed credits for this request.', param: 'insufficient_deposits' } };
const selection = Buffer.from(JSON.stringify({
  expectedCostUsd: 0.001, expectedPriceUsd: 1.5, expectedSeconds: 2, successRate: 0.99, observations: 12, record: 'model', firstTokenMs: 300, tokensPerSecond: 50,
  lastSuccessAt: 1, lastFailureAt: null, lastFailureReason: null, failing: false, coolingDown: false, stale: false, ordering: 'expected-cost', sharesTraffic: true, trafficShare: 0.5,
  poolSize: 3, channel: 'open', inFlight: 1, maxConcurrency: 4, routeChainPosition: null, rank: 1, of: 3, attempt: 1, pick: 'best',
})).toString('base64url');

/** What the buyer answers, chosen by the client's `x-test` header, which both gateways pass on. */
const ANSWERS = {
  plain: (res) => json(res, 200, { id: 'x', choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } }),
  anthropic: (res) => json(res, 200, { id: 'x', type: 'message', usage: { input_tokens: 7, cache_read_input_tokens: 3, output_tokens: 9 } }),
  async sse(res) {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'x-antseed-first-token-ms': '12.7', ...served });
    for (const part of SSE) { res.write(part); await sleep(5); }
    res.end();
  },
  sizedBinary(res) {
    const bytes = Buffer.alloc(2 * 1024 * 1024 + 17);
    for (let i = 0; i < bytes.length; i++) bytes[i] = i * 71 + (i >>> 16);
    res.writeEarlyHints({ link: '</style.css>; rel=preload; as=style' });
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': bytes.length, ...served });
    res.end(bytes);
  },
  chunkedBinary(res) {
    res.writeHead(200, { 'content-type': 'application/octet-stream', ...served });
    for (let i = 0; i < 200; i++) res.write(Buffer.alloc(10_000 + i, i));
    res.end();
  },
  escapedJson(res) {
    res.writeHead(200, { 'content-type': 'application/json', ...served });
    res.end('{"\\u0075sage":{"output_tokens":42}}');
  },
  async sparseUsage(res) {
    res.writeHead(200, { 'content-type': 'text/event-stream', ...served });
    res.write('data: {"usage":null,"choices":[{"delta":{"content":"literal usage"}}]}\n\n'.repeat(1000));
    res.write('data: {"usage":null,"message":{"usage" : {"input_tokens":71}}}\n\n');
    res.write('data: {"\\u0075s');
    await sleep(5);
    res.end('age":{"output_tokens":42}}\r\n\r\ndata: [DONE]\n\n');
  },
  /** Every answer is another one, so it shows whether a client that asks again gets the same. */
  async numbered(res, buyer) {
    const n = (buyer.numbered += 1);
    res.writeHead(200, { 'content-type': 'text/event-stream', ...served });
    for (let i = 0; i < 40 && !res.destroyed; i++) { res.write(`data: {"answer":${n},"part":${i},"word":"modèle"}\n\n`); await sleep(20); }
    res.end('data: [DONE]\n\n');
  },
  async endless(res) {
    res.writeHead(200, { 'content-type': 'text/event-stream', ...served });
    while (!res.destroyed) { res.write('data: {"more":true}\n\n'); await sleep(100); }
  },
  async numberedbig(res, buyer) {
    const n = (buyer.numbered += 1);
    res.writeHead(200, { 'content-type': 'text/event-stream', ...served });
    for (let i = 0; i < 400 && !res.destroyed; i++) {
      const part = `data: {"answer":${n},"part":${i},"hash":"${createHash('sha256').update(`${i}`).digest('hex').repeat(300)}"}\n\n`;
      if (!res.write(part)) await Promise.race([new Promise((r) => res.once('drain', r)), new Promise((r) => res.once('close', r))]);
      if (i % 20 === 0) await sleep(5);
    }
    res.end('data: [DONE]\n\n');
  },
  async trailer(res) {
    res.writeHead(200, { 'content-type': 'text/event-stream', trailer: 'x-antseed-stream-error, x-antseed-stream-error-message', ...served });
    res.write(SSE[0]);
    res.addTrailers({ 'x-antseed-stream-error': 'seller_failed', 'x-antseed-stream-error-message': 'The seller stopped' });
    res.end();
  },
  async broken(res) {
    res.writeHead(200, { 'content-type': 'text/event-stream', ...served });
    res.write(SSE[0]);
    await sleep(50);
    res.destroy();
  },
  async short(res) {
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': '100', ...served });
    res.write('{"half":');
    await sleep(50);
    res.destroy();
  },
  hangup: (res) => res.destroy(),
  error: (res) => json(res, 429, { error: { message: '  too   many\nrequests ', type: 'rate_limit_error', code: null } }, { 'retry-after': '7' }),
  html: (res) => { res.writeHead(502, { 'content-type': 'text/html' }); res.end('<html>\n  <b>bad</b> gateway</html>'); },
  credits: (res) => json(res, 402, CREDITS),
  creditsother: (res) => json(res, 402, { error: { message: 'Seller wants money', code: 'payment_required' } }),
  creditslong: (res) => json(res, 402, { error: { message: 'x'.repeat(40_000), code: 'payment_required' } }),
  free: (res) => json(res, 200, { ok: true }, { 'x-antseed-input-usd-per-million': '0', 'x-antseed-output-usd-per-million': '0' }),
  covered: (res) => json(res, 200, { ok: true }, { 'x-antseed-input-usd-per-million': '3', 'x-antseed-output-usd-per-million': '9', 'x-antseed-free-tier': 'covered' }),
  router: (res) => json(res, 200, { ok: true }, { 'x-antseed-router-peer-id': ROUTER, 'x-antseed-router-service': 'router-1', 'x-antseed-router-rank': '2', 'x-antseed-route-selection': selection, 'x-antseed-latency-ms': '33.9' }),
  audio: (res) => { res.writeHead(200, { 'content-type': 'audio/mpeg', 'x-antseed-unit-priced': '1', ...served }); res.end(Buffer.from('ID3-audio')); },
  cookies: (res) => { res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': ['a=1', 'b=2'], 'x-odd': 'caf\xe9' }); res.end('{}'); },
  nothing: (res) => { res.writeHead(204, served); res.end(); },
  big: async (res) => {
    res.writeHead(200, { 'content-type': 'application/octet-stream', ...served });
    const part = Buffer.alloc(65_536, 'z');
    for (let i = 0; i < 160; i++) if (!res.write(part)) await new Promise((r) => res.once('drain', r));
    res.end();
  },
  async slow(res) { await sleep(400); ANSWERS.plain(res); },
  async never() { /* the client gives up first */ },
};
const served = { 'x-antseed-peer-id': SELLER, 'x-antseed-service': 'model-a-full', 'x-antseed-request-id': 'req-1' };
function json(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...served, ...headers });
  res.end(JSON.stringify(body));
}

const retail = { data: [
  { id: 'vendor/gpt-5.6', pricing: { prompt: '0.00001', completion: '0.00003', input_cache_read: '0.000001' } },
  { id: 'model-a-full', pricing: { prompt: '0.00002', completion: '0.00004' } },
] };
class Buyer {
  keyReads = [];
  requests = [];
  events = [];
  capabilities = ['free-only-routing', 'video-budget'];
  spends = true;
  boot = 'boot-1';
  numbered = 0;
  /** Answers that were given up before their end. */
  cancelled = 0;

  constructor(port, secret) {
    this.port = port;
    this.secret = secret;
    this.sockets = new Set();
  }

  async start() {
    this.server = http.createServer((req, res) => this.handle(req, res));
    this.server.on('connection', (socket) => { this.sockets.add(socket); socket.on('close', () => this.sockets.delete(socket)); });
    await new Promise((done) => this.server.listen(this.port, '127.0.0.1', done));
  }

  async stop() {
    for (const socket of this.sockets) socket.destroy();
    await new Promise((done) => this.server.close(done));
  }

  handle(req, res) {
    const url = new URL(req.url, 'http://buyer');
    if (url.pathname === '/retail') return json(res, 200, retail);
    if (url.pathname.startsWith('/-/package/')) {
      this.checks = (this.checks ?? 0) + 1;
      return json(res, this.registryCode ?? 200, { latest: '0.2.1' });
    }
    if (url.pathname === '/_antseed/status') {
      this.onStatus?.();
      if (req.headers['x-antseed-gateway-auth'] !== this.secret() || req.headers.authorization || req.headers.cookie) return res.writeHead(401).end();
      return json(res, this.statusCode ?? 200, { peerCount: this.peers ?? 7, dhtNodeCount: 23, uptimeMs: 123456, private: 'not for the console' });
    }
    if (url.pathname === '/_antseed/key-wallet' || url.pathname === '/_antseed/key-prices') {
      if (req.headers['x-antseed-gateway-auth'] !== this.secret() || req.headers.authorization || req.headers.cookie) return res.writeHead(401).end();
      this.keyReads.push(req.url);
      if (this.incompatible) return json(res, 200, { version: 1, identity: 'wrong' });
      if (url.pathname.endsWith('prices')) return json(res, 200, { version: 1, prices: [
        { model: 'gpt56', input: 10, output: 30, cached: 1 },
        { model: 'modelafull', input: 20, output: 40, cached: 20 },
      ] });
      const identity = url.searchParams.get('identity');
      const address = '0x' + (identity === 'team' ? '2' : '1').repeat(40);
      const balance = identity === 'team' ? null : {
        available: url.searchParams.get('fresh') === '1' ? '5.000000' : '4.000000',
        reserved: '1.000000', pending: '0.400000', wallet: null, creditLimit: '20.000000', operator: null, stale: true,
      };
      return json(res, 200, { version: 1, identity, address, balance });
    }
    if (url.pathname === '/_antseed/balances') {
      if (url.searchParams.get('identity') === 'team') return res.writeHead(503).end();
      return json(res, 200, { available: url.searchParams.get('fresh') === '1' ? '5' : '4', reserved: '1', creditLimit: '20', walletUsdc: null, stale: true });
    }
    if (url.pathname === '/_antseed/channels') {
      return json(res, 200, { channels: [{ status: 'active', cumulativeSigned: '500000', settledAmount: '100000' }] });
    }
    if (url.pathname === '/_antseed/attributed-spend') {
      if (!this.spends) { res.writeHead(404).end(); return; }
      if (req.headers['x-antseed-gateway-auth'] !== this.secret()) { res.writeHead(401).end(); return; }
      const after = Number(url.searchParams.get('after') ?? '0');
      const capabilitiesOnly = url.searchParams.get('capabilitiesOnly') === '1';
      const events = capabilitiesOnly ? [] : this.events.filter((e) => e.seq > after);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, bootId: this.boot, oldestSeq: 1, cursor: events.at(-1)?.seq ?? after, events, capabilities: this.capabilities }));
      return;
    }
    if (url.pathname === '/_antseed/route-preview') {
      const known = req.headers['x-antseed-gateway-auth'] === this.secret() && req.headers['x-antseed-routing-policy'] !== undefined;
      res.writeHead(known ? 200 : 403, { 'content-type': 'application/json' });
      res.end(JSON.stringify(known ? { candidates: [] } : { error: 'no' }));
      return;
    }
    if (url.pathname === '/_antseed/buyer-identities') {
      this.onIdentities?.(req);
      if (req.headers.authorization || req.headers.cookie) return res.writeHead(401).end();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ identities: [{ name: 'default', address: `0x${'1'.repeat(40)}` }, { name: 'team', address: `0x${'2'.repeat(40)}` }] }));
      return;
    }
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      this.requests.push({ method: req.method, url: req.url, headers: req.headers, body: body.length > 4_096 ? `${body.length} bytes` : body.toString('utf8') });
      if (url.pathname === '/v1/messages/count_tokens') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ input_tokens: estimateAnthropicPromptTokens(body) }));
        return;
      }
      const tag = req.headers['x-antseed-attribution-tag'];
      const cost = req.headers['x-test-cost'];
      if (cost) this.spend({ tag, amountUsdc: cost, buyerIdentity: req.headers['x-antseed-buyer-identity'] ?? 'default', purpose: req.headers['x-test-purpose'] });
      const wanted = req.headers['x-test'];
      if (wanted) {
        res.once('close', () => { if (!res.writableFinished) this.cancelled += 1; });
        void ANSWERS[wanted](res, this, body);
        return;
      }
      if (url.pathname === '/v1/models') { json(res, 200, MODELS); return; }
      if (url.pathname.startsWith('/v1/models/')) { json(res, 200, { id: decodeURIComponent(url.pathname.slice('/v1/models/'.length)), object: 'model' }); return; }
      ANSWERS.plain(res);
    });
  }

  spend(event) {
    this.events.push({ seq: this.events.length + 1, requestId: 'req-1', sellerPeerId: SELLER, inputTokens: '100', cachedInputTokens: '10', outputTokens: '20', at: 1_700_000_000_000, ...event });
  }
}

// --- the client ---

function send(port, { agent = false, method = 'POST', path = '/v1/chat/completions', key, headers = {}, body, leaveAfter, leaveOnData = false, pause = false, chunked = false, hashOver = 20_000 }) {
  return new Promise((done) => {
    const req = http.request({
      host: '127.0.0.1', port, path, method, agent,
      headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(body !== undefined && !chunked ? { 'content-length': Buffer.byteLength(body) } : {}), ...headers },
    });
    const left = leaveAfter === undefined ? null : setTimeout(() => { req.destroy(); done({ left: true }); }, leaveAfter);
    req.on('error', (error) => done({ error: error.code ?? error.message }));
    req.on('response', (res) => {
      if (pause) { res.pause(); setTimeout(() => res.resume(), 100); }
      const chunks = [];
      const finish = (whole) => {
        clearTimeout(left);
        const data = Buffer.concat(chunks);
        done({ status: res.statusCode, headers: res.headers, whole, body: data.length > hashOver ? `${data.length} bytes, ${createHash('sha256').update(data).digest('hex')}` : data.toString('utf8') });
      };
      // A retryable drop is defined by a stream already reaching the
      // client. Elapsed time from connect cannot establish that on a busy host.
      if (leaveOnData) res.once('data', () => {
        done({ left: true });
        req.destroy();
      });
      else res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => finish(true));
      res.on('error', () => finish(false));
    });
    if (body !== undefined) req.write(body);
    req.end();
  });
}

/** Sends bytes exactly as given and returns everything that comes back. */
function sendRaw(port, text) {
  return new Promise((done) => {
    const socket = net.connect(port, '127.0.0.1', () => socket.write(text));
    let got = '';
    socket.on('data', (chunk) => { got += chunk.toString('latin1'); });
    socket.on('close', () => done(got));
    socket.on('error', () => done(got));
  });
}

// --- both gateways ---

const load = (path) => import(pathToFileURL(join(upstream, path)).href);
const { estimateAnthropicPromptTokens } = await load('apps/cli/dist/proxy/count-tokens.js');
const { GatewayStore } = await load('apps/cli/dist/gateway/store.js');
const cli = join(upstream, 'apps/cli/dist/cli/index.js');
const official = join(root, 'antseed');
symlinkSync(cli, official);

const none = { daily: null, weekly: null, monthly: null, total: null };
const keys = {};
const seed = join(root, 'seed');
mkdirSync(join(seed, 'gateway'), { recursive: true });
{
  const store = new GatewayStore(seed);
  const add = (name, input = {}) => { keys[name] = store.createKey({ label: name, limits: none, expiresAt: null, ...input }); return keys[name].key; };
  add('open');
  store.revokeKey(add('revoked').id);
  add('expired', { expiresAt: 1_000 });
  add('soon', { expiresAt: Date.now() + 86_400_000 });
  add('capped', { limits: { ...none, daily: 1_000_000 } });
  add('small', { limits: { ...none, total: 1_000 } });
  add('zero', { limits: { ...none, monthly: 0 } });
  add('ownerzero', { ownerLimits: { ...none, daily: 0 } });
  add('freeonly', { routingPolicy: { maxInputUsdPerMillion: 0, maxOutputUsdPerMillion: 0 } });
  add('models', { routingPolicy: { allowedModels: ['model-b'] } });
  add('sellers', { routingPolicy: { allowedPeerIds: [SELLER, 'c'.repeat(40)], sort: 'price' }, ownerRoutingPolicy: { blockedPeerIds: ['d'.repeat(40)], minTrustScore: 50 } });
  const list = store.createPeerList({ name: 'Good ones', description: null, peerIds: [SELLER, 'e'.repeat(40)] });
  add('listed', { routingPolicy: { allowedPeerLists: [list.id] } });
  add('brokenpolicy');
  const team = store.createWorkspace({ name: 'Team "A"', buyerIdentity: 'team', limits: { ...none, weekly: 5_000_000 }, orgRoutingPolicy: { preferFreePeers: true }, routingPolicy: { requireVerified: true } });
  const owner = store.createOwner({ label: 'Owner', email: 'owner@example.com' });
  store.updateMember(owner.id, { limits: { ...none, daily: 2_000_000 }, routingPolicy: { maxOutputUsdPerMillion: 20 } });
  store.setWorkspaceMember(team.id, owner.id, 'admin');
  add('team', { workspaceId: team.id, ownerMemberId: owner.id });
  const report = add('report', { label: 'Usage "α"', topupEnabled: true, limits: { ...none, daily: 1_000_000 }, ownerLimits: { ...none, daily: 2_000, total: 100_000 } });
  const createdAt = Date.now();
  const account = { keyId: report.id, buyerIdentity: report.buyerIdentity };
  const sample = { ...account, startedAt: createdAt, method: 'POST', path: '/v1/chat/completions' };
  for (const [tag, model] of [['paid', 'aliased'], ['free', 'model-a-full'], ['unknown', 'unpriced']]) {
    store.startRequest({ ...sample, tag, model });
    if (tag === 'paid') store.recordRequestOutcome(tag, { servedModel: 'gpt-5-6' });
    store.recordResponseUsage(tag, { inputTokens: 500, cachedInputTokens: 200, outputTokens: 10 });
    store.finishRequest(tag, { status: 200, buyerRequestId: null });
  }
  const entry = { ...account, createdAt, kind: 'spend', requestTag: 'paid', amountUsdc: 1_234, inputTokens: 101, cachedInputTokens: 39, outputTokens: 25 };
  store.recordLedgerEntry({ ...entry, externalRef: 'part1' });
  store.recordLedgerEntry({ ...entry, externalRef: 'part2' });
  store.recordLedgerEntry({ ...entry, externalRef: 'unknown', requestTag: 'unknown' });
  store.recordLedgerEntry({ ...account, createdAt, kind: 'credit', amountUsdc: 543_210, externalRef: 'credit' });
  const over = add('above-retail');
  store.recordLedgerEntry({ keyId: over.id, buyerIdentity: over.buyerIdentity, createdAt, kind: 'spend',
    model: 'gpt-5.6', amountUsdc: 20_000, inputTokens: 50, cachedInputTokens: 70, externalRef: 'above-retail' });
  store.saveVideoCommitment({ keyId: report.id, memberId: null, workspaceId: report.workspaceId, job: 'video', amountUsdc: 500, expiresAt: createdAt + 86_400_000, deliveredAt: null });
  store.createPreset({ slug: 'support', name: 'Support', workspaceId: null, model: 'model-a', routingPolicy: { allowedPeerIds: [SELLER] }, systemPrompt: 'Be kind.', params: { temperature: 0.25, max_tokens: 50, user: 'preset-user' } });
  store.close();
  const db = new DatabaseSync(join(seed, 'gateway', 'gateway.db'));
  db.prepare("UPDATE api_keys SET routing_policy = '{\"allowedPeerIds\":7}' WHERE id = ?").run(keys.brokenpolicy.key.id);
  db.close();
}

// Real console credentials issued by Antseed, all inside a disposable copy.
const reportSeed = join(root, 'reports');
const reportTo = Date.now() + 1_000;
const auth = {};
const teamId = keys.team.key.workspaceId;
if (!['catalogues', 'uploads'].includes(only)) {
  const { AuthDb } = await load('apps/cli/dist/gateway/auth/db.js');
  cpSync(seed, reportSeed, { recursive: true });
  const store = new GatewayStore(reportSeed);
  const db = new AuthDb(store.database, () => Date.now() - 120_000);
  const session = (principal) => ({ cookie: 'other=1; antseed_console=' + db.createSession(principal, { userAgent: null, ip: null }) });
  const owner = keys.team.key.ownerMemberId;
  // The corrupt policy belongs to the admission tests. The console fixture
  // uses records as normalized and written by the official store.
  store.database.prepare('UPDATE api_keys SET routing_policy=NULL WHERE id=?').run(keys.brokenpolicy.key.id);
  db.addCredential(owner, { kind: 'passkey', label: 'Test "α"', webauthnId: 'private-id', publicKey: new Uint8Array([1, 2]), counter: 1, transports: ['internal'] });
  auth.owner = session({ kind: 'member', memberId: owner });
  auth.idle = session({ kind: 'member', memberId: owner });
  store.database.prepare('UPDATE auth_sessions SET last_seen_at=1 WHERE id=?')
    .run(createHash('sha256').update(auth.idle.cookie.split('=').at(-1)).digest('hex'));
  for (const name of ['open', 'report', 'revoked', 'expired']) auth[name] = session({ kind: 'key', keyId: keys[name].key.id });
  const member = (label, role, status = 'active') => {
    const workspaces = role ? [{ workspaceId: teamId, role }] : [];
    const { invite } = store.createInvite({ label, email: null, orgRole: 'member', workspaces, expiresAt: reportTo + 60_000, createdBy: owner });
    store.setMemberStatus(invite.memberId, status);
    auth[label] = session({ kind: 'member', memberId: invite.memberId });
    return invite.memberId;
  };
  const personal = member('personal', 'member');
  if (only === 'reports') {
    auth.busy = session({ kind: 'key', keyId: keys.capped.key.id });
    store.setWorkspaceMember(keys.capped.key.workspaceId, member('busyAdmin'), 'admin');
  }
  auth.teamAdminId = member('teamAdmin', 'admin');
  member('empty');
  member('disabled', 'admin', 'disabled');
  const token = (createdBy, expiresAt) => ({ authorization: 'Bearer ' + store.createAdminToken({ label: 'usage', scope: 'read', createdBy, expiresAt }).secret });
  auth.token = token(owner);
  auth.cli = token(null);
  auth.unprivileged = token(personal);
  auth.expiredToken = token(null, 1_000);
  store.database.prepare('UPDATE gateway_requests SET request_body=?, response_body=? WHERE tag=?')
    .run('{"private":"request"}', '{"private":"response"}', 'paid');
  store.database.prepare('UPDATE gateway_requests SET route_selection=? WHERE tag=?')
    .run(JSON.stringify({ record: 'model', ordering: 'latency', pick: 'best', rank: 1, of: 2, attempt: 1,
      expectedCostUsd: 0.000125, expectedSeconds: 2, successRate: 1.2, observations: -1, poolSize: 2, inFlight: 1,
      coolingDown: true, private: 'never', channel: 'open', reported: { requests: 10, successRate: 0.8, ignored: 1 } }), 'paid');
  for (const ws of ['ws_default', teamId]) {
    for (const type of ['limit.hit', 'verifier.down']) {
      store.database.prepare('INSERT INTO alert_deliveries (workspace_id,destination_id,event_id,event_type,summary,ok,error,at) VALUES (?,?,?,?,?,?,?,?)')
        .run(ws, 'test', 'event', type, 'Saved notification', 0, 'unavailable', reportTo);
    }
  }
  store.recordRequestOutcome('free', { servedFree: true });
  store.recordRequestOutcome('paid', { router: { peerId: ROUTER, service: 'route', rank: 2 },
    sellerPeerId: SELLER, latencyMs: 230, firstTokenMs: 125, tokensPerSecond: 12.5 });
  const account = { keyId: keys.report.key.id, buyerIdentity: keys.report.key.buyerIdentity };
  store.recordLedgerEntry({ ...account, kind: 'spend', amountUsdc: 15, requestTag: 'paid', routingFee: true,
    externalRef: 'routing', createdAt: reportTo - 1_000 });
  const previous = reportTo - 86_400_000;
  for (const action of ['create', 'poll']) {
    store.startRequest({ ...account, startedAt: previous, method: 'POST', tag: action, model: 'clip-1',
      path: '/api/v1/video/' + (action === 'create' ? 'queue' : 'retrieve'), video: { action, jobId: 'job' } });
    if (action === 'poll') store.recordRequestOutcome(action, { videoDelivered: true });
    store.finishRequest(action, { status: 200, buyerRequestId: null });
  }
  store.recordLedgerEntry({ ...account, kind: 'spend', amountUsdc: 123, requestTag: 'poll', externalRef: 'video', createdAt: previous });
  const own = store.createKey({ label: 'Personal', workspaceId: teamId, ownerMemberId: personal, limits: none, expiresAt: null }).key;
  for (const [key, tag, status] of [[keys.team.key, 'other', 429], [own, 'own', 200]]) {
    store.startRequest({ keyId: key.id, buyerIdentity: key.buyerIdentity, startedAt: reportTo - 10_000,
      method: 'POST', path: '/v1/responses', model: 'model-a', endUser: 'user_%\\', tag });
    store.finishRequest(tag, { status, buyerRequestId: null });
  }
  store.close();
}

class Side {
  constructor(name, group) { this.name = name; this.group = group; this.dir = join(root, group, name); this.home = join(root, group, `${name}-home`); this.log = join(root, `${group}-${name}.log`); }

  async start(ports) {
    cpSync(this.group.startsWith('console') ? reportSeed : seed, this.dir, { recursive: true });
    if (this.group === 'requests' || this.group === 'counts') {
      const db = new DatabaseSync(join(this.dir, 'gateway', 'gateway.db'));
      db.prepare("INSERT INTO settings (key, value) VALUES ('observability', ?)").run(JSON.stringify({ logContent: true }));
      db.close();
    }
    mkdirSync(this.home, { recursive: true });
    writeFileSync(join(this.dir, 'config.json'), '{}');
    const { port, buyer } = ports ?? (await portPairs(1))[0];
    this.port = port;
    this.buyer = new Buyer(buyer, () => { try { return readFileSync(join(this.dir, 'gateway/buyer-control.secret'), 'utf8').trim(); } catch { return ''; } });
    await this.buyer.start();
    await this.launch();
  }

  async launch() {
    const shared = ['--data-dir', this.dir, '--config', join(this.dir, 'config.json')];
    const options = ['--no-buyer', '--port', String(this.port), '--buyer-port', String(this.buyer.port)];
    if (this.name === 'blood' && ['caps', 'rules'].includes(this.group)) options.push('--local-alerts');
    if (this.group === 'consoleRefresh') {
      writeFileSync(join(this.dir, 'update-check.json'), JSON.stringify({ latest: '0.1.293', checkedAt: 1 }));
    }
    if (this.group === 'consoleIdle') {
      writeFileSync(join(this.dir, 'update-check.json'), JSON.stringify({ latest: pins.cli, checkedAt: reportTo - 60_000 }));
      writeFileSync(join(this.dir, 'config.json'), JSON.stringify({ payments: { crypto: { chainId: 'base-local', rpcUrl: 'http://127.0.0.1:1' } } }));
    }
    if (this.group === 'consolePolls') {
      options.push('--public-url', 'http://Company.example:80/', '--x402-facilitator', 'OFF');
      writeFileSync(join(this.dir, 'update-check.json'), JSON.stringify({ latest: '0.2.0-rc.1+build', checkedAt: reportTo - 60_000 }));
    } else if (this.group.startsWith('console')) options.push('--public-url', 'http://localhost:' + this.port);
    const [command, args] = this.name === 'official'
      ? [process.execPath, [cli, ...shared, 'gateway', 'start', ...options]]
      : [resolve(this.binary ?? program), [...shared, ...options, '--antseed', official]];
    const env = { ...process.env, HOME: this.home, ANTSEED_TELEMETRY_DISABLED: '1', ANTSEED_SKIP_PLUGIN_UPDATE_CHECK: '1', NO_UPDATE_NOTIFIER: '1', DO_NOT_TRACK: '1' };
    env.ANTSEED_COMPARABLE_PRICES_URL = `http://127.0.0.1:${this.buyer.port}/retail`;
    env.ANTSEED_X402_FACILITATOR_URL = 'network';
    env.ANTSEED_NPM_REGISTRY = `http://127.0.0.1:${this.buyer.port}`;
    if (['consoleIdle', 'consolePolls', 'consoleRefresh'].includes(this.group)) {
      Object.assign(env, { CI: '0', NO_UPDATE_NOTIFIER: 'false', ANTSEED_NO_UPDATE_CHECK: '0',
        ANTSEED_UPDATER_REQUEST: join(this.dir, 'request'), ANTSEED_UPDATER_STATUS: join(this.dir, 'status') });
    }
    this.child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    children.push(this.child);
    const log = createWriteStream(this.log, { flags: 'a' });
    this.child.stdout.pipe(log, { end: false });
    this.child.stderr.pipe(log, { end: false });
    this.child.once('exit', (code, signal) => { this.exited = signal ?? code; });
    await until(async () => {
      if (this.exited !== undefined) throw new Error(`${this.name} ended (${this.exited}):\n${readFileSync(this.log, 'utf8')}`);
      const answer = await send(this.port, { method: 'GET', path: '/healthz' });
      if (answer.status !== 200) return false;
      assert.equal(answer.body, '{"status":"ok"}', `Unexpected /healthz response for ${this.group} ${this.name}`);
      return true;
    }, 60_000, `${this.name} to start`);
  }

  rows(sql) {
    const db = new DatabaseSync(join(this.dir, 'gateway', 'gateway.db'), { readOnly: true });
    try { return db.prepare(sql).all(); } finally { db.close(); }
  }

  memory() {
    return new Promise((done) => {
      const ps = spawn('ps', ['-o', 'rss=', '-p', String(this.child.pid)]);
      let out = '';
      ps.stdout.on('data', (d) => { out += d; });
      ps.on('close', () => done(Number(out.trim()) / 1024));
    });
  }
}

// --- the cases ---

const chat = (body, extra = {}) => ({ headers: { 'content-type': 'application/json', ...extra }, body: JSON.stringify(body) });
const ask = { model: 'model-a', messages: [{ role: 'user', content: 'hi' }] };
const one = (request) => async (side) => send(side.port, request);
const countPath = '/v1/messages/count_tokens';
const count = (body, options = {}) => one({ key: keys.open.secret, path: countPath, ...chat(body), ...options });

if (only === 'pages') {
  const { reports } = await import('./reports.mjs');
  await reports({ Side, auth, send, until });
  process.exit(0);
}

if (only === 'persistent') {
  const side = new Side('blood', 'persistent');
  await side.start();
  const sockets = new Set();
  side.buyer.server.on('request', req => { if (req.url === '/v1/chat/completions') sockets.add(req.socket); });
  const agent = new http.Agent({ keepAlive: true });
  let connections = 0;
  agent.createConnection = function (...args) { connections++; return http.Agent.prototype.createConnection.apply(this, args); };
  const request = { agent, key: keys.open.secret, ...chat(ask, { 'x-test': 'plain' }) };
  const times = [];
  const tags = new Set();
  for (let i = -50; i < 501; i++) {
    const start = performance.now();
    const answer = await send(side.port, request);
    if (i >= 0) times.push((performance.now() - start) * 1000);
    assert.equal(answer.status, 200);
    assert.equal(JSON.parse(answer.body).usage.prompt_tokens, 10);
    tags.add(answer.headers['x-antseed-gateway-tag']);
  }
  assert.equal(tags.size, 551);
  times.sort((a, b) => a - b);
  console.log({ connections, buyer: sockets.size, p50us: times[250], p95us: times[475] });
  assert.equal(connections, 1);
  assert.equal(sockets.size, 1);
  const stream = await send(side.port, { ...request, ...chat({ ...ask, stream: true }, { 'x-test': 'sse' }) });
  assert.equal(stream.body, SSE.join(''));
  assert.equal((await send(side.port, request)).status, 200);
  assert.equal(sockets.size, 1);
  const second = { ...request, key: keys.soon.secret };
  assert.equal((await send(side.port, second)).status, 200);
  assert.equal(sockets.size, 2);
  assert.equal(connections, 1);
  const denied = await send(side.port, { ...request, key: keys.revoked.secret });
  assert.equal(denied.status, 401);
  assert.equal(sockets.size, 2);
  assert.equal(connections, 1);
  const cut = await send(side.port, { ...request, ...chat(ask, { 'x-test': 'short' }) });
  assert.equal(cut.whole, false);
  assert.equal((await send(side.port, request)).status, 200);
  assert.equal(sockets.size, 4);
  agent.destroy();
  side.child.kill('SIGTERM');
  await until(() => side.exited !== undefined, 40_000, 'connection gateway to stop');
  await side.buyer.stop();
  process.exit(0);
}

if (only === 'prompts') {
  const { cpu } = await import('./stream-bench.mjs');
  const side = new Side('blood', 'prompts');
  await side.start();
  ANSWERS.echoHash = (res, _, body) => json(res, 200, { hash: createHash('sha256').update(body).digest('hex') });
  for (const bytes of [100_000, 1_048_576, 8_388_608]) {
    const request = chat({ ...ask, system: 'test '.repeat(Math.floor(bytes / 5)) }, { 'x-test': 'echoHash' });
    const hash = createHash('sha256').update(request.body).digest('hex');
    const times = [];
    let startCPU;
    for (let i = 0; i < 36; i++) {
      if (i === 5) startCPU = cpu(side.child.pid);
      const start = performance.now();
      const answer = await send(side.port, { ...request, key: keys.open.secret });
      if (i >= 5) times.push(performance.now() - start);
      assert.equal(answer.status, 200);
      assert.equal(JSON.parse(answer.body).hash, hash);
    }
    const used = cpu(side.child.pid) - startCPU;
    times.sort((a, b) => a - b);
    console.log(request.body.length + ' bytes, 31 samples, p50 ' + times[15].toFixed(3) +
      ' ms, p95 ' + times[29].toFixed(3) + ' ms, gateway CPU ' + used.toFixed(0) + ' ms');
  }
  side.child.kill('SIGTERM');
  await until(() => side.exited !== undefined, 40_000, 'prompt gateway to stop');
  await side.buyer.stop();
  process.exit(0);
}

if (only === 'streams') {
  const { measureStreams } = await import('./stream-bench.mjs');
  for (const n of [64, 512, 1024, 2048]) {
    const side = new Side('blood', 'streams-' + n);
    await side.start();
    await measureStreams(side, ANSWERS, keys.open.secret, n);
    side.child.kill('SIGTERM');
    await until(() => side.exited !== undefined, 40_000, 'stream gateway to stop');
    await side.buyer.stop();
  }
  process.exit(0);
}

if (only === 'startup') {
  const timings = [[], []];
  let starts = 0;
  for (let i = 0; i < 7; i++) {
    const side = new Side('visit' + i, 'consoleIdle');
    await side.start();
    for (const samples of timings) {
      const t = performance.now();
      const result = await send(side.port, { method: 'GET', path: '/console/', headers: auth.owner });
      samples.push(performance.now() - t);
      assert.equal(result.status, 200);
      assert.equal(result.body, readFileSync(join(upstream, 'apps/gateway-console/dist/index.html'), 'utf8'));
    }
    side.child.kill('SIGTERM');
    await until(() => side.exited !== undefined, 40_000, 'gateway shutdown');
    if (readFileSync(side.log, 'utf8').includes('helper started')) starts++;
    await side.buyer.stop();
  }
  const median = values => values.sort((a, b) => a - b)[3].toFixed(3);
  console.log('7 visits, HTML median ms, first', median(timings[0]), 'second', median(timings[1]), 'helper launches', starts);
  process.exit(0);
}

if (only === 'visit') {
  const { measureVisit } = await import('./console-idle.mjs');
  await measureVisit({ Side, auth, until });
  process.exit(0);
}

if (only === 'idle') {
  const { measureIdle } = await import('./console-idle.mjs');
  await measureIdle({ Side, auth });
  process.exit(0);
}

if (only === 'reports') {
  const { measureReports } = await import('./report-bench.mjs');
  await measureReports({ reportSeed, auth, keys, Side, send, until });
  process.exit(0);
}

// Unlike the parity cases below, the buyer deliberately sees fewer reads here.
if (!only || only === 'catalogues') {
  const side = new Side('blood', 'catalogues');
  await side.start();
  ANSWERS.catalogue = async (res) => { await sleep(140); json(res, 200, MODELS); };
  ANSWERS.unavailableList = async (res) => { await sleep(50); json(res, 503, { error: 'try later' }); };
  ANSWERS.malformedList = async (res) => { await sleep(50); json(res, 200, { error: 'not a catalogue' }); };
  ANSWERS.hugeList = async (res) => { await sleep(50); json(res, 200, { ...MODELS, padding: 'a'.repeat(2_097_152) }); };
  ANSWERS.cookieList = async (res) => {
    await sleep(50);
    res.setHeader('set-cookie', 'private=1');
    json(res, 200, MODELS);
  };
  const list = (name = 'open', path = '/v1/models', extra = {}) => send(side.port, {
    key: keys[name].secret, path, method: 'GET', headers: { 'x-test': 'catalogue' }, ...extra,
  });
  const calls = () => side.buyer.requests.filter(r => r.url.startsWith('/v1/models')).length;
  const burst = await Promise.all(Array.from({ length: 20 }, () => list()));
  assert.equal(calls(), 1);
  for (const res of burst) {
    assert.equal(res.status, 200);
    assert.ok(res.whole);
    assert.deepEqual(JSON.parse(res.body), MODELS);
  }
  const tags = new Set(burst.map(res => res.headers['x-antseed-gateway-tag']));
  assert.equal(tags.size, 20);
  assert.deepEqual(new Set(side.rows("SELECT tag FROM gateway_requests WHERE path='/v1/models' AND finished_at IS NOT NULL AND status=200").map(r => r.tag)), tags);
  await list();
  assert.equal(calls(), 2, 'no stale result');
  const mixed = await Promise.all([list(), list('models'), list('models'), list('team'),
    list('open', '/v1/models?q=1'), list('open', '/v1/models?q=1'),
    list('open', undefined, { headers: { 'x-test': 'catalogue', accept: 'application/json' } }), list('revoked')]);
  assert.equal(calls(), 7, 'key, policy, query and header isolation');
  assert.deepEqual(JSON.parse(mixed[0].body), MODELS);
  for (const i of [1, 2]) assert.deepEqual(JSON.parse(mixed[i].body).data.map(m => m.id), ['model-b']);
  assert.equal(mixed[7].status, 401);
  for (const [test, status] of [['unavailableList', 503], ['cookieList', 200], ['malformedList', 200], ['hugeList', 200]]) {
    const before = calls();
    const responses = await Promise.all([1, 2, 3].map(() => list('open', undefined, { headers: { 'x-test': test } })));
    assert.equal(calls() - before, 3);
    assert.deepEqual(responses.map(r => r.status), [status, status, status]);
    assert.ok(responses.every(r => r.whole && r.body === responses[0].body));
  }
  const zero = await Promise.all([list('zero'), list('zero')]);
  for (const res of zero) assert.deepEqual(JSON.parse(res.body).data.map(m => m.id), ['model-a', 'model-b']);
  const [gone, alive] = await Promise.all([list('open', undefined, { leaveAfter: 40 }), list()]);
  assert.ok(gone.left && alive.whole);
  assert.deepEqual(JSON.parse(alive.body), MODELS);
  assert.doesNotMatch(readFileSync(side.log, 'utf8'), /helper started/);
  side.child.kill('SIGTERM');
  await until(() => side.exited !== undefined, 40_000, 'catalogue gateway to stop');
  await side.buyer.stop();
  console.log('catalogues: 20 concurrent reads, 1 lookup, 20 tags and logs. Isolation, freshness, errors and cancellation passed.');
  if (only) process.exit(0);
}

// Let uploads finish in pairs before starting the next two. All replies wait,
// so keeping the prompts until the first response header costs at least 20 MiB.
if (only === 'uploads') {
  const side = new Side('blood', 'uploads');
  await side.start();
  const pending = [];
  ANSWERS.hold = (res, _, body) => pending.push({ res, hash: createHash('sha256').update(body).digest('hex') });
  const replies = [];
  const before = await side.memory();
  for (let i = 0; i < 20; i++) {
    const request = chat({ ...ask, extra: 'y'.repeat(1_048_576) + i }, { 'x-test': 'hold' });
    const hash = createHash('sha256').update(request.body).digest('hex');
    replies.push({ hash, reply: send(side.port, { ...request, key: keys.open.secret, chunked: i % 2 === 1 }) });
    if (i % 2 === 1) await until(() => pending.length === i + 1, 5_000, 'two complete uploads');
  }
  const waiting = await side.memory();
  for (const { res, hash } of pending) json(res, 200, { hash });
  for (const { reply, hash } of replies) {
    const answer = await reply;
    assert.equal(answer.status, 200);
    assert.equal(JSON.parse(answer.body).hash, hash);
  }
  side.child.kill('SIGTERM');
  await until(() => side.exited !== undefined, 40_000, 'the gateway to stop');
  await side.buyer.stop();
  console.log(`20 uploads verified, RSS before ${before.toFixed(1)} MiB, waiting ${waiting.toFixed(1)} MiB`);
  assert.ok(before > 0 && waiting > 0 && waiting - before < 20, 'the gateway should release completed uploads');
  process.exit(0);
}

/** Groups that don't depend on each other. Each runs on its own pair of gateways, all at once. */
const numbered = { get key() { return keys.open.secret; }, ...chat({ ...ask, stream: true }, { 'x-test': 'numbered' }) };
const consoleRead = (path, headers = auth.owner) => one({ method: 'GET', path: '/console/api/' + path, headers });
const stats = 'usage?to=' + reportTo;
// Discover the files from the actual build rather than pinning Vite hashes.
const consoleDist = join(upstream, 'apps/gateway-console/dist');
const entry = readFileSync(join(consoleDist, 'index.html'), 'utf8');
const bundle = entry.match(/src="(\/console\/assets\/[^"]+\.js)"/)[1];
const files = readdirSync(join(consoleDist, 'assets'));
const consoleFile = (path, method = 'GET') => async (side) => {
  const answer = await send(side.port, { method, path, hashOver: 0 });
  // The generic comparison drops content-length, which matters for HEAD here.
  return { ...answer, size: answer.headers['content-length'] };
};
const groups = { consoleFiles: {
  'console root': consoleFile('/console'),
  'console slash': consoleFile('/console/'),
  'console deep link': consoleFile('/console/workspaces/w-2/logs?view=all'),
  'console HEAD': consoleFile('/console/index.html', 'HEAD'),
  'console script across many writes': consoleFile(bundle + '?build=1'),
  'console script HEAD': consoleFile(bundle, 'HEAD'),
  ...Object.fromEntries(['css', 'svg', 'png'].map(ext => ['console ' + ext, consoleFile('/console/assets/' + files.find(name => name.endsWith('.' + ext)))])),
}, consoleReads: {
  'console without a local seller': consoleRead('seller/status'),
  'console seller status as token': consoleRead('seller/status', auth.token),
  'console owner profile with passkey metadata': consoleRead('auth/me'),
  'console workspace detail live address and counts': async side => {
    const reply = await consoleRead('workspaces/' + teamId, auth.personal)(side);
    const workspace = JSON.parse(reply.body);
    assert.equal(workspace.id, teamId);
    assert.equal(workspace.walletAddress, '0x' + '2'.repeat(40));
    assert.equal(side.rows("SELECT wallet_address FROM workspaces WHERE buyer_identity='team'")[0].wallet_address, workspace.walletAddress);
    return reply;
  },
  'console default workspace': consoleRead('workspaces/ws_default'),
  'console all workspaces for owner': consoleRead('workspaces'),
  'console all workspaces for token': consoleRead('workspaces', auth.cli),
  'console member workspace list': consoleRead('workspaces', auth.personal),
  'console no visible workspaces': consoleRead('workspaces', auth.empty),
  'console member profile': consoleRead('auth/me', auth.personal),
  'console workspace admin profile': consoleRead('auth/me', auth.teamAdmin),
  'console member with no workspaces': consoleRead('auth/me', auth.empty),
  'console key profile with usage and owner limits': consoleRead('auth/me?workspace=' + teamId, auth.report),
  'console key profile without usage': consoleRead('auth/me', auth.open),
  'console key peer labels still denied': consoleRead('peers', auth.report),
  'console all key summaries': consoleRead('keys'),
  'console filtered keys by management token': consoleRead('keys?workspace=' + teamId, auth.token),
  'console keys by member': consoleRead('keys?member=' + keys.team.key.ownerMemberId),
  'console workspace admin keys': consoleRead('keys', auth.teamAdmin),
  'console keys belonging to member': consoleRead('keys?workspace=' + teamId, auth.personal),
  'console member cannot see a different owner': consoleRead('keys?member=' + keys.team.key.ownerMemberId, auth.personal),
  'console member cannot see a different workspace': consoleRead('keys?workspace=ws_default', auth.personal),
  'console keys for key holder': consoleRead('keys', auth.report),
  'console key holder cannot escape by filter': consoleRead('keys?workspace=' + teamId, auth.report),
  'console keys for empty member': consoleRead('keys', auth.empty),
  'console status owner': consoleRead('status'),
  'console status read-only token': consoleRead('status', auth.token),
  'console status hides host for a workspace admin': consoleRead('status', auth.teamAdmin),
  'console status hides host for a key': consoleRead('status', auth.report),
  'console status with an unavailable buyer': async side => {
    side.buyer.statusCode = 503;
    try { return await consoleRead('status')(side); } finally { delete side.buyer.statusCode; }
  },
  'console branding before login': consoleRead('branding', {}),
  'console update owner': consoleRead('update'),
  'console update management token': consoleRead('update', auth.cli),
  'console default 30 days': async side => {
    const result = await consoleRead('usage?groupBy=day')(side);
    const { from, to, ...rest } = JSON.parse(result.body);
    assert.equal(to - from, 30 * 86_400_000);
    assert.ok(Math.abs(Date.now() - to) < 60_000);
    return { ...result, body: rest };
  },
  'console history': consoleRead('requests'),
  'console cursor with tied timestamps': async side => {
    const page = await consoleRead('requests?limit=1')(side);
    const { nextBefore } = JSON.parse(page.body);
    assert.ok(nextBefore);
    return { page, ...await consoleRead('requests?limit=2&before=' + nextBefore)(side) };
  },
  'console history bare cursor': consoleRead('requests?before=' + (reportTo - 5_000)),
  'console history search alias': consoleRead('requests?q=GPT-5&status=success'),
  'console router, routing fees and speed': consoleRead('requests?router=' + ROUTER),
  'console video charges': consoleRead('requests?model=clip-1'),
  'console literal wildcards': consoleRead('requests?q=%25&status=error'),
  'console literal underscore percent and backslash': consoleRead('requests?q=_%25%5C', auth.teamAdmin),
  'console scoped search by key label': consoleRead('requests?limit=1&q=PERSONAL', auth.teamAdmin),
  'console scoped history rejects an invisible key': consoleRead('requests?key=' + keys.team.key.id, auth.personal),
  'console scoped ties across keys': async side => {
    const path = 'requests?limit=1&workspace=' + teamId;
    const page = await consoleRead(path, auth.teamAdmin)(side);
    const { nextBefore, requests } = JSON.parse(page.body);
    assert.ok(nextBefore);
    const next = await consoleRead(path + '&before=' + nextBefore, auth.teamAdmin)(side);
    const last = JSON.parse(next.body);
    assert.equal(last.nextBefore, null);
    assert.deepEqual([...requests, ...last.requests].map(r => r.tag), ['own', 'other']);
    return { ...next, page };
  },
  'console numeric status': consoleRead('requests?status=429&workspace=' + teamId, auth.teamAdmin),
  'console owner alert deliveries': consoleRead('workspaces/ws_default/alerts/deliveries'),
  'console token alert deliveries': consoleRead('workspaces/ws_default/alerts/deliveries', auth.token),
  'console workspace admin delivery scope': consoleRead('workspaces/' + teamId + '/alerts/deliveries', auth.teamAdmin),
  'console export with router, spend, usage and video': consoleRead('usage/export.csv?limit=1'),
  'console export restricted to key': consoleRead('usage/export.csv?status=ok', auth.report),
  'console export scoped by workspace': consoleRead('usage/export.csv?workspace=' + teamId, auth.personal),
  'console export with no visible keys': consoleRead('usage/export.csv', auth.empty),
  'console detail on own key': consoleRead('requests/paid', auth.report),
  'console detail on workspace': consoleRead('requests/other?key=ignored', auth.teamAdmin),
  'console detail on member key': consoleRead('requests/own', auth.personal),
  'console detail on video': consoleRead('requests/create', auth.cli),
  'console totals': consoleRead(stats),
  'console key labels and split': consoleRead(stats + '&groupBy=key&splitBy=model', auth.token),
  'console workspace and members': consoleRead(stats + '&groupBy=workspace,member', auth.cli),
  'console hours and users': consoleRead(stats + '&groupBy=hour,user'),
  'console daily and peer': consoleRead(stats + '&groupBy=day,peer'),
  'console router filter': consoleRead(stats + '&router=' + ROUTER + '&groupBy=router'),
  'console partial hour starts inside activity': consoleRead(stats + '&from=' + (reportTo - 5_000) + '&groupBy=model'),
  'console partial hour ends inside activity': consoleRead('usage?from=0&to=' + (reportTo - 5_000) + '&groupBy=model'),
  'console partial hour scoped totals': consoleRead('usage?from=0&to=' + (reportTo - 5_000), auth.teamAdmin),
  'console partial hour and rollup combine': consoleRead('usage?from=0&groupBy=day,user&to=' + (reportTo - 5_000)),
  'console time split': consoleRead(stats + '&groupBy=model,hour'),
  'console member filter': consoleRead(stats + '&member=' + keys.team.key.ownerMemberId + '&groupBy=member'),
  'console admin workspace with split': consoleRead(stats + '&workspace=' + teamId + '&groupBy=key,model'),
  'console filtered usage for one permitted key': consoleRead(stats + '&key=' + keys.team.key.id + '&workspace=' + teamId + '&groupBy=day,model', auth.teamAdmin),
  'console single key': consoleRead('requests', auth.report),
  'console single key denies another key': consoleRead(stats + '&key=' + keys.report.key.id, auth.open),
  'console single key workspace outside scope': consoleRead('requests?workspace=' + teamId, auth.report),
  'console member own only': consoleRead('requests', auth.personal),
  'console member cannot expand scope': consoleRead(stats + '&key=' + keys.team.key.id, auth.personal),
  'console workspace admin': consoleRead('requests', auth.teamAdmin),
  'console workspace scoped totals': consoleRead(stats + '&workspace=' + teamId + '&groupBy=key', auth.teamAdmin),
  'console member with no keys': consoleRead('requests', auth.empty),
  'console role change with the same cookie': async side => {
    const requests = consoleRead('requests', auth.teamAdmin);
    const list = consoleRead('keys?workspace=' + teamId, auth.teamAdmin);
    assert.equal(JSON.parse((await list(side)).body).length, 2);
    const initial = await requests(side);
    assert.equal(JSON.parse(initial.body).requests.length, 2);
    const db = new DatabaseSync(join(side.dir, 'gateway', 'gateway.db'));
    try {
      db.prepare("UPDATE workspace_members SET role='member' WHERE workspace_id=? AND member_id=?").run(teamId, auth.teamAdminId);
    } finally { db.close(); }
    assert.deepEqual(JSON.parse((await list(side)).body), []);
    const profile = await consoleRead('auth/me', auth.teamAdmin)(side);
    assert.equal(JSON.parse(profile.body).me.workspaces[0].role, 'member');
    const changed = await requests(side);
    assert.deepEqual(JSON.parse(changed.body).requests, []);
    return changed;
  },
  'console streamed CSV includes every tie and escapes formulas': async side => {
    const db = new DatabaseSync(join(side.dir, 'gateway', 'gateway.db'));
    db.prepare("WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<2002) " +
      "INSERT INTO gateway_requests (tag,key_id,buyer_identity,started_at,finished_at,method,path,model,status,error_message) " +
      "SELECT 'page-'||n,key_id,buyer_identity,started_at,finished_at,method,path,'csv-test',429,? FROM gateway_requests,seq WHERE tag='paid'")
      .run('=data,"naïve"\r\nnext');
    db.close();
    const answer = await send(side.port, { method: 'GET', path: '/console/api/usage/export.csv?model=csv-test', headers: auth.report, hashOver: Infinity });
    if (process.env.CSV_BENCH) {
      const times = [];
      for (let i = 0; i < 21; i++) {
        const t = performance.now();
        const again = await send(side.port, { method: 'GET', path: '/console/api/usage/export.csv?model=csv-test', headers: auth.report, hashOver: Infinity });
        times.push(performance.now() - t);
        assert.equal(again.body, answer.body);
      }
      console.log(side.name, Buffer.byteLength(answer.body), 'bytes, median ms', times.sort((a,b) => a-b)[10]);
    }
    assert.equal(new Set(answer.body.match(/page-\d+/g)).size, 2002);
    assert.ok(answer.body.includes('"\u0027=data,""naïve""\r\nnext"'));
    assert.doesNotMatch(answer.body, /private/);
    return { ...answer, body: createHash('sha256').update(answer.body).digest('hex') };
  },
}, consolePolls: {
  'console public URL, live counters and disabled top-ups': async side => {
    const initial = await consoleRead('status')(side);
    assert.equal(JSON.parse(initial.body).buyer.peers, 7);
    side.buyer.peers = 12;
    const changed = await consoleRead('status')(side);
    const { buyer, exposure, x402 } = JSON.parse(changed.body);
    assert.equal(buyer.peers, 12);
    assert.equal(buyer.private, undefined);
    assert.equal(exposure.mode, 'public');
    assert.equal(x402, false);
    return { ...changed, initial };
  },
  'console role revoked while the buyer answers': async side => {
    const db = new DatabaseSync(join(side.dir, 'gateway', 'gateway.db'));
    const role = db.prepare('UPDATE members SET org_role=? WHERE id=?');
    const owner = keys.team.key.ownerMemberId;
    try {
      side.buyer.onStatus = () => role.run('member', owner);
      const reply = await consoleRead('status')(side);
      assert.equal(JSON.parse(reply.body).exposure.listenHost, null);
      return reply;
    } finally {
      delete side.buyer.onStatus;
      role.run('owner', owner);
      db.close();
    }
  },
  'console fresh installer release without a registry call': async side => {
    const reply = await consoleRead('update')(side);
    const info = JSON.parse(reply.body);
    assert.equal(info.available, true);
    assert.equal(info.checksDisabled, false);
    assert.equal(info.apply, 'console');
    assert.equal(side.buyer.checks ?? 0, 0);
    return reply;
  },
  'console installer download visible without a helper': async side => {
    const path = join(side.dir, 'status');
    writeFileSync(path, JSON.stringify({ state: 'ready', action: 'download', from: pins.cli, to: '0.2.0',
      startedAt: reportTo - 200, finishedAt: reportTo - 100, private: 'not for the console' }));
    try {
      const reply = await consoleRead('update')(side);
      const info = JSON.parse(reply.body);
      assert.equal(info.downloaded, '0.2.0');
      assert.equal(info.progress.private, undefined);
      return reply;
    } finally { rmSync(path); }
  },
}, consoleRefresh: {
  'console stale result starts a real check against the local registry': async side => {
    const read = consoleRead('update');
    await read(side);
    const refreshed = await until(async () => {
      const reply = await read(side);
      const { checkedAt, ...info } = JSON.parse(reply.body);
      if (checkedAt > 1 && info.latest === '0.2.1') return { ...reply, body: info };
    }, 5_000, 'a new registry result');
    assert.ok(side.buyer.checks > 0);
    if (side.name === 'blood') assert.match(readFileSync(side.log, 'utf8'), /helper started/);
    return refreshed;
  },
  'console running installer keeps its phase': async side => {
    const path = join(side.dir, 'status');
    writeFileSync(path, JSON.stringify({ state: 'running', action: 'download', startedAt: reportTo - 1_000, phase: 'downloading' }));
    try {
      const reply = await consoleRead('update')(side);
      const { checkedAt, ...info } = JSON.parse(reply.body);
      assert.equal(info.progress.phase, 'downloading');
      // When this case is run on its own the first registry check can still be in flight.
      return { ...reply, body: info.progress };
    } finally { rmSync(path); }
  },
}, consoleChanges: {
  'console branding changes without waiting': async side => {
    const change = async name => {
      const logo = 'data:image/svg+xml;base64,' + Buffer.from('<svg></svg>').toString('base64');
      const saved = await send(side.port, { method: 'PUT', path: '/console/api/settings/branding',
        headers: { ...auth.owner, 'x-antseed-console': '1', 'content-type': 'application/json' },
        body: JSON.stringify({ name, logo: name ? logo : null }) });
      assert.equal(saved.status, 200, saved.body);
      const read = await consoleRead('branding', {})(side);
      assert.equal(read.body, saved.body);
      return read;
    };
    const first = await change('Sample "α"');
    return { ...await change(null), first };
  },
  'console manual check keeps the official registry error': async side => {
    side.buyer.registryCode = 503;
    const checked = await send(side.port, { method: 'POST', path: '/console/api/update/check',
      headers: { ...auth.owner, 'x-antseed-console': '1', 'content-type': 'application/json' }, body: '{}' });
    assert.equal(checked.status, 200, checked.body);
    const read = await consoleRead('update')(side);
    assert.equal(read.body, checked.body);
    const { checkedAt, ...info } = JSON.parse(read.body);
    assert.ok(checkedAt > 0 && info.checkError.includes('503'));
    return { ...read, body: info };
  },
}, consoleFallback: {
  'hidden detail for unrelated key': consoleRead('requests/paid?key=' + keys.report.key.id, auth.open),
  'hidden detail for member': consoleRead('requests/other', auth.personal),
  'forbidden member alert history': consoleRead('workspaces/' + teamId + '/alerts/deliveries', auth.personal),
  'forbidden key alert history': consoleRead('workspaces/ws_default/alerts/deliveries', auth.report),
  'forbidden workspace if membership disappears during lookup': async side => {
    const db = new DatabaseSync(join(side.dir, 'gateway', 'gateway.db'));
    const remove = () => db.prepare('DELETE FROM workspace_members WHERE member_id=?').run(auth.teamAdminId);
    try {
      // Compare the final answer against Antseed after the change.
      if (side.name === 'official') remove();
      else side.buyer.onIdentities = req => {
        assert.equal(req.headers['x-antseed-gateway-auth'], side.buyer.secret());
        remove();
      };
      const reply = await consoleRead('workspaces/' + teamId, auth.teamAdmin)(side);
      assert.equal(db.prepare("SELECT wallet_address FROM workspaces WHERE buyer_identity='team'").get().wallet_address, null);
      return reply;
    } finally {
      delete side.buyer.onIdentities;
      db.close();
    }
  },
  'unsigned workspace': consoleRead('workspaces/ws_default', {}),
  'forbidden workspace detail': consoleRead('workspaces/ws_default', auth.personal),
  'forbidden workspace list for a key': consoleRead('workspaces', auth.open),
  'forbidden workspace for a key': consoleRead('workspaces/' + teamId, auth.report),
  'forbidden seller status for workspace member': consoleRead('seller/status', auth.personal),
  'forbidden seller status for key': consoleRead('seller/status', auth.report),
  'unsigned profile': consoleRead('auth/me', {}),
  'forbidden token profile': consoleRead('auth/me', auth.token),
  'revoked profile': consoleRead('auth/me', auth.revoked),
  'disabled member key list': consoleRead('keys', auth.disabled),
  'bad bearer overrides signed-in profile': consoleRead('auth/me', { ...auth.owner, authorization: 'Bearer invalid' }),
  'unsigned status': consoleRead('status', {}),
  'unsigned update': consoleRead('update', {}),
  'forbidden update for key': consoleRead('update', auth.report),
  'forbidden update for workspace admin': consoleRead('update', auth.teamAdmin),
  'revoked token owner on update': consoleRead('update', auth.unprivileged),
  'bad bearer overrides status cookie': consoleRead('status', { ...auth.owner, authorization: 'Bearer invalid' }),
  'unauthenticated': consoleRead('requests', {}),
  'expired key cookie': consoleRead(stats, auth.expired),
  'revoked key cookie': consoleRead('requests', auth.revoked),
  'disabled member cookie': consoleRead('requests', auth.disabled),
  'idle session': consoleRead('requests', auth.idle),
  'bad bearer overrides good cookie': consoleRead('requests', { ...auth.owner, authorization: 'Bearer invalid' }),
  'inactive token creator role': consoleRead('requests', auth.unprivileged),
  'expired management token': consoleRead(stats, auth.expiredToken),
  'forbidden workspace': consoleRead('requests?workspace=ws_default', auth.personal),
  'bad cursor': consoleRead('requests?before=xxx'),
  'bad grouping': consoleRead(stats + '&groupBy=day&splitBy=day'),
  'bad status': consoleRead('requests?status=okish'),
}, counts: {
  'count a short message': count(ask),
  'count after preset expansion': count({ ...ask, model: '@preset/support' }),
  'count an empty conversation': count({ messages: [], tools: [null, {}, 1, false] }),
  'count a large prompt': count({ ...ask, system: 'test '.repeat(20_000) }),
  'count long words and numbers crossing vector boundaries': count({ system: Array.from({ length: 128 }, (_, i) =>
    ' '.repeat(i) + '12345678912345678 ' + 'a'.repeat(i) + '.'.repeat(128 - i) + ' 123456789x !!! !!!!') }),
  'count nested duplicate fields': count(ask, { body: '{"messages":[{"name":"a","type":"tool_use","name":"long_name","text":"old","text":"new","content":["a","b"]}]}' }),
  'count a repeated field once': count(ask, { body: '{"messages":"first","mess\\u0061ges":["second",{"text":"end"}]}' }),
  'count combined text and tool calls': count({
    model: 'model-a', system: [{ text: 'system\ninstructions' }], messages: [
      { role: 'user', content: 'hello' }, { role: 'assistant', content: [
        { type: 'thinking', thinking: 'think about this', signature: 'not text' },
        { type: 'tool_use', name: 'read_file', input: { path: 'a/b"c', args: [1, true, false, -2, null] } },
        { type: 'tool_result', name: 'ignored', content: [[{ text: 'good' }], 'ok'] },
      ] },
    ], tools: [{ name: 'read_file', description: 'Open a file.', input_schema: {
      type: 'object', properties: { path: { type: 'string' } }, required: ['path'],
    } }],
  }),
  'count compact tool JSON escapes': count({ messages: [{ input: ['\u0000\n\b\r\t\f\\', '🔥', '漢字', '"', '<>&/\u2029'] }] }),
  'count CJK and supplementary characters': count({ messages: ['あいうえお カタカナ 한글 漢a🔥 ᄀ ㄱ ㋐ ㌀ ㇀ Ａ 𠀋😎😎'] }),
  'count language rules and first matching rule': count({ system: 'Übungen žluťoučký zażółć śśśśśśé Straße Æther Œuvres ČČČČČČČ' }),
  'count Unicode whitespace and control characters': count({ system: '123456789\u00851234567\u00a0yes\u3000ok\ufeffhi\u2000there\u2028okay\u2029x' }),
  'count repeated punctuation and long numbers': count({ system: ['12345678901234 1,000.99 !!! .... ?! /~_^% --+=', ...Array.from({ length: 128 }, (_, i) => String.fromCharCode(i).repeat(9))] }),
  'count with an alias and query string': count(ask, { path: '/messages/count_tokens?beta=1', chunked: true }),
  'count for a key with zero budget': count(ask, { key: keys.zero.secret }),
}, requests: {
  'health': one({ method: 'GET', path: '/healthz' }),
  'unknown route': one({ method: 'GET', path: '/v1/nope', key: keys.open.secret }),
  'only the head': one({ method: 'HEAD', path: '/v1/models', key: keys.open.secret }),
  'no key': one({ ...chat(ask) }),
  'wrong key': one({ key: 'sk-ant-nope', ...chat(ask) }),
  'revoked key': one({ key: keys.revoked.secret, ...chat(ask) }),
  'expired key': one({ key: keys.expired.secret, ...chat(ask) }),
  'key that expires later': one({ key: keys.soon.secret, ...chat(ask) }),
  'small letters in bearer': one({ headers: { authorization: `bearer ${keys.open.secret}`, 'content-type': 'application/json' }, body: JSON.stringify(ask) }),
  'spending authorization': one({ key: keys.open.secret, ...chat(ask, { 'x-antseed-spending-auth': 'x' }) }),
  'chat': one({ key: keys.open.secret, ...chat(ask) }),
  'chat without v1': one({ key: keys.open.secret, path: '/chat/completions?a=b', ...chat(ask) }),
  'chat with v1 twice': one({ key: keys.open.secret, path: '/v1/v1/chat/completions', ...chat(ask) }),
  'chat in capitals': one({ key: keys.open.secret, path: '/V1/Chat/Completions', ...chat(ask) }),
  'chunked request': one({ key: keys.open.secret, chunked: true, ...chat(ask) }),
  'large request': one({ key: keys.open.secret, ...chat({ ...ask, extra: 'y'.repeat(3_000_000) }) }),
  'request over the limit': one({ key: keys.open.secret, headers: { 'content-type': 'application/json', 'content-length': '67108865' }, body: '{' }),
  'empty request': one({ key: keys.open.secret, body: '' }),
  'broken json': one({ key: keys.open.secret, headers: { 'content-type': 'application/json' }, body: '{"model":' }),
  'expects continue': one({ key: keys.open.secret, ...chat(ask, { expect: '100-continue' }) }),
  'client headers': one({
    key: keys.open.secret, ...chat(ask, {
      'x-api-key': 'secret', cookie: 'a=b', origin: 'https://example.com', referer: 'https://example.com/x', 'x-forwarded-for': '1.2.3.4', 'sec-fetch-mode': 'cors', 'anthropic-version': '2023-06-01',
      'x-antseed-request-id': 'mine', 'x-antseed-attribution-tag': 'mine', 'x-antseed-buyer-identity': 'team', 'x-antseed-gateway-auth': 'guess', 'x-antseed-gateway-key': keys.team.key.id,
      'x-antseed-pin-peer': SELLER, 'user-agent': 'OpenAI/JS 4.0', 'x-custom': 'caf\xe9', te: 'trailers', 'x-antseed-end-user': 'someone',
    }),
  }),
  'originator': one({ key: keys.open.secret, ...chat(ask, { originator: 'Codex CLI rs' }) }),
  'messages': one({ key: keys.open.secret, path: '/v1/messages', ...chat({ ...ask, user: 'u-1' }, { 'x-test': 'anthropic' }) }),
  'count rejects a revoked key': count(ask, { key: keys.revoked.secret }),
  'count enforces the model list': count(ask, { key: keys.models.secret }),
  'count malformed JSON': count(ask, { body: '{"messages":[' }),
  'count unpaired surrogate': count({ system: '\ud800' }),
  'count JS rounds schema numbers': count(ask, { body: '{"tools":[{"input_schema":{"maximum":1.50}}]}' }),
  'count JS sorts schema keys': count({ tools: [{ input_schema: { '1': 'hi' } }] }),
  'count JS collapses duplicate arguments': count(ask, { body: '{"messages":[{"input":{"a":2,"a":3}}]}' }),
  'responses': one({ key: keys.open.secret, path: '/v1/responses', ...chat({ service: 'model-z', model: 'model-a', input: 'hi' }) }),
  'pinned seller': one({ key: keys.open.secret, ...chat({ ...ask, model: `${SELLER}@Model-A` }) }),
  'form': one({
    key: keys.open.secret, path: '/v1/images/edits', headers: { 'content-type': 'multipart/form-data; boundary=XX' },
    body: '--XX\r\ncontent-disposition: form-data; name="model"\r\n\r\nimage-1\r\n--XX\r\ncontent-disposition: form-data; name="image"; filename="a.png"\r\ncontent-type: image/png\r\n\r\nPNG\r\n--XX--\r\n',
  }),
  'form with other letters': one({
    key: keys.open.secret, path: '/v1/images/edits', headers: { 'content-type': 'multipart/form-data; boundary=XX' },
    body: '--XX\r\ncontent-disposition: form-data; name="modèle"\r\n\r\nno\r\n--XX\r\ncontent-disposition: form-data; name="模型"\r\n\r\nno\r\n--XX\r\ncontent-disposition: form-data; name="model"\r\n\r\nmodèle-1\r\n--XX--\r\n',
  }),
  'slow client after early hints and sized binary data': one({ key: keys.open.secret, pause: true, ...chat(ask, { 'x-test': 'sizedBinary' }) }),
  'slow client after many binary chunks': one({ key: keys.open.secret, pause: true, ...chat(ask, { 'x-test': 'chunkedBinary' }) }),
  'speech': one({ key: keys.open.secret, path: '/v1/audio/speech', ...chat({ model: 'voice', input: 'hi' }, { 'x-test': 'audio' }) }),
  'streamed': one({ key: keys.open.secret, ...chat({ ...ask, stream: true }, { 'x-test': 'sse' }) }),
  'plain JSON with escaped usage': one({ key: keys.open.secret, ...chat(ask, { 'x-test': 'escapedJson' }) }),
  'streamed with sparse nested and escaped usage': one({ key: keys.open.secret, ...chat({ ...ask, stream: true }, { 'x-test': 'sparseUsage' }) }),
  'streamed with a late error': one({ key: keys.open.secret, ...chat({ ...ask, stream: true }, { 'x-test': 'trailer' }) }),
  'stream that breaks': one({ key: keys.open.secret, ...chat({ ...ask, stream: true, n: 2 }, { 'x-test': 'broken' }) }),
  'answer that is too short': one({ key: keys.open.secret, ...chat(ask, { 'x-test': 'short' }) }),
  'buyer hangs up': one({ key: keys.open.secret, ...chat(ask, { 'x-test': 'hangup' }) }),
  'error answer': one({ key: keys.open.secret, ...chat(ask, { 'x-test': 'error' }) }),
  'error page': one({ key: keys.open.secret, ...chat(ask, { 'x-test': 'html' }) }),
  'free seller': one({ key: keys.open.secret, ...chat(ask, { 'x-test': 'free' }) }),
  'free allowance': one({ key: keys.open.secret, ...chat(ask, { 'x-test': 'covered' }) }),
  'router': one({ key: keys.open.secret, ...chat(ask, { 'x-test': 'router' }) }),
  'cookies and accents': one({ key: keys.open.secret, ...chat(ask, { 'x-test': 'cookies' }) }),
  'answer without a body': one({ key: keys.open.secret, ...chat(ask, { 'x-test': 'nothing' }) }),
  'large answer': one({ key: keys.open.secret, ...chat(ask, { 'x-test': 'big' }) }),
}, rules: {
  'out of credits': one({ key: keys.open.secret, ...chat(ask, { 'x-test': 'credits' }) }),
  'out of credits, team': one({ key: keys.team.secret, ...chat(ask, { 'x-test': 'credits' }) }),
  'other 402': one({ key: keys.open.secret, ...chat(ask, { 'x-test': 'creditsother' }) }),
  'long 402': one({ key: keys.open.secret, ...chat(ask, { 'x-test': 'creditslong' }) }),
  'client leaves early': async (side) => { const r = await send(side.port, { key: keys.open.secret, leaveAfter: 200, ...chat(ask, { 'x-test': 'never' }) }); await sleep(200); return r; },
  'models': one({ method: 'GET', path: '/v1/models', key: keys.open.secret }),
  'models without v1': one({ method: 'GET', path: '/models', key: keys.open.secret }),
  'one model': one({ method: 'GET', path: '/v1/models/Model%2FB', key: keys.open.secret }),
  'allowed models': one({ method: 'GET', path: '/v1/models', key: keys.models.secret }),
  'one allowed model': one({ method: 'GET', path: '/v1/models/model-b', key: keys.models.secret }),
  'one model that is not allowed': one({ method: 'GET', path: '/v1/models/model-a', key: keys.models.secret }),
  'model that is not allowed': one({ key: keys.models.secret, ...chat(ask) }),
  'allowed model': one({ key: keys.models.secret, ...chat({ ...ask, model: 'model-b' }) }),
  'no model named': one({ key: keys.models.secret, ...chat({ messages: [] }) }),
  'seller rules': one({ key: keys.sellers.secret, ...chat(ask) }),
  'saved list': one({ key: keys.listed.secret, ...chat(ask) }),
  'broken rules': one({ key: keys.brokenpolicy.secret, ...chat(ask) }),
  'confidential sellers only': one({ key: keys.open.secret, ...chat(ask, { 'x-antseed-require-tee': '1' }) }),
  'team key': one({ key: keys.team.secret, ...chat(ask) }),
  'preset': one({ key: keys.open.secret, ...chat({ ...ask, model: '@preset/support', temperature: 1 }) }),
  'preset for messages': one({ key: keys.open.secret, path: '/v1/messages', ...chat({ ...ask, model: '@preset/support', system: 'Short.' }) }),
  'unknown preset': one({ key: keys.open.secret, ...chat({ ...ask, model: '@preset/nope' }) }),
  'preset in a form': one({
    key: keys.open.secret, path: '/v1/images/edits', headers: { 'content-type': 'multipart/form-data; boundary=XX' },
    body: '--XX\r\ncontent-disposition: form-data; name="model"\r\n\r\n@preset/support\r\n--XX--\r\n',
  }),
  'free sellers only': one({ key: keys.freeonly.secret, ...chat(ask) }),
  'free sellers only, models': one({ method: 'GET', path: '/v1/models', key: keys.freeonly.secret }),
  'cap of zero': one({ key: keys.zero.secret, ...chat(ask) }),
  'cap of zero, models': one({ method: 'GET', path: '/v1/models', key: keys.zero.secret }),
  'owner cap of zero': one({ key: keys.ownerzero.secret, ...chat(ask) }),
  'old buyer, free sellers only': async (side) => {
    side.buyer.capabilities = [];
    try {
      return [await send(side.port, { key: keys.freeonly.secret, ...chat(ask) }), await send(side.port, { key: keys.zero.secret, ...chat(ask) }), await send(side.port, { method: 'GET', path: '/v1/models', key: keys.zero.secret })];
    } finally { side.buyer.capabilities = ['free-only-routing', 'video-budget']; }
  },
}, caps: {
  'cap with room': one({ key: keys.capped.secret, ...chat(ask) }),
  'cap that holds': async (side) => {
    // Each running request holds $0.30 of a $1 cap, and the one before this still does.
    const many = [1, 2, 3].map((n) => send(side.port, { key: keys.capped.secret, ...chat({ ...ask, n }, { 'x-test': 'slow' }) }));
    await sleep(150);
    const over = await send(side.port, { key: keys.capped.secret, ...chat(ask) });
    const answers = await Promise.all(many);
    return [answers.map((a) => a.status).sort(), over];
  },
  'cap that is reached': async (side) => {
    const first = await send(side.port, { key: keys.small.secret, ...chat(ask, { 'x-test-cost': '1000' }) });
    return first;
  },
  'cap that is spent': async (side) => {
    await until(() => side.rows(`SELECT total_usdc FROM spend_totals WHERE scope_id = '${keys.small.key.id}'`)[0]?.total_usdc > 0, 6_000, 'the payment');
    return send(side.port, { key: keys.small.secret, ...chat(ask) });
  },
  'payments': async (side) => {
    const before = side.rows('SELECT COUNT(*) AS n FROM ledger_entries')[0].n;
    await send(side.port, { key: keys.open.secret, ...chat(ask, { 'x-test-cost': '1234' }) });
    await send(side.port, { key: keys.open.secret, ...chat(ask, { 'x-test': 'router', 'x-test-cost': '77', 'x-test-purpose': 'routing' }) });
    await send(side.port, { key: keys.team.secret, ...chat(ask, { 'x-test-cost': '5' }) });
    side.buyer.spend({ tag: 'gw_unknown', amountUsdc: '9', buyerIdentity: 'default' });
    await until(() => side.rows('SELECT COUNT(*) AS n FROM ledger_entries')[0].n >= before + 3, 6_000, 'payments to be recorded');
    return side.rows('SELECT scope_kind, total_usdc FROM spend_totals ORDER BY scope_kind, scope_id, total_usdc');
  },
  'buyer that does not report': async (side) => {
    side.buyer.spends = false;
    await sleep(2_500);
    const answer = await send(side.port, { key: keys.capped.secret, ...chat(ask) });
    side.buyer.spends = true;
    await sleep(2_500);
    return answer;
  },
}, keyReads: {
  'key usage, credit, owner caps, uncapped periods and video holds': one({ method: 'GET', path: '/v1/key', key: keys.report.secret }),
  'key fresh, without passing through arbitrary parameters': one({ method: 'GET', path: '/KEY?identity=team&%66resh=%31&fresh=0', key: keys.report.secret, headers: { cookie: 'private', 'x-antseed-spending-auth': 'x' } }),
  'key on another wallet with no balance': one({ method: 'GET', path: '/v1/v1/key', key: keys.team.secret }),
  'key savings, split spend, served model, cached and free tokens': one({ method: 'GET', path: '/v1/key/savings', key: keys.report.secret }),
  'key savings with no matching usage': one({ method: 'GET', path: '/key/savings', key: keys.team.secret }),
  'key savings clamp cached input and floor savings at zero': one({ method: 'GET', path: '/v1/key/savings', key: keys['above-retail'].secret }),
  'revoked key savings': one({ method: 'GET', path: '/v1/key/savings', key: keys.revoked.secret }),
  'expired key status': one({ method: 'GET', path: '/v1/key', key: keys.expired.secret }),
  'key status while a request is in flight': async (side) => {
    const underway = send(side.port, { key: keys.capped.secret, ...chat(ask, { 'x-test': 'slow' }) });
    await until(() => side.buyer.requests.some(r => r.headers['x-test'] === 'slow'), 5_000, 'pending request');
    const status = await send(side.port, { method: 'GET', path: '/v1/key', key: keys.capped.secret });
    await underway;
    return status;
  },
  'incomplete buyer replies use the official helper': async (side) => {
    side.buyer.incompatible = true;
    const answers = await Promise.all(['/v1/key', '/v1/key/savings'].map(path => send(side.port, { method: 'GET', path, key: keys.report.secret })));
    side.buyer.incompatible = false;
    return answers;
  },
}, connections: {
  'buyer that starts again': async (side) => {
    await side.buyer.stop();
    const waiting = send(side.port, { key: keys.open.secret, ...chat(ask) });
    await sleep(1_200);
    await side.buyer.start();
    return waiting;
  },
  'buyer that is gone, client leaves': async (side) => {
    await side.buyer.stop();
    const r = await send(side.port, { key: keys.open.secret, leaveAfter: 700, ...chat(ask) });
    await side.buyer.start();
    await sleep(200);
    return r;
  },
  'old HTTP': async (side) => {
    const body = JSON.stringify(ask);
    const text = await sendRaw(side.port, `POST /v1/chat/completions HTTP/1.0\r\nauthorization: Bearer ${keys.open.secret}\r\ncontent-type: application/json\r\nx-test: sse\r\ncontent-length: ${body.length}\r\n\r\n${body}`);
    return { status: text.slice(0, 12), chunked: /transfer-encoding/i.test(text), body: text.slice(text.indexOf('\r\n\r\n') + 4) };
  },
  'two lengths': async (side) => {
    const text = await sendRaw(side.port, `POST /v1/chat/completions HTTP/1.1\r\nhost: x\r\ncontent-length: 3\r\ntransfer-encoding: chunked\r\n\r\n0\r\n\r\n`);
    return text.slice(0, 12);
  },
  'key page': async (side) => strip(await send(side.port, { method: 'GET', path: '/v1/key', key: keys.soon.secret })),
  'key page, no key': one({ method: 'GET', path: '/v1/key' }),
  'console page': async (side) => strip(await send(side.port, { method: 'GET', path: '/console/' })),
  'console without a session': async (side) => strip(await send(side.port, { method: 'GET', path: '/console/api/me' })),
  'unknown video job': one({ key: keys.open.secret, path: '/fal/v1/video/retrieve', ...chat({ model: 'clip-1', request_id: 'nope' }) }),
}, drops: {
  'retry after a drop': async (side) => [await send(side.port, { ...numbered, leaveOnData: true }), await send(side.port, numbered)],
  'retry after the answer ended': async (side) => {
    const first = await send(side.port, { ...numbered, leaveOnData: true });
    await sleep(1_200);
    return [first, await send(side.port, numbered), await send(side.port, numbered)];
  },
  'two drops': async (side) => [await send(side.port, { ...numbered, leaveOnData: true }), await send(side.port, { ...numbered, leaveOnData: true }), await send(side.port, numbered)],
  'another request after a drop': async (side) => [await send(side.port, { ...numbered, leaveOnData: true }), await send(side.port, { ...numbered, ...chat({ ...ask, n: 3 }, { 'x-test': 'numbered' }) })],
  'retry with other demands': async (side) => {
    const other = { ...numbered, headers: { ...numbered.headers, 'anthropic-beta': 'x' } };
    return [await send(side.port, { ...numbered, leaveOnData: true }), await send(side.port, other)];
  },
  'retry with another id': async (side) => {
    const again = { ...numbered, headers: { ...numbered.headers, 'x-stainless-retry-count': '1' } };
    return [await send(side.port, { ...numbered, leaveOnData: true }), await send(side.port, again)];
  },
  'retry with another key': async (side) => [await send(side.port, { ...numbered, leaveOnData: true }), await send(side.port, { ...numbered, key: keys.team.secret })],
  'the same twice at once': async (side) => {
    const both = await Promise.all([send(side.port, numbered), send(side.port, numbered)]);
    return both.map((r) => r.body).sort();
  },
  'retry after a late error': async (side) => {
    const late = { key: keys.open.secret, ...chat({ ...ask, stream: true }, { 'x-test': 'trailer' }) };
    return [await send(side.port, late), await send(side.port, late)];
  },
  'retry of a large answer': async (side) => {
    const large = { key: keys.open.secret, ...chat({ ...ask, stream: true }, { 'x-test': 'numberedbig' }) };
    return [await send(side.port, { ...large, leaveOnData: true }), await send(side.port, large)];
  },
  'nothing was cancelled': async (side) => side.buyer.cancelled,
}, patience: {
  'drop without a retry': async (side) => {
    const r = await send(side.port, { key: keys.open.secret, leaveOnData: true, ...chat({ ...ask, stream: true }, { 'x-test': 'endless' }) });
    await sleep(28_000);
    const early = side.buyer.cancelled;
    await sleep(4_000);
    return { r, early, late: side.buyer.cancelled };
  },
} };

/** Where this gateway differs on purpose, and what it has to answer there. */
const onPurpose = {
  // Antseed's gateway goes on without a policy it can't read, which would lift a restriction.
  'broken rules': (answer) => answer.status === 500 && answer.body.includes('internal_error'),
};

/** Leaves out what differs between two runs of the same program. */
function strip(answer) {
  if (!answer.headers) return answer;
  const headers = { ...answer.headers };
  for (const name of ['etag', 'last-modified']) delete headers[name];
  return { ...answer, headers };
}

const drop = new Set(['date', 'connection', 'keep-alive', 'transfer-encoding', 'content-length',
  // Answered here. Antseed's gateway answers it too, and passes it on as well.
  'expect']);
function tidy(value, side) {
  const text = JSON.stringify(value, (name, v) => {
    if (v && typeof v === 'object' && !Array.isArray(v) && ('host' in v || 'content-type' in v || 'date' in v)) {
      return Object.fromEntries(Object.entries(v).filter(([k]) => !drop.has(k)).sort(([a], [b]) => (a < b ? -1 : 1)));
    }
    return v;
  }) ?? 'null';
  return JSON.parse(text.replaceAll(/gw_[0-9a-f-]{36}/g, 'TAG').replaceAll(`127.0.0.1:${side.buyer.port}`, 'BUYER').replaceAll(`:${side.port}`, ':PORT')
    .replaceAll(side.buyer.secret() || '\0', 'SECRET'));
}

const LOG = `SELECT r.method, r.path, r.model, r.seller_peer_id, r.status, r.buyer_request_id, r.error_code, r.error_message, r.end_user, r.key_id, r.buyer_identity, r.workspace_id, r.member_id,
  r.usage_input_tokens, r.usage_cached_input_tokens, r.usage_output_tokens, r.first_token_ms, r.served_free, r.router_peer_id, r.router_service, r.router_rank, r.served_model, r.route_selection,
  r.finished_at IS NOT NULL AS finished, r.latency_ms IS NOT NULL AS timed, r.tokens_per_second IS NOT NULL AS paced, r.request_body, r.response_body,
  CASE WHEN r.router_rank IS NULL THEN NULL ELSE r.latency_ms END AS said_latency FROM gateway_requests r ORDER BY r.rowid`;
const LEDGER = `SELECT kind, key_id, buyer_identity, amount_usdc, external_ref, seller_peer_id, input_tokens, cached_input_tokens, output_tokens, created_at, workspace_id, member_id, model, end_user, routing_fee,
  router_peer_id, served_model FROM ledger_entries ORDER BY rowid`;

const show = (value) => JSON.stringify(value, null, 1).split('\n').map((line) => `      ${line}`).join('\n');

/** Runs one group on its own pair of gateways. Returns how many cases differ, and what to print. */
async function runGroup(group, cases, names, ports) {
  const lines = [];
  let failed = 0;
  const sides = [new Side('official', group), new Side('blood', group)];
  await Promise.all(sides.map((side, i) => side.start(ports[i])));
  // Requests that depend on what the buyer said about itself need that first.
  await sleep(1_000);
  const differ = (name, what, [a, b]) => {
    if (isDeepStrictEqual(a, b)) return false;
    lines.push(`  ${what} differs in "${name}"`);
    if (Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.length > 1) {
      for (let i = 0; i < a.length; i++) if (!isDeepStrictEqual(a[i], b[i])) lines.push(`    [${i}] official:\n${show(a[i])}\n    [${i}] blood:\n${show(b[i])}`);
    } else lines.push(`    official:\n${show(a)}\n    blood:\n${show(b)}`);
    return true;
  };
  for (const name of names) {
    const began = Date.now();
    const seen = sides.map((side) => side.buyer.requests.length);
    const logged = sides.map((side) => side.rows('SELECT COUNT(*) AS n FROM gateway_requests')[0].n);
    const answers = await Promise.all(sides.map(async (side) => {
      try { return tidy(await cases[name](side), side); } catch (error) { return { thrown: error.message }; }
    }));
    // The log is written when the answer ends, which can be a moment after the client has it all.
    await sleep(30);
    await Promise.all(sides.map((side) => until(() => side.rows('SELECT COUNT(*) AS n FROM gateway_requests WHERE finished_at IS NULL')[0].n === 0, 3_000, 'the log').catch(() => {})));
    const calls = sides.map((side, i) => tidy(side.buyer.requests.slice(seen[i]).filter((r) => !r.url.startsWith('/_antseed/')), side));
    if (group === 'patience') {
      for (const answer of answers) assert.deepEqual(answer, { r: { left: true }, early: 0, late: 1 });
    }
    if (group === 'counts') {
      assert.equal(answers[0].status, 200, name);
      const paths = calls.map(list => list.map(r => r.method + ' ' + r.url.split('?')[0]));
      assert.deepEqual(calls.map(list => list.length), [1, 0], name + ' ' + JSON.stringify(paths));
    }
    const wrong = onPurpose[name] ? !onPurpose[name](answers[1]) : [
      differ(name, 'the answer', answers),
      // What the alerts of Antseed's own gateway ask is no part of a request.
      group !== 'counts' && differ(name, 'what the buyer got', calls),
      differ(name, 'the log', sides.map((side, i) => tidy(side.rows(LOG).slice(logged[i]), side))),
    ].some(Boolean);
    if (group.startsWith('console')) {
      for (const answer of answers) {
        const expected = name === 'console key peer labels still denied' ? 403 : group !== 'consoleFallback' ? 200 : name.startsWith('hidden ') ? 404 : name.startsWith('forbidden ') ? 403 : name.startsWith('bad ') && !name.includes('bearer') ? 400 : 401;
        assert.equal(answer.status, expected, name + ' ' + (answer.thrown ?? ''));
      }
      if (group === 'consoleReads' || group === 'consolePolls' || group === 'consoleFiles') assert.doesNotMatch(readFileSync(sides[1].log, 'utf8'), /helper started/, name);
    }
    if (group === 'keyReads') {
      const [official, blood] = sides;
      assert.ok(!answers[0].thrown && !answers[1].thrown, name);
      assert.equal(official.buyer.keyReads.length, 0);
      if (name.startsWith('incomplete')) {
        assert.match(readFileSync(blood.log, 'utf8'), /helper started/);
      } else {
        assert.doesNotMatch(readFileSync(blood.log, 'utf8'), /helper started/);
      }
      if (name.startsWith('key fresh')) assert.equal(blood.buyer.keyReads.at(-1), '/_antseed/key-wallet?identity=default&fresh=1');
    }
    if (wrong) failed += 1;
    const took = Date.now() - began;
    lines.push(`${wrong ? 'FAIL' : 'ok  '} ${name}${onPurpose[name] ? ' (differs on purpose)' : ''}${took > 2_000 ? ` (${(took / 1000).toFixed(1)} s)` : ''}`);
  }
  if (!only && differ(group, 'the ledger', sides.map((side) => tidy(side.rows(LEDGER), side)))) failed += 1;
  if ((!only || only === group) && ['rules', 'caps', 'requests'].includes(group)) {
    const alerts = readFileSync(sides[1].log, 'utf8').split('\n').filter(line => line.startsWith('[gateway:alert] '))
      .map(line => JSON.parse(line.slice('[gateway:alert] '.length)));
    if (group === 'requests') assert.deepEqual(alerts, []);
    else {
      assert.ok(alerts.some(a => a.event === 'spend_feed.changed' && a.state === 'reporting'));
      const events = alerts.filter(a => a.event !== 'spend_feed.changed').map(({ at, ...event }) => event);
      if (group === 'caps') {
        assert.deepEqual(events, [{ event: 'limit.reached', workspaceId: keys.small.key.workspaceId, keyId: keys.small.key.id, level: 'key', period: 'total', resetsAt: null }]);
      } else {
        const { resetsAt, ...zero } = events.pop();
        assert.equal(new Date(resetsAt).getUTCDate(), 1);
        assert.deepEqual(zero, { event: 'limit.reached', workspaceId: keys.zero.key.workspaceId, keyId: keys.zero.key.id, level: 'key', period: 'monthly' });
        assert.deepEqual(events, [keys.open, keys.team].map(k => ({ event: 'balance.exhausted', workspaceId: k.key.workspaceId })));
      }
    }
  }
  if (group === 'consoleReads' && (!only || only === group)) {
    const blood = sides[1];
    assert.doesNotMatch(readFileSync(blood.log, 'utf8'), /helper started/);
    assert.equal(blood.rows('SELECT COUNT(*) AS n FROM admin_tokens WHERE last_used_at IS NOT NULL')[0].n, 2);
    assert.ok(blood.rows('SELECT MAX(last_seen_at) AS latest FROM auth_sessions')[0].latest > reportTo - 60_000);
    assert.ok(blood.buyer.requests.every(r => !r.url.startsWith('/console') && !r.headers.cookie));
  }
  lines.push(`memory: official ${(await sides[0].memory()).toFixed(1)} MiB, blood ${(await sides[1].memory()).toFixed(1)} MiB`);
  for (const side of sides) side.child.kill('SIGTERM');
  await until(() => sides.every((side) => side.exited !== undefined), 40_000, 'both to stop').catch((error) => { lines.push(error.message); failed += 1; });
  for (const side of sides) await side.buyer.stop();
  return { failed, lines };
}

let total = 0;
let failed = 0;
const selected = [];
for (const [group, cases] of Object.entries(groups)) {
  const names = Object.keys(cases).filter((name) => !only || group === only || name.includes(only));
  if (names.length === 0) continue;
  total += names.length;
  selected.push({ group, cases, names });
}
const ports = await portPairs(2 * selected.length);
await Promise.all(selected.map(async ({ group, cases, names }, i) => {
  const done = await runGroup(group, cases, names, ports.slice(2 * i, 2 * i + 2));
  failed += done.failed;
  console.log(`${group}\n${done.lines.map((line) => `  ${line}`).join('\n')}`);
}));
console.log(`${total} cases, ${failed} different`);
process.exit(failed === 0 ? 0 : 1);
