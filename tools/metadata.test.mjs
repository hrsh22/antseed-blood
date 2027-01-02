import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { verifier, withVerifier } from './metadata.mjs';

const location = resolve(process.argv[2] ?? '../antseed-upstream', 'packages/protocol/dist/signing.js');
const { signData, verifySignature } = await import(pathToFileURL(location));
const { Wallet } = createRequire(location)('ethers');
const wallet = new Wallet('0x' + randomBytes(32).toString('hex'));
const id = wallet.address.slice(2).toLowerCase();
const other = randomBytes(20).toString('hex');
const payload = randomBytes(1024);
const sig = Buffer.from(signData(wallet, payload));
const check = verifier(resolve('build/antseed'));
try {
  const group = [payload, randomBytes(1024), randomBytes(90_000), randomBytes(0)];
  const checks = [];
  for (const body of group) {
    const signed = Buffer.from(signData(wallet, body));
    for (const peer of [id, other]) for (const signature of [signed, sig]) {
      const want = verifySignature(peer, signature, body);
      checks.push(Promise.resolve(check.check(peer, signature.toString('hex'), body)).then(ok => assert.equal(ok, want)));
    }
  }
  await Promise.all(checks);
  assert.equal(await check.check(id, 'ab', payload), false);
  if (process.env.BENCH_VERIFY) {
    const trials = 512;
    const start = performance.now();
    for (let i = 0; i < trials; i++) assert.equal(verifySignature(id, sig, payload), true);
    const middle = performance.now();
    const responses = await Promise.all(Array.from({ length: trials }, () => check.check(id, sig.toString('hex'), payload)));
    assert.ok(responses.every(Boolean));
    console.log('512 signed 1 KiB announcements, SDK/Blood ms', middle - start, performance.now() - middle);
  }
} finally { await check.close(); }
const sdk = { PeerLookup: class {}, encodeMetadataForSigning: (metadata, options) => options ? payload : Buffer.from('other order') };
await withVerifier(sdk, resolve('build/antseed'), async ({ PeerLookup }) => {
  const lookup = new PeerLookup();
  assert.equal(await lookup.verifyMetadataSignature({ peerId: id, signature: sig.toString('hex') }), true);
  assert.equal(await lookup.verifyMetadataSignature({ peerId: other, signature: sig.toString('hex') }), false);
});
console.log('ok   metadata identity, wrong signer, payload changes, concurrent requests and alternate ordering');
