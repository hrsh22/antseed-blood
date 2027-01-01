#!/usr/bin/env node
// Runs Antseed's own gateway and this one side by side, sends both the same requests, and compares what
// clients get, what the buyer gets, and what ends up in the database. The buyer is a fake one, so nothing
// is bought. Both run in a home of their own and never touch ~/.antseed.
//
//   node tools/compare.mjs <antseed checkout, built> [build/gateway] [only this group or case]
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, createWriteStream, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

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
const freePort = () => new Promise((done) => {
  const server = net.createServer().listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => done(port)); });
});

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

class Buyer {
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
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ identities: [{ name: 'default', address: `0x${'1'.repeat(40)}` }, { name: 'team', address: `0x${'2'.repeat(40)}` }] }));
      return;
    }
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      this.requests.push({ method: req.method, url: req.url, headers: req.headers, body: body.length > 4_096 ? `${body.length} bytes` : body.toString('utf8') });
      const tag = req.headers['x-antseed-attribution-tag'];
      const cost = req.headers['x-test-cost'];
      if (cost) this.spend({ tag, amountUsdc: cost, buyerIdentity: req.headers['x-antseed-buyer-identity'] ?? 'default', purpose: req.headers['x-test-purpose'] });
      const wanted = req.headers['x-test'];
      if (wanted) {
        res.once('close', () => { if (!res.writableFinished) this.cancelled += 1; });
        void ANSWERS[wanted](res, this);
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

function send(port, { method = 'POST', path = '/v1/chat/completions', key, headers = {}, body, leaveAfter, chunked = false }) {
  return new Promise((done) => {
    const req = http.request({
      host: '127.0.0.1', port, path, method, agent: false,
      headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(body !== undefined && !chunked ? { 'content-length': Buffer.byteLength(body) } : {}), ...headers },
    });
    const left = leaveAfter === undefined ? null : setTimeout(() => { req.destroy(); done({ left: true }); }, leaveAfter);
    req.on('error', (error) => done({ error: error.code ?? error.message }));
    req.on('response', (res) => {
      const chunks = [];
      const finish = (whole) => {
        clearTimeout(left);
        const data = Buffer.concat(chunks);
        done({ status: res.statusCode, headers: res.headers, whole, body: data.length > 20_000 ? `${data.length} bytes, ${createHash('sha256').update(data).digest('hex')}` : data.toString('utf8') });
      };
      res.on('data', (chunk) => chunks.push(chunk));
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
const { GatewayStore } = await load('apps/cli/dist/gateway/store.js');
const cli = join(upstream, 'apps/cli/dist/cli/index.js');
const official = join(root, 'antseed');
writeFileSync(official, `#!/bin/sh\nexec "${process.execPath}" "${cli}" "$@"\n`);
chmodSync(official, 0o755);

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
  store.createPreset({ slug: 'support', name: 'Support', workspaceId: null, model: 'model-a', routingPolicy: { allowedPeerIds: [SELLER] }, systemPrompt: 'Be kind.', params: { temperature: 0.25, max_tokens: 50, user: 'preset-user' } });
  store.close();
  const db = new DatabaseSync(join(seed, 'gateway', 'gateway.db'));
  db.prepare("UPDATE api_keys SET routing_policy = '{\"allowedPeerIds\":7}' WHERE id = ?").run(keys.brokenpolicy.key.id);
  db.close();
}

class Side {
  constructor(name, group) { this.name = name; this.group = group; this.dir = join(root, group, name); this.home = join(root, group, `${name}-home`); this.log = join(root, `${group}-${name}.log`); }

  async start() {
    cpSync(seed, this.dir, { recursive: true });
    if (this.group === 'requests') {
      const db = new DatabaseSync(join(this.dir, 'gateway', 'gateway.db'));
      db.prepare("INSERT INTO settings (key, value) VALUES ('observability', ?)").run(JSON.stringify({ logContent: true }));
      db.close();
    }
    mkdirSync(this.home, { recursive: true });
    writeFileSync(join(this.dir, 'config.json'), '{}');
    this.port = await freePort();
    this.buyer = new Buyer(await freePort(), () => { try { return readFileSync(join(this.dir, 'gateway/buyer-control.secret'), 'utf8').trim(); } catch { return ''; } });
    await this.buyer.start();
    await this.launch();
  }

  async launch() {
    const shared = ['--data-dir', this.dir, '--config', join(this.dir, 'config.json')];
    const options = ['--no-buyer', '--port', String(this.port), '--buyer-port', String(this.buyer.port)];
    const [command, args] = this.name === 'official'
      ? [process.execPath, [cli, ...shared, 'gateway', 'start', ...options]]
      : [resolve(program), [...shared, ...options, '--antseed', official]];
    const env = { ...process.env, HOME: this.home, ANTSEED_TELEMETRY_DISABLED: '1', ANTSEED_SKIP_PLUGIN_UPDATE_CHECK: '1', NO_UPDATE_NOTIFIER: '1', DO_NOT_TRACK: '1' };
    this.child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    children.push(this.child);
    const log = createWriteStream(this.log, { flags: 'a' });
    this.child.stdout.pipe(log, { end: false });
    this.child.stderr.pipe(log, { end: false });
    this.child.once('exit', (code, signal) => { this.exited = signal ?? code; });
    await until(async () => {
      if (this.exited !== undefined) throw new Error(`${this.name} ended (${this.exited}):\n${readFileSync(this.log, 'utf8')}`);
      const answer = await send(this.port, { method: 'GET', path: '/healthz' });
      return answer.status === 200;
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

/** Groups that don't depend on each other. Each runs on its own pair of gateways, all at once. */
const numbered = { get key() { return keys.open.secret; }, ...chat({ ...ask, stream: true }, { 'x-test': 'numbered' }) };
const groups = { requests: {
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
  'count tokens': one({ key: keys.open.secret, path: '/v1/messages/count_tokens', ...chat(ask) }),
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
  'speech': one({ key: keys.open.secret, path: '/v1/audio/speech', ...chat({ model: 'voice', input: 'hi' }, { 'x-test': 'audio' }) }),
  'streamed': one({ key: keys.open.secret, ...chat({ ...ask, stream: true }, { 'x-test': 'sse' }) }),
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
  'retry after a drop': async (side) => [await send(side.port, { ...numbered, leaveAfter: 200 }), await send(side.port, numbered)],
  'retry after the answer ended': async (side) => {
    const first = await send(side.port, { ...numbered, leaveAfter: 200 });
    await sleep(1_200);
    return [first, await send(side.port, numbered), await send(side.port, numbered)];
  },
  'two drops': async (side) => [await send(side.port, { ...numbered, leaveAfter: 200 }), await send(side.port, { ...numbered, leaveAfter: 200 }), await send(side.port, numbered)],
  'another request after a drop': async (side) => [await send(side.port, { ...numbered, leaveAfter: 200 }), await send(side.port, { ...numbered, ...chat({ ...ask, n: 3 }, { 'x-test': 'numbered' }) })],
  'retry with other demands': async (side) => {
    const other = { ...numbered, headers: { ...numbered.headers, 'anthropic-beta': 'x' } };
    return [await send(side.port, { ...numbered, leaveAfter: 200 }), await send(side.port, other)];
  },
  'retry with another id': async (side) => {
    const again = { ...numbered, headers: { ...numbered.headers, 'x-stainless-retry-count': '1' } };
    return [await send(side.port, { ...numbered, leaveAfter: 200 }), await send(side.port, again)];
  },
  'retry with another key': async (side) => [await send(side.port, { ...numbered, leaveAfter: 200 }), await send(side.port, { ...numbered, key: keys.team.secret })],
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
    return [await send(side.port, { ...large, leaveAfter: 60 }), await send(side.port, large)];
  },
  'nothing was cancelled': async (side) => side.buyer.cancelled,
}, patience: {
  'drop without a retry': async (side) => {
    const r = await send(side.port, { key: keys.open.secret, leaveAfter: 200, ...chat({ ...ask, stream: true }, { 'x-test': 'endless' }) });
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
async function runGroup(group, cases, names) {
  const lines = [];
  let failed = 0;
  const sides = [new Side('official', group), new Side('blood', group)];
  await Promise.all(sides.map((side) => side.start()));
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
    const wrong = onPurpose[name] ? !onPurpose[name](answers[1]) : [
      differ(name, 'the answer', answers),
      // What the alerts of Antseed's own gateway ask is no part of a request.
      differ(name, 'what the buyer got', sides.map((side, i) => tidy(side.buyer.requests.slice(seen[i]).filter((r) => !r.url.startsWith('/_antseed/')), side))),
      differ(name, 'the log', sides.map((side, i) => tidy(side.rows(LOG).slice(logged[i]), side))),
    ].some(Boolean);
    if (wrong) failed += 1;
    const took = Date.now() - began;
    lines.push(`${wrong ? 'FAIL' : 'ok  '} ${name}${onPurpose[name] ? ' (differs on purpose)' : ''}${took > 2_000 ? ` (${(took / 1000).toFixed(1)} s)` : ''}`);
  }
  if (!only && differ(group, 'the ledger', sides.map((side) => tidy(side.rows(LEDGER), side)))) failed += 1;
  lines.push(`memory: official ${(await sides[0].memory()).toFixed(1)} MiB, blood ${(await sides[1].memory()).toFixed(1)} MiB`);
  for (const side of sides) side.child.kill('SIGTERM');
  await until(() => sides.every((side) => side.exited !== undefined), 40_000, 'both to stop').catch((error) => { lines.push(error.message); failed += 1; });
  for (const side of sides) await side.buyer.stop();
  return { failed, lines };
}

let total = 0;
let failed = 0;
await Promise.all(Object.entries(groups).map(async ([group, cases]) => {
  const names = Object.keys(cases).filter((name) => !only || group === only || name.includes(only));
  if (names.length === 0) return;
  total += names.length;
  const done = await runGroup(group, cases, names);
  failed += done.failed;
  console.log(`${group}\n${done.lines.map((line) => `  ${line}`).join('\n')}`);
}));
console.log(`${total} cases, ${failed} different`);
process.exit(failed === 0 ? 0 : 1);
