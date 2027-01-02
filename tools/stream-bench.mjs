// Send a numbered event to every stream and wait for every client to receive
// its own event before starting another round. No producer sleeps or buffering
// across rounds. Time includes the local HTTP client and simulated buyer.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import http from 'node:http';

export function cpu(pid) {
  const time = execFileSync('ps', ['-o', 'time=', '-p', String(pid)], { encoding: 'utf8' }).trim();
  return time.split(':').reduce((n, part) => 60 * n + Number(part), 0) * 1_000;
}

export async function measureStreams(side, answers, key, n) {
  // The fixture process and the gateway both use two sockets per stream.
  const soft = execFileSync('sh', ['-c', 'ulimit -n'], { encoding: 'utf8' }).trim();
  if (Number(soft) < 2 * n + 64) {
    console.log('Skipping ' + n + ' streams with file descriptor limit ' + soft);
    return;
  }
  const peers = new Map();
  answers.rounds = (res, _, body) => {
    peers.set(JSON.parse(body).user, res);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.flushHeaders();
  };
  let round = 0;
  let remaining;
  let finish;
  const closed = [];
  function connect(i) {
    const id = 'user-' + i;
    const ready = Promise.withResolvers();
    const done = Promise.withResolvers();
    closed.push(done.promise);
    const body = JSON.stringify({ model: 'model-a', stream: true, user: id, messages: [{ role: 'user', content: 'hello' }] });
    const req = http.request({ host: '127.0.0.1', port: side.port, path: '/v1/chat/completions', method: 'POST', agent: false,
      headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'x-test': 'rounds' },
    }, (res) => {
      assert.equal(res.statusCode, 200);
      ready.resolve();
      let rest = '';
      let received = 0;
      res.setEncoding('utf8');
      res.on('data', data => {
        rest += data;
        if (!rest.endsWith('\n\n')) return;
        assert.equal(rest, 'data: "' + id + '/' + round + '"\n\n');
        assert.equal(++received, round);
        rest = '';
        if (--remaining === 0) finish();
      });
      res.on('end', () => { assert.equal(received, round); assert.equal(rest, ''); done.resolve(); });
    });
    req.on('error', error => { throw error; });
    req.end(body);
    return ready.promise;
  }

  for (let i = 0; i < n; i += 32) {
    await Promise.all(Array.from({ length: Math.min(32, n - i) }, (_, j) => connect(i + j)));
  }
  assert.equal(peers.size, n);
  const times = [];
  const rounds = 100;
  let startCPU;
  for (let i = 0; i < rounds + 10; i++) {
    if (i === 10) startCPU = cpu(side.child.pid);
    round++;
    remaining = n;
    const started = performance.now();
    await new Promise(resolve => {
      finish = resolve;
      for (const [id, res] of peers) res.write('data: "' + id + '/' + round + '"\n\n');
    });
    if (i >= 10) times.push(performance.now() - started);
  }
  const used = cpu(side.child.pid) - startCPU;
  const rss = await side.memory();
  times.sort((a, b) => a - b);
  for (const res of peers.values()) res.end();
  await Promise.all(closed);
  console.log(n + ' streams, ' + rounds + ' rounds, every event delivered in order. ' +
    'Round p50 ' + times[49].toFixed(2) + ' ms, p95 ' + times[94].toFixed(2) + ' ms, ' +
    'gateway CPU ' + used.toFixed(0) + ' ms, RSS ' + rss.toFixed(1) + ' MiB');
}
