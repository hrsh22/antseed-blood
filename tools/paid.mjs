#!/usr/bin/env node
// Real payment channels on a throwaway local chain. Runs the official payment stress harness with the
// official seller and the buyer under test. The harness compares the chain, both stores and what each
// client received, and fails on any unpaid or overpaid work. Needs Foundry, and the checkout's forge-std submodule and provider-openai plugin built.
// No real money, wallet or network: the chain, the keys and the DHT are made for the run.
//
//   node tools/paid.mjs <checkout> [--buyer DIR] [--scenarios c32,faults] [--parallel 3] [--out DIR] [--port-base N]
//
// DIR holds dist/cli/index.js. Without --buyer the official buyer is tested, as a baseline.
import { execFileSync, spawn } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** The least share of requests that must succeed, and the only failures a scenario may see. */
const GATES = {
  smoke: { ok: 1 }, seq: { ok: 1 }, c8: { ok: 0.99 }, c32: { ok: 0.99 }, c64: { ok: 0.99 },
  smallreserve: { ok: 0.99 }, images: { ok: 0.99 }, mixed: { ok: 0.99 },
  faults: { ok: 0.7, failures: /^(500:server_error|502:Upstream error: fetch failed|stream-truncated)$/ },
  'restart-buyer': { ok: 0.85, restart: true }, 'restart-seller': { ok: 0.75, restart: true },
  'restart-seller-topup': { ok: 0.75, restart: true }, 'issue-1050': { ok: 0.95 },
};
const DEFAULT = ['c32', 'c64', 'smallreserve', 'images', 'faults', 'restart-buyer', 'restart-seller', 'restart-seller-topup', 'issue-1050'];

const args = process.argv.slice(2);
const option = (name, fallback) => { const i = args.indexOf(`--${name}`); return i < 0 ? fallback : args.splice(i, 2)[1]; };
const buyer = option('buyer');
const names = option('scenarios', DEFAULT.join(',')).split(',');
const parallel = Number(option('parallel', '3'));
const base = Number(option('port-base', '27545'));
const keep = option('out');
const upstream = resolve(args[0] ?? '../antseed-upstream');
for (const name of names) if (!GATES[name]) throw Error(`Unknown scenario ${name}`);
for (const [path, hint] of [['packages/contracts/lib/forge-std/src/Script.sol', 'git submodule update --init packages/contracts/lib/forge-std'],
  ['plugins/provider-openai/dist/index.js', 'pnpm --filter "@antseed/provider-openai" run build']]) {
  if (!existsSync(join(upstream, path))) throw Error(`The checkout lacks ${path}. There, run: ${hint}`);
}

const out = keep ? resolve(keep) : mkdtempSync(join(tmpdir(), 'antseed-blood-paid-'));
const tree = join(out, 'tree');
mkdirSync(join(tree, 'apps'), { recursive: true });
mkdirSync(join(out, 'logs'), { recursive: true });
for (const [name, target] of [['apps/cli', buyer ? resolve(buyer) : join(upstream, 'apps/cli')], ['packages', join(upstream, 'packages')], ['plugins', join(upstream, 'plugins')]]) {
  rmSync(join(tree, name), { force: true });
  symlinkSync(target, join(tree, name), 'dir');
}

// Deploy once. Every run loads the saved state into a chain of its own.
const stress = join(upstream, 'e2e/stress');
const { prepareChainState } = await import(pathToFileURL(join(stress, 'chain.mjs')).href);
const PATH = `${process.env.PATH}:${process.env.HOME}/.foundry/bin`;
process.env.PATH = PATH;
await prepareChainState({ port: base + 90, contractsDir: join(upstream, 'packages/contracts'), stateFile: join(out, 'chain-state.json') });

/** A process and everything it started, in MiB. */
function family(match) {
  const rows = execFileSync('ps', ['-axo', 'pid=,ppid=,rss=,args=']).toString().split('\n').map((line) => line.trim().split(/\s+/)).filter((row) => row.length > 3)
    .map(([pid, ppid, rss, ...rest]) => ({ pid: +pid, ppid: +ppid, rss: +rss, args: rest.join(' ') }));
  const found = new Set(rows.filter(match).map((row) => row.pid));
  for (let more = true; more;) { more = false; for (const row of rows) if (found.has(row.ppid) && !found.has(row.pid)) { found.add(row.pid); more = true; } }
  return Math.round(rows.filter((row) => found.has(row.pid)).reduce((sum, row) => sum + row.rss, 0) / 1024);
}

async function run(name, slot) {
  const log = createWriteStream(join(out, 'logs', `${name}.log`));
  const child = spawn(process.execPath, [join(stress, 'harness.mjs'), '--scenario', name, '--label', name, '--slot', String(slot), '--out', out,
    '--buyer-tree', tree, '--seller-tree', upstream, '--port-base', String(base)], { stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.pipe(log, { end: false });
  child.stderr.pipe(log, { end: false });
  let peak = 0;
  const dir = join(out, 'runs', `${name}-1`, 'buyer');
  const sampler = setInterval(() => { try { peak = Math.max(peak, family((row) => row.args.includes(dir) && row.args.includes('buyer start'))); } catch { /* next time */ } }, 1_000);
  const code = await new Promise((done) => child.once('exit', done));
  clearInterval(sampler);
  log.end();
  const file = join(out, 'runs', `${name}-1`, 'result.json');
  const result = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
  const client = result?.client;
  const gate = GATES[name];
  const problems = [];
  if (!result) problems.push('the harness left no result');
  if (result?.harnessError) problems.push(result.harnessError.split('\n')[0]);
  for (const violation of result?.violations ?? []) problems.push(`violation: ${violation.kind}`);
  if (client && client.ok / Math.max(1, client.total - client.clientAborted) < gate.ok) problems.push(`only ${client.ok} of ${client.total} succeeded`);
  for (const kind of Object.keys(client?.failures ?? {})) if (gate.failures && !gate.failures.test(kind)) problems.push(`unexpected failure ${kind}`);
  if (gate.restart && client?.failedOutsideRestartWindow) problems.push(`${client.failedOutsideRestartWindow} failures outside the restart`);
  if (code && !problems.length) problems.push(`exit code ${code}`);
  const settled = result?.money?.onchainSettled;
  console.log(`${problems.length ? 'FAIL' : 'ok  '} ${name}: ${client?.ok ?? 0} of ${client?.total ?? 0}, settled ${settled} for ${result?.money?.mockExpectedDelivered} delivered, buyer peak ${peak} MiB${problems.length ? `\n     ${problems.join('\n     ')}` : ''}`);
  return problems.length === 0;
}

const queue = [...names];
let good = true;
await Promise.all(Array.from({ length: Math.min(parallel, names.length) }, async (_, slot) => {
  for (let name; (name = queue.shift());) good = await run(name, slot) && good;
}));
if (good && !keep) rmSync(out, { recursive: true, force: true }); else console.log(`logs in ${out}`);
console.log(good ? 'all good' : 'not good');
process.exit(good ? 0 : 1);
