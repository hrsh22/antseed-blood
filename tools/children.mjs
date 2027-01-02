#!/usr/bin/env node
// Checks how the gateway looks after the programs it starts: the buyer, which it restarts and stops, and
// Antseed's own gateway, which it runs only while someone needs it. Both are stand-ins. The
// real Antseed is only used to make a database.
//
//   node tools/children.mjs <antseed checkout, built> [build/gateway]
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { portPairs } from './ports.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- the stand-in for Antseed's own program ---

if (process.env.STAND_IN === '1') {
  const args = process.argv.slice(2);
  const option = (name) => args[args.indexOf(name) + 1];
  const note = (what) => writeFileSync(join(option('--data-dir'), 'events'), `${JSON.stringify(what)}\n`, { flag: 'a' });
  const isBuyer = args.includes('buyer');
  const name = isBuyer ? 'buyer' : 'gateway';
  note({ name, started: args, env: Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith('ANTSEED_') || k === 'NODE_OPTIONS')) });
  const plan = existsSync(join(option('--data-dir'), 'plan')) ? readFileSync(join(option('--data-dir'), 'plan'), 'utf8').trim() : '';
  if (isBuyer && plan === 'fail') process.exit(3);
  let said = '';
  if (!isBuyer || process.env.ANTSEED_PASSPHRASE_STDIN === '1') {
    process.stdin.on('data', (d) => { said += d; });
    process.stdin.on('end', () => {
      note({ name, stdin: said });
      if (!isBuyer) process.exit(0);
    });
  }
  const server = http.createServer((req, res) => {
    if (req.url === '/exit-75') { res.end('ok', () => process.exit(75)); return; }
    if (req.url === '/exit-1') { res.end('ok', () => process.exit(1)); return; }
    if (req.url.startsWith('/_antseed/attributed-spend')) { res.end(JSON.stringify({ bootId: 'b', oldestSeq: 1, cursor: 0, events: [], capabilities: [] })); return; }
    if (req.url.startsWith('/_antseed/route-preview')) { res.end('{"candidates":[]}'); return; }
    if (isBuyer && plan === 'reads' && req.url.startsWith('/_antseed/key-')) {
      note({ name, read: req.url });
      res.end(JSON.stringify(req.url.endsWith('prices')
        ? { version: 1, prices: null }
        : { version: 1, identity: 'default', address: null, balance: null }));
      return;
    }
    res.end(`${name} ${req.url}`);
  });
  setTimeout(() => server.listen(Number(option('--port')), '127.0.0.1'), isBuyer ? 50 : 300);
  process.on('SIGTERM', () => { note({ name, signal: 'SIGTERM' }); process.exit(0); });
} else {
  await main();
}

// --- the checks ---

