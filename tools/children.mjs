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
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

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
  store.createKey({ label: 'test', limits: { daily: null, weekly: null, monthly: null, total: null }, expiresAt: null });
  store.close();
  const database = join(root, 'made/gateway/gateway.db');
  const stand = join(root, 'antseed');
  writeFileSync(stand, `#!/bin/sh\nSTAND_IN=1 exec "${process.execPath}" "${fileURLToPath(import.meta.url)}" "$@"\n`);
  chmodSync(stand, 0o755);

  const freePort = () => new Promise((done) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => done(port)); }); });
  const get = (port, path) => new Promise((done) => {
    http.get({ host: '127.0.0.1', port, path, agent: false }, (res) => { let body = ''; res.on('data', (d) => { body += d; }); res.on('end', () => done({ status: res.statusCode, body })); res.on('error', () => done({})); }).on('error', (e) => done({ error: e.code }));
  });
  const until = async (check, ms, what) => { const end = Date.now() + ms; for (;;) { const v = await check(); if (v) return v; assert.ok(Date.now() < end, `waited too long for ${what}`); await sleep(20); } };

  async function run(name, { env = {}, plan, before, antseed = stand } = {}, check) {
    const dir = join(root, name.replaceAll(' ', '-'));
    mkdirSync(join(dir, 'gateway'), { recursive: true });
    cpSync(database, join(dir, 'gateway/gateway.db'));
    if (plan) writeFileSync(join(dir, 'plan'), plan);
    const t = { dir, port: await freePort(), buyer: await freePort(), log: '' };
    t.events = () => (existsSync(join(dir, 'events')) ? readFileSync(join(dir, 'events'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
    t.starts = (who) => t.events().filter((e) => e.name === who && e.started).length;
    await before?.(t);
    const child = spawn(resolve(program), ['--data-dir', dir, '--config', join(dir, 'config.json'), '--port', String(t.port), '--buyer-port', String(t.buyer), '--antseed', antseed],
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
  }

  const healthy = (t) => until(async () => (await get(t.port, '/healthz')).status === 200, 10_000, 'the gateway');
  const failures = await Promise.all([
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
  ]);
  const failed = failures.reduce((a, b) => a + b, 0);
  console.log(`${failures.length - failed} of ${failures.length} passed`);
  process.exit(failed === 0 ? 0 : 1);
}
