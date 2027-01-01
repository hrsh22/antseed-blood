#!/usr/bin/env node
// Checks the built program against an official Antseed seller running on this machine.
//
//   blood build antseed.main -o build/antseed
//   node tools/live.mjs <antseed checkout> [--slow]
//
// --slow adds a one-minute check that a connection survives a long silence.
import { spawn, execFile } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const [upstream, ...flags] = process.argv.slice(2);
if (!upstream) {
  console.error('usage: node tools/live.mjs <antseed checkout> [--slow]');
  process.exit(2);
}
const program = join(here, '..', 'build', 'antseed');
const seller = spawn(process.execPath, [join(here, 'seller.mjs'), upstream], { stdio: ['ignore', 'pipe', 'inherit'] });
process.on('exit', () => seller.kill());
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(1));

const { address, peerId, model } = await new Promise((done, fail) => {
  const timer = setTimeout(() => fail(new Error('the seller did not start within 30 seconds')), 30_000);
  let text = '';
  seller.on('exit', (code) => fail(new Error(`the seller stopped with code ${code}`)));
  seller.stdout.on('data', (data) => {
    text += data;
    if (!text.includes('\n')) return;
    clearTimeout(timer);
    done(JSON.parse(text.split('\n')[0]));
  });
});

// `stdin` sends the question through a pipe, as a long one has to be on Linux.
const ask = (text, { peer = peerId, to = address, name = model, json = false, stdin = false } = {}) => new Promise((done) => {
  const args = ['ask', '--seller', to, '--peer', peer, '--model', name, ...(json ? ['--json'] : []), stdin ? '-' : text];
  const child = execFile(program, args, { timeout: 90_000, maxBuffer: 2 ** 26 }, (error, out, err) => done({ code: error ? error.code : 0, out, err }));
  child.stdin.on('error', () => {}); // the program may stop before it reads everything
  child.stdin.end(stdin ? text : '');
});

const checks = {
  'a streamed answer arrives whole': async () => {
    const r = await ask('hello from Blood, naïve café 🐜');
    return r.code === 0 && r.out === 'You said: hello from Blood, naïve café 🐜\n';
  },
  'raw events end with [DONE]': async () => {
    const r = await ask('hi there', { json: true });
    return r.code === 0 && r.out.endsWith('data: [DONE]\n\n') && r.out.split('\n\n').length === 7;
  },
  'a 400 KB question arrives whole, in chunks': async () => (await ask('x'.repeat(400_000), { stdin: true })).out === '400000 characters\n',
  'a piped question that is empty or not text is refused': async () => {
    const [empty, binary] = await Promise.all([ask('', { stdin: true }), ask(Buffer.from([0xff, 0xfe]), { stdin: true })]);
    return empty.code === 2 && empty.err.includes('is empty') && binary.code === 1 && binary.err.includes('not UTF-8');
  },
  'twenty buyers at once each get their own answer': async () => {
    const all = await Promise.all(Array.from({ length: 20 }, (_, i) => ask(`number ${i}`)));
    return all.every((r, i) => r.out === `You said: number ${i}\n`);
  },
  'another peer id is refused': async () => {
    const r = await ask('x', { peer: `${'0'.repeat(38)}ff` });
    return r.code === 1 && r.out === '' && r.err.includes('answered by a different peer');
  },
  "the seller's error is shown": async () => {
    const r = await ask('x', { name: 'nope' });
    return r.code === 1 && r.err.includes('answered 400');
  },
  'a closed port is reported': async () => {
    const r = await ask('x', { to: '127.0.0.1:1' });
    return r.code === 1 && r.err.includes('could not connect');
  },
  ...(flags.includes('--slow') && {
    'the connection survives 55 seconds of silence': async () => (await ask('wait 55')).out === 'You said: wait 55\n',
  }),
};
const results = await Promise.all(Object.entries(checks).map(async ([name, check]) => [name, await check()]));
for (const [name, ok] of results) console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`);
process.exit(results.every(([, ok]) => ok) ? 0 : 1);