async function main() {
  const [upstream, program = 'build/gateway'] = process.argv.slice(2);
  if (!upstream) {
    console.error('usage: node tools/children.mjs <antseed checkout, built> [build/gateway]');
    process.exit(2);
  }
  const root = mkdtempSync(join(tmpdir(), 'antseed-blood-children-'));
  process.on('exit', () => rmSync(root, { recursive: true, force: true }));
  const { GatewayStore } = await import(pathToFileURL(resolve(upstream, 'apps/cli/dist/gateway/store.js')).href);
  const store = new GatewayStore(join(root, 'made'));
  const { secret, key } = store.createKey({ label: 'test', limits: { daily: null, weekly: null, monthly: null, total: null }, expiresAt: null });
  store.close();
  const database = join(root, 'made/gateway/gateway.db');
  const stand = join(root, 'antseed');
  writeFileSync(stand, `#!/bin/sh\nSTAND_IN=1 exec "${process.execPath}" "${fileURLToPath(import.meta.url)}" "$@"\n`);
  chmodSync(stand, 0o755);

  const get = (port, path, headers = {}) => new Promise((done) => {
    http.get({ host: '127.0.0.1', port, path, headers, agent: false }, (res) => { let body = ''; res.on('data', (d) => { body += d; }); res.on('end', () => done({ status: res.statusCode, body })); res.on('error', () => done({})); }).on('error', (e) => done({ error: e.code }));
  });
  const until = async (check, ms, what) => { const end = Date.now() + ms; for (;;) { const v = await check(); if (v) return v; assert.ok(Date.now() < end, `waited too long for ${what}`); await sleep(20); } };

  const run = (name, { env = {}, plan, before, antseed = stand, args = [] } = {}, check) => async ({ port, buyer }) => {
    const dir = join(root, name.replaceAll(' ', '-'));
    mkdirSync(join(dir, 'gateway'), { recursive: true });
    cpSync(database, join(dir, 'gateway/gateway.db'));
    if (plan) writeFileSync(join(dir, 'plan'), plan);
    const t = { dir, port, buyer, log: '' };
    t.events = () => (existsSync(join(dir, 'events')) ? readFileSync(join(dir, 'events'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
    t.starts = (who) => t.events().filter((e) => e.name === who && e.started).length;
    await before?.(t);
    const child = spawn(resolve(program), ['--data-dir', dir, '--config', join(dir, 'config.json'), '--port', String(t.port), '--buyer-port', String(t.buyer), '--antseed', antseed, ...args],
      { env: { PATH: process.env.PATH, HOME: dir, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (d) => { t.log += d; });
    t.exited = new Promise((done) => child.once('exit', (code, signal) => { t.code = signal ?? code; done(); }));
    t.stop = async () => { child.kill('SIGTERM'); await Promise.race([t.exited, sleep(20_000)]); assert.equal(t.code, 0, `it stops cleanly:\n${t.log}`); };
    t.child = child;
    try {
      await check(t);
      if (t.code === undefined) await t.stop();
      console.log(`ok   ${name}`);
      return 0;
    } catch (error) {
      console.log(`FAIL ${name}: ${error.message}\n${t.log}`);
      child.kill('SIGKILL');
      return 1;
    }
  };

  const healthy = (t) => until(async () => (await get(t.port, '/healthz')).status === 200, 10_000, 'the gateway');
  const cases = [
    run('a buyer is started, restarted and stopped', { env: { ANTSEED_PASSPHRASE: 'open sesame', NODE_OPTIONS: '--no-warnings' } }, async (t) => {
      await healthy(t);
      const [first] = t.events();
      assert.deepEqual(first.started.slice(-4), ['buyer', 'start', '--port', String(t.buyer)]);
      assert.equal(first.env.ANTSEED_SUPERVISED, '1');
      assert.equal(first.env.NODE_OPTIONS, '--no-warnings --max-semi-space-size=2', 'it keeps less memory for itself');
      assert.equal(first.env.ANTSEED_TELEMETRY_HOST, 'gateway');
      assert.equal(first.env.ANTSEED_PASSPHRASE, undefined, 'the passphrase is not in the environment');
      assert.equal(t.events().find((e) => e.stdin !== undefined)?.stdin, 'open sesame\n');
      assert.equal(readFileSync(join(t.dir, 'gateway/buyer-port'), 'utf8'), `${t.buyer}\n`);
      await get(t.buyer, '/exit-75');
      await until(() => t.starts('buyer') === 2, 5_000, 'the second start');
      await until(async () => (await get(t.buyer, '/x')).status === 200, 5_000, 'the buyer');
      await get(t.buyer, '/exit-1');
      await until(() => t.starts('buyer') === 3, 5_000, 'the third start');
      assert.match(t.log, /the buyer exited \(code 1\); restarting it/);
      await until(async () => (await get(t.buyer, '/x')).status === 200, 5_000, 'the buyer');
      await t.stop();
      assert.deepEqual(t.events().at(-1), { name: 'buyer', signal: 'SIGTERM' });
      assert.ok(!existsSync(join(t.dir, 'gateway/buyer-port')));
    }),
    run('a buyer that keeps failing is left alone', { plan: 'fail' }, async (t) => {
      await until(() => t.log.includes('not restarting it'), 10_000, 'giving up');
      await sleep(1_500);
      assert.equal(t.starts('buyer'), 3);
    }),
    run('someone else\'s buyer is used, and replaced when it goes', {
      before: async (t) => {
        t.other = http.createServer((req, res) => { res.setHeader('connection', 'close'); res.end('{"candidates":[],"bootId":"b","events":[]}'); });
        await new Promise((done) => t.other.listen(t.buyer, '127.0.0.1', done));
      },
    }, async (t) => {
      await healthy(t);
      assert.match(t.log, /using the buyer already running/);
      await sleep(300);
      assert.equal(t.starts('buyer'), 0);
      t.other.closeAllConnections();
      t.other.close();
      await until(() => t.starts('buyer') === 1, 15_000, 'taking over');
    }),
    run('Antseed\'s own gateway runs on demand', { env: { NODE_OPTIONS: '--max-semi-space-size=16' } }, async (t) => {
      await healthy(t);
      assert.equal(t.starts('gateway'), 0);
      const both = await Promise.all([get(t.port, '/console/a?b=c'), get(t.port, '/console/d')]);
      assert.deepEqual(both.map((a) => a.body), ['gateway /console/a?b=c', 'gateway /console/d']);
      assert.equal(t.starts('gateway'), 1);
      const start = t.events().find((e) => e.name === 'gateway');
      assert.ok(start.started.includes('--no-buyer'));
      assert.equal(start.env.NODE_OPTIONS, '--max-semi-space-size=16', 'a size that is set stays');
      assert.equal(start.env.ANTSEED_GATEWAY_STOP_ON_STDIN_CLOSE, '1');
      assert.equal(start.env.ANTSEED_GATEWAY_PARENT_PID, String(t.child.pid));
      await t.stop();
      assert.ok(t.events().some((e) => e.name === 'gateway' && e.stdin !== undefined), 'its input was closed');
      assert.equal(t.log.match(/helper started reason=console/g)?.length, 1);
      assert.match(t.log, /helper stopping reason=shutdown uptime_ms=\d+ .*console=2/);
      assert.doesNotMatch(t.log, /b=c/);
    }),
    run('explicitly unavailable prices and balances are valid reads', {
      plan: 'reads', env: { ANTSEED_X402_FACILITATOR_URL: ' Off ' },
      before: async (t) => {
        const { DatabaseSync } = await import('node:sqlite');
        const db = new DatabaseSync(join(t.dir, 'gateway/gateway.db'));
        db.exec('UPDATE api_keys SET topup_enabled = 1');
        db.close();
      },
    }, async (t) => {
      await healthy(t);
      const headers = { authorization: `Bearer ${secret}` };
      assert.equal((await get(t.port, '/v1/key/savings')).status, 401);
      const info = JSON.parse((await get(t.port, '/key?fresh=0&fresh=1', headers)).body).data;
      assert.equal(info.balance, null);
      assert.equal(info.buyer_address, null);
      assert.equal(info.topup_enabled, false);
      assert.deepEqual(JSON.parse((await get(t.port, '/key/savings', headers)).body), { data: null });
      assert.deepEqual(t.events().filter(e => e.read).map(e => e.read), ['/_antseed/key-wallet?identity=default', '/_antseed/key-prices']);
      assert.equal(t.starts('gateway'), 0);
    }),
    run('the CLI resolves top-up settings from its private environment file', {
      plan: 'reads', env: { ANTSEED_ENV_FILE: 'private.env' },
      before: async (t) => {
        const { DatabaseSync } = await import('node:sqlite');
        const db = new DatabaseSync(join(t.dir, 'gateway/gateway.db'));
        db.exec('UPDATE api_keys SET topup_enabled = 1');
        db.close();
      },
    }, async (t) => {
      await healthy(t);
      const headers = { authorization: `Bearer ${secret}` };
      assert.equal((await get(t.port, '/v1/key', headers)).body, 'gateway /v1/key');
      assert.deepEqual(JSON.parse((await get(t.port, '/v1/key/savings', headers)).body), { data: null });
      assert.equal(t.starts('gateway'), 1);
    }),
    run('incomplete usage rollups stay with the full gateway', {
      plan: 'reads',
      before: async (t) => {
        const { DatabaseSync } = await import('node:sqlite');
        const db = new DatabaseSync(join(t.dir, 'gateway/gateway.db'));
        db.exec('UPDATE usage_rollup_state SET ledger_from = ledger_cursor + 1');
        db.close();
      },
    }, async (t) => {
      await healthy(t);
      for (const path of ['/v1/key', '/v1/key/savings']) {
        const reply = await get(t.port, path, { authorization: `Bearer ${secret}` });
        assert.equal(reply.body, `gateway ${path}`);
      }
      assert.equal(t.starts('gateway'), 1);
      assert.ok(!t.events().some(e => e.read));
    }),
    run('key lookups on an older buyer wake the helper once and later requests count separately', {}, async (t) => {
      await healthy(t);
      assert.equal((await get(t.port, '/v1/key')).status, 401);
      assert.equal(t.starts('gateway'), 0);
      const headers = { authorization: `Bearer ${secret}` };
      for (const path of ['/key?check=private-value', '/v1/key/rewards', '/v1/key/savings']) {
        assert.equal((await get(t.port, path, headers)).status, 200);
      }
      for (const path of ['/v1/key/topup', '/api/v1/video/queue']) {
        const reply = await fetch(`http://127.0.0.1:${t.port}${path}`, { method: 'POST', headers, body: '{}' });
        assert.equal(await reply.text(), `gateway ${path}`);
      }
      await t.stop();
      assert.equal(t.starts('gateway'), 1);
      assert.match(t.log, /helper started reason=key\b/);
      const summary = t.log.split('\n').find(line => line.includes('helper stopping'));
      for (const reason of ['key', 'rewards', 'savings', 'topup', 'video']) assert.ok(summary?.split(' ').includes(`${reason}=1`));
      assert.ok(!t.log.includes(secret) && !t.log.includes('private-value'));
    }),
    ...(process.env.BLOOD_OTLP ? [false, true].map(logContent => run('Blood trace export with content = ' + logContent, {
      args: ['--otlp-exporter', resolve(process.env.BLOOD_OTLP)],
      before: async t => {
        const { DatabaseSync } = await import('node:sqlite');
        t.packets = [];
        t.collector = http.createServer(async (req, res) => {
          const bytes = [];
          for await (const part of req) bytes.push(part);
          t.packets.push({ path: req.url, headers: req.headers, data: JSON.parse(Buffer.concat(bytes)) });
          res.end('{}');
        });
        await new Promise((ok, fail) => {
          t.collector.once('error', fail);
          t.collector.listen(logContent ? collectors.port : collectors.buyer, '127.0.0.1', ok);
        });
        t.settings = { logContent, otlpHeaders: { 'x-collector': 'private-value' },
          otlpEndpoint: 'http://127.0.0.1:' + t.collector.address().port + (logContent ? '/v1/traces/' : '/') };
        const db = new DatabaseSync(join(t.dir, 'gateway/gateway.db'));
        db.prepare("INSERT INTO settings (key, value) VALUES ('observability', ?)").run(JSON.stringify(t.settings));
        db.close();
      },
    }, async t => {
      try {
        await healthy(t);
        const reply = await get(t.port, '/v1/models', { authorization: `Bearer ${secret}` });
        assert.equal(reply.status, 200);
        assert.equal(t.starts('gateway'), 0);
        await until(() => t.packets.length, 5000, 'trace delivery');
        const { data, headers, path } = t.packets[0];
        assert.equal(path, '/v1/traces');
        assert.equal(headers['x-collector'], 'private-value');
        assert.equal(headers['content-type'], 'application/json');
        const span = data.resourceSpans[0].scopeSpans[0].spans[0];
        assert.match(span.traceId, /^[a-f0-9]{32}$/);
        assert.match(span.spanId, /^[a-f0-9]{16}$/);
        const attrs = Object.fromEntries(span.attributes.map(a => [a.key, a.value]));
        const { OtlpExporter } = await import(pathToFileURL(resolve(upstream, 'apps/cli/dist/gateway/observability.js')).href);
        let expected;
        const exporter = new OtlpExporter(() => t.settings, { fetchImpl: async (url, init) => {
          expected = JSON.parse(init.body);
          return { ok: true };
        } });
        exporter.record({
          tag: attrs['antseed.request.tag'].stringValue, method: 'GET', path: '/v1/models',
          status: 200, startedAt: Number(BigInt(span.startTimeUnixNano) / 1000000n),
          finishedAt: Number(BigInt(span.endTimeUnixNano) / 1000000n),
          keyId: key.id, workspaceId: key.workspaceId, latencyMs: Number(attrs['antseed.latency_ms'].intValue),
          requestBody: '', responseBody: reply.body,
        });
        await exporter.stop();
        const target = expected.resourceSpans[0].scopeSpans[0].spans[0];
        target.spanId = span.spanId;
        target.traceId = span.traceId;
        assert.deepEqual(data, expected);
        assert.ok(!JSON.stringify(data).includes(secret));
        await get(t.port, '/v1/models', { authorization: `Bearer ${secret}` });
        await t.stop();
        assert.equal(t.packets.length, 2);
        assert.ok(!t.log.includes('private-value') && !t.log.includes(secret));
      } finally { t.collector.close(); }
    })) : []),
    run('a model list needs the helper when telemetry export is enabled', {
      before: async (t) => {
        const { DatabaseSync } = await import('node:sqlite');
        const db = new DatabaseSync(join(t.dir, 'gateway/gateway.db'));
        db.exec(`INSERT INTO settings (key, value) VALUES ('observability', '{"otlpEndpoint":"https://private.example.test"}')`);
        db.close();
      },
    }, async (t) => {
      await healthy(t);
      assert.equal(t.starts('gateway'), 0);
      const answer = await get(t.port, '/v1/models', { authorization: `Bearer ${secret}` });
      assert.equal(answer.body, 'gateway /v1/models');
      assert.match(t.log, /helper started reason=otlp/);
      assert.doesNotMatch(t.log, /private\.example\.test/);
    }),
    ...[true, false].map(ready => run('native retention with rollup ready = ' + ready, {
      before: async t => {
        const { DatabaseSync } = await import('node:sqlite');
        const db = new DatabaseSync(join(t.dir, 'gateway/gateway.db'));
        db.exec(`INSERT INTO settings (key, value) VALUES ('observability', '{"retentionDays":7}');
                 WITH RECURSIVE series(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM series WHERE n < 5002)
                 INSERT INTO gateway_requests (tag, key_id, buyer_identity, method, path, started_at, workspace_id)
                 SELECT 'req-' || n, id, buyer_identity, 'POST', '/v1/messages',
                   CASE WHEN n = 5002 THEN unixepoch() * 1000 ELSE n END, workspace_id FROM series CROSS JOIN api_keys;`);
        if (!ready) db.exec('UPDATE usage_rollup_state SET requests_from = requests_cursor + 1');
        db.close();
      },
    }, async t => {
      await healthy(t);
      const { DatabaseSync } = await import('node:sqlite');
      const db = new DatabaseSync(join(t.dir, 'gateway/gateway.db'), { readOnly: true });
      try {
        const rows = () => db.prepare('SELECT COUNT(*) AS n FROM gateway_requests').get().n;
        const watermark = () => db.prepare('SELECT requests_pruned_before AS n FROM usage_rollup_state').get().n;
        if (ready) {
          await until(() => rows() === 1, 5000, 'native retention');
          assert.equal(db.prepare('SELECT tag FROM gateway_requests').get().tag, 'req-5002');
          assert.ok(watermark() > 5001);
          assert.equal(t.starts('gateway'), 0);
        } else {
          await until(() => t.starts('gateway') === 1, 5000, 'rollup backfill');
          assert.equal(rows(), 5002);
          assert.equal(watermark(), 0);
        }
      } finally { db.close(); }
    })),
    run('background work can start the helper without a client', {
      before: async (t) => {
        const { DatabaseSync } = await import('node:sqlite');
        const db = new DatabaseSync(join(t.dir, 'gateway/gateway.db'));
        db.exec(`INSERT INTO alert_destinations (id, workspace_id, kind, label, target, events, created_at)
                   VALUES ('one', 'test', 'webhook', 'test', 'private-target', '[]', 1);
                 INSERT INTO topup_payments (network, payer, nonce, key_id, buyer_identity, pay_to, amount_usdc,
                   valid_before, from_block, signature_hash, status, created_at)
                   VALUES ('test', 'a', '1', 'key', 'test', 'b', 1, 1, 1, 'hash', 'pending', 1);
                 INSERT INTO settings (key, value) VALUES ('observability', '{"retentionDays":7}')`);
        db.close();
      },
    }, async (t) => {
      await healthy(t);
      await until(() => t.starts('gateway') === 1, 5_000, 'background work');
      assert.match(t.log, /helper started reason=alerts\+pending_topup/);
      assert.doesNotMatch(t.log, /private-target/);
    }),
    run('a missing program is reported', { antseed: '/nonexistent/antseed' }, async (t) => {
      await until(() => t.log.includes('could not start the buyer'), 5_000, 'the report');
      await until(() => t.log.includes('not restarting it'), 10_000, 'giving up');
    }),
    run('the database of a newer version is refused', {
      before: async (t) => {
        const { DatabaseSync } = await import('node:sqlite');
        const db = new DatabaseSync(join(t.dir, 'gateway/gateway.db'));
        db.exec('PRAGMA user_version = 99');
        db.close();
      },
    }, async (t) => {
      await t.exited;
      assert.equal(t.code, 1);
      assert.match(t.log, /version 99/);
    }),
  ];
  // Reserve both trace collectors in the SAME batch. A late listen(0)
  // can otherwise take a port assigned to a still-starting buyer or
  // gateway, causing its health probes to arrive at the OTLP receiver.
  const ports = await portPairs(cases.length + (process.env.BLOOD_OTLP ? 1 : 0));
  const collectors = ports[cases.length];
  const failures = await Promise.all(cases.map((check, i) => check(ports[i])));
  const failed = failures.reduce((a, b) => a + b, 0);
  console.log(`${failures.length - failed} of ${failures.length} passed`);
  process.exit(failed === 0 ? 0 : 1);
}
