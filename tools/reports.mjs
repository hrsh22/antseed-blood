// HTTP tests with a disposable database. No browser, session secrets or prompts in output.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';

export async function reports({ Side, auth, send, until }) {
  const side = new Side('blood', 'consolePages');
  await side.start();
  const read = (path, headers = auth.report) => send(side.port, { path, headers, method: 'GET', hashOver: Infinity });
  const page = async (path, headers) => {
    const reply = await read(path, headers);
    assert.equal(reply.status, 200);
    assert.equal(reply.headers['cache-control'], 'no-store');
    assert.match(reply.headers['content-security-policy'], /frame-ancestors 'none'/);
    assert.match(reply.headers['content-type'], /text\/html/);
    assert.doesNotMatch(reply.body, /<script|private|never|antseed_admin_|antseed_console|<img/i);
    return reply.body;
  };
  try {
    const root = '/console/reports';
    const db = new DatabaseSync(join(side.dir, 'gateway', 'gateway.db'));
    db.prepare("UPDATE api_keys SET label=? WHERE id=(SELECT key_id FROM gateway_requests WHERE tag='paid')").run("<img src=x onerror='x'>&");
    db.close();
    const rows = await page(root);
    assert.match(rows, /&lt;img src=x onerror=&#39;x&#39;&gt;&amp;/);
    assert.match(rows, /<code>paid<\/code>/);
    assert.doesNotMatch(rows, /<code>(other|own)<\/code>/);
    const member = await page(root, auth.personal);
    assert.match(member, /<code>own<\/code>/);
    assert.doesNotMatch(member, /<code>(other|paid)<\/code>/);
    assert.match(await page(root + '?status=error', auth.teamAdmin), /<code>other<\/code>/);
    assert.match(await page(root + '?q=' + encodeURIComponent("'><img>")), /&#39;&gt;&lt;img&gt;/);
    const first = await page(root + '?limit=1&q=clip');
    const older = first.match(/href='([^']+)'>Older requests/)[1].replaceAll('&amp;', '&');
    assert.match(older, /q=clip&limit=1&before=/);
    const next = await page(older);
    assert.notEqual(first.match(/<code>([^<]+)/)[1], next.match(/<code>([^<]+)/)[1]);
    assert.doesNotMatch(next, /Older requests/);
    for (const group of ['model', 'key', 'peer', 'day']) {
      const usage = await page(root + '/usage?days=7&groupBy=' + group);
      assert.match(usage, /<tfoot>/);
      assert.match(usage, /<option value='7' selected>/);
      assert.match(usage, /<a href="\/console\/api\/usage\/export.csv\?from=\d+&amp;to=\d+"/);
      if (group === 'model') assert.match(usage, /aliased/);
    }
    assert.match(await page(root + '/usage', auth.empty), /No usage/);
    assert.doesNotMatch(readFileSync(side.log, 'utf8'), /helper started/);
    for (const headers of [{}, auth.revoked, auth.disabled, auth.expiredToken]) {
      const result = await read(root, headers);
      assert.doesNotMatch(result.body, /<code>paid|&lt;img|<title>Requests/);
    }
    console.log('Native reports passed scope, navigation, filters, chart, escaping and access checks');
  } finally {
    side.child.kill('SIGTERM');
    await until(() => side.exited !== undefined, 40_000, 'report gateway to stop');
    await side.buyer.stop();
  }
}
