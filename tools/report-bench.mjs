// Invoked through tools/compare.mjs so the credentials, schema and HTTP clients
// are identical to the parity suite. Only the temporary fixture is populated.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { portPairs } from './ports.mjs';

function populate(db, count, start, keys) {
  const { id: sparse, workspaceId: other } = keys.team.key;
  const { id: common, workspaceId: workspace } = keys.capped.key;
  const { id: rare } = keys.report.key;
  // Groups of four share a timestamp. Each sparse key has 1 in 1,000
  // records, and the default key has no records in this time range.
  db.prepare(`
    WITH RECURSIVE events(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM events WHERE i+1<$count)
    INSERT INTO gateway_requests(tag,started_at,finished_at,status,key_id,workspace_id,buyer_identity,
        method,path,model,end_user,usage_input_tokens,usage_output_tokens)
      SELECT printf('test-%09d',i),$start+(i/4)*4000,$start+(i/4)*4000+50,
        CASE WHEN i%23=0 THEN 429 ELSE 200 END,
        CASE i%1000 WHEN 0 THEN $sparse WHEN 1 THEN $rare ELSE $common END,
        CASE WHEN i%1000=0 THEN $other ELSE $workspace END,
        CASE WHEN i%1000=0 THEN 'team' ELSE 'default' END,
        'POST','/v1/chat/completions','model-'||(i%8),'user-'||(i%512),500,10 FROM events
  `).run({ count, start, sparse, other, rare, common, workspace });
}

async function measure(name, rounds, ...runs) {
  const samples = [];
  for (const run of runs) samples.push({ run, expected: await run(), times: [] });
  for (let i = 0; i < rounds; i++) {
    // Alternate which gateway goes first. Never time validation or the
    // reference CLI, and keep a single request in flight.
    for (let j = 0; j < runs.length; j++) {
      const { run, expected, times } = samples[(i + j) % runs.length];
      const t = performance.now();
      const result = await run();
      times.push(performance.now() - t);
      assert.deepEqual(result, expected, name);
    }
  }
  console.log(name.padEnd(24), ...samples.flatMap(({ times }) => {
    times.sort((a, b) => a - b);
    return [.5, .9].map(p => times[Math.floor(p * times.length)].toFixed(3));
  }));
  return samples.map(s => s.expected);
}

