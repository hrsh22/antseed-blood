// Optional real-time test. Run through compare.mjs to use its temporary home,
// fake buyer, local registry and a genuine session issued by Antseed.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';

function memory(pid) {
  const rows = execFileSync('ps', ['-axo', 'pid=,ppid=,rss='], { encoding: 'utf8' })
    .trim().split('\n').map(line => line.trim().split(/\s+/).map(Number));
  const gateway = rows.find(([id]) => id === pid);
  assert.ok(gateway, 'lost the Blood gateway');
  const children = rows.filter(([, parent]) => parent === pid);
  const mib = kib => (kib / 1024).toFixed(1);
  return { gateway: mib(gateway[2]), helper: mib(children.reduce((sum, [, , rss]) => sum + rss, 0)) };
}

export async function measureIdle({ Side, auth }) {
  const { chromium } = createRequire(import.meta.url)('playwright-core');
  const side = new Side('blood', 'consoleIdle');
  await side.start();
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const origin = 'http://127.0.0.1:' + side.port;
    const context = await browser.newContext();
    await context.addCookies([{ name: 'antseed_console', value: auth.owner.cookie.split('=').at(-1), url: origin }]);
    const page = await context.newPage();
    await page.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort());
    const polls = { status: 0, branding: 0, update: 0 };
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('response', res => {
      const path = new URL(res.url()).pathname;
      if (!path.startsWith('/console/api/')) return;
      const name = path.slice('/console/api/'.length);
      if (!res.ok()) errors.push(name + ' ' + res.status());
      if (Object.hasOwn(polls, name)) polls[name]++;
    });
    await Promise.all([
      page.waitForResponse(res => res.url() === origin + '/console/api/status'),
      page.goto(origin + '/console/'),
    ]);
    const start = performance.now();
    const end = start + 905_000;
    for (;;) {
      const seconds = Math.round((performance.now() - start) / 1000);
      const rss = memory(side.child.pid);
      console.log(seconds + 's', 'MiB', rss, 'polls', { ...polls });
      if (performance.now() >= end) {
        assert.equal(Number(rss.helper), 0);
        break;
      }
      await sleep(Math.min(30_000, end - performance.now()));
    }
    assert.deepEqual(errors, []);
    assert.ok(polls.status >= 30 && polls.branding >= 3 && polls.update >= 2, 'missing scheduled polls');
    const log = readFileSync(side.log, 'utf8');
    assert.equal(log.match(/helper started/g)?.length, 1);
    assert.match(log, /helper stopping reason=idle/);
    assert.equal(side.buyer.checks ?? 0, 0);
  } finally {
    await browser.close();
    side.child.kill('SIGTERM');
    await side.buyer.stop();
  }
}

// Time to the first signed-in view in a fresh browser context. Count
// helper launches after all initial requests, including deferred imports.
export async function measureVisit({ Side, auth, until }) {
  const { chromium } = createRequire(import.meta.url)('playwright-core');
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    for (const role of ['report', 'personal', 'owner']) {
      const side = new Side(role, 'consoleIdle');
      await side.start();
      const origin = 'http://127.0.0.1:' + side.port;
      const context = await browser.newContext();
      try {
        await context.addCookies([{ name: 'antseed_console', value: auth[role].cookie.split('=').at(-1), url: origin }]);
        const page = await context.newPage();
        await page.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort());
        const errors = [];
        const reads = new Set();
        page.on('pageerror', e => errors.push(e.message));
        page.on('response', res => {
          const path = new URL(res.url()).pathname;
          if (path.startsWith('/console/api/')) reads.add(path.slice('/console/api/'.length));
          if (role === 'report' && path === '/console/api/peers' && res.status() === 403) return;
          if (!res.ok()) errors.push(path + ' ' + res.status());
        });
        const start = performance.now();
        await page.goto(origin + '/console/');
        await page.locator('#gc-main').getByText(role === 'report' ? 'Key details' : 'Overview', { exact: true }).first().waitFor();
        const ms = performance.now() - start;
        await page.waitForLoadState('networkidle');
        const starts = readFileSync(side.log, 'utf8').match(/helper started/g)?.length ?? 0;
        console.log(role, 'first view ms', ms.toFixed(1), 'API paths', reads.size, 'helper launches', starts);
        assert.deepEqual(errors, []);
        assert.ok(reads.has('auth/me') && reads.has('usage') && reads.has(role === 'report' ? 'requests' : 'keys'));
        if (role === 'report' && !process.env.VISIT_BASELINE) assert.equal(starts, 0);
      } finally {
        await context.close();
        side.child.kill('SIGTERM');
        await until(() => side.exited !== undefined, 40_000, 'gateway shutdown');
        await side.buyer.stop();
      }
    }
  } finally {
    await browser.close();
  }
}