export async function measureReports({ reportSeed, auth, keys, Side, send, until }) {
  const rows = Number(process.env.REPORT_ROWS ?? 200_000);
  const rounds = Number(process.env.REPORT_ROUNDS ?? 11);
  assert.ok(Number.isSafeInteger(rows) && rows >= 50_000);
  assert.ok(Number.isSafeInteger(rounds) && rounds > 0);
  const hour = 3_600_000;
  const end = Math.floor(Date.now() / hour) * hour - 48 * hour;
  const start = end - Math.ceil(rows * 1000 / hour) * hour;
  const before = start + 20_000_000;
  const db = new DatabaseSync(join(reportSeed, 'gateway', 'gateway.db'));
  populate(db, rows, start, keys);
  const facts = db.prepare('SELECT COUNT(*) AS n FROM usage_hourly WHERE hour_start>=? AND hour_start<?').get(start, end).n;
  console.log(rows, 'requests,', facts, 'hourly rows,', rounds, 'samples. Median and p90 in ms');
  if (db.prepare("SELECT sqlite_compileoption_used('ENABLE_DBSTAT_VTAB') AS present").get().present) {
    for (const row of db.prepare("SELECT name,SUM(pgsize) AS bytes FROM dbstat WHERE name IN ('gateway_requests','usage_hourly') GROUP BY name").all()) {
      console.log(row.name, row.bytes, 'bytes');
    }
  }
  if (process.env.REPORT_ANALYZE) db.exec('ANALYZE usage_hourly');
  const seek = db.prepare('SELECT tag FROM gateway_requests WHERE key_id=? AND started_at<? ORDER BY started_at DESC,tag DESC LIMIT 20');
  await measure('SQLite indexed tags', rounds, () => seek.all(keys.report.key.id, end));
  const totals = db.prepare('SELECT SUM(requests),SUM(failed_requests),SUM(spent_usdc),SUM(input_tokens),SUM(cached_input_tokens),SUM(output_tokens) FROM usage_hourly WHERE hour_start>=? AND hour_start<?');
  await measure('SQLite totals', rounds, () => totals.get(start, end));
  const grouped = db.prepare('SELECT model,SUM(requests),SUM(failed_requests),SUM(spent_usdc),SUM(input_tokens),SUM(cached_input_tokens),SUM(output_tokens),SUM(credited_usdc),SUM(billed_requests) FROM usage_hourly WHERE hour_start>=? AND hour_start<? GROUP BY model');
  await measure('SQLite grouped', rounds, () => grouped.all(start, end));
  db.close();
  const gateways = [new Side('blood', 'consoleBench')];
  if (process.env.REPORT_BASELINE) {
    const baseline = new Side('blood', 'consoleBaseline');
    baseline.binary = process.env.REPORT_BASELINE;
    gateways.unshift(baseline);
    console.log('HTTP columns            baseline p50 p90   candidate p50 p90');
  }
  const reference = new Side('official', 'consoleReference');
  const sides = [...gateways, reference];
  const ports = await portPairs(sides.length);
  await Promise.all(sides.map((side, i) => side.start(ports[i])));
  const period = `from=${start}&to=${end}`;
  const page = '/console/api/requests?limit=20&' + period;
  const usage = '/console/api/usage?' + period;
  const cursor = Buffer.from(JSON.stringify([before, 'test-000020001'])).toString('base64url');
  for (const [name, path, headers = auth.owner] of [
    ['Loopback health', '/healthz', {}],
    ['Recent history', page],
    ['Deep cursor', page + '&before=' + cursor],
    ['Key session', page, auth.report],
    ['Busy key', page + '&key=' + keys.capped.key.id],
    ['Busy key session', page, auth.busy],
    ['Busy workspace admin', page, auth.busyAdmin],
    ['Busy admin with scope', page + '&workspace=' + keys.capped.key.workspaceId, auth.busyAdmin],
    ['Scoped search', page + '&q=user-333&status=ok&before=' + cursor, auth.busyAdmin],
    ['No history', page, auth.open],
    ['Member, two keys', page, auth.teamAdmin],
    ['Key filter', page + '&key=' + keys.team.key.id],
    ['Workspace filter', page + '&workspace=' + keys.team.key.workspaceId],
    ['All totals', usage],
    ['Key usage', usage + '&groupBy=day', auth.report],
    ['Busy key usage', usage + '&key=' + keys.capped.key.id],
    ['Busy workspace usage', usage + '&workspace=' + keys.capped.key.workspaceId],
    ['Small workspace usage', usage + '&workspace=' + keys.team.key.workspaceId],
    ['Busy admin usage', usage + '&groupBy=day', auth.busyAdmin],
    ['Daily usage', usage + '&groupBy=day'],
    ['Partial hours', '/console/api/usage?groupBy=day&from=' + (start + 17000) + '&to=' + (start + rows * 1000 - 43000)],
    ['Grouped usage', usage + '&groupBy=model'],
    ['Daily split', usage + '&groupBy=day,model'],
  ]) {
    const read = async side => {
      const reply = await send(side.port, { method: 'GET', path, headers, hashOver: Infinity });
      assert.ok(reply.whole && reply.status === 200, name);
      return reply.body;
    };
    const expected = JSON.parse(await read(reference));
    const results = await measure(name, rounds, ...gateways.map(side => () => read(side)));
    for (const body of results) assert.deepEqual(JSON.parse(body), expected, name);
  }
  for (const gateway of gateways) assert.doesNotMatch(readFileSync(gateway.log, 'utf8'), /helper started/);
  for (const side of sides) side.child.kill('SIGTERM');
  await until(() => sides.every(s => s.exited !== undefined), 40_000, 'benchmark gateways to stop');
  await Promise.all(sides.map(s => s.buyer.stop()));
}
