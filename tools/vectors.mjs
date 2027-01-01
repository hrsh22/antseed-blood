#!/usr/bin/env node
// Writes antseed/vectors_tests.blood: answers from the official Antseed code that the Blood code
// must reproduce exactly.
//
//   node tools/vectors.mjs <path to an antseed checkout with packages/node built>
//
// The inputs come from a fixed-seed generator, so running it twice gives the same file. All keys
// here are made up. Never put a real one in.
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createHash, createPrivateKey, createPublicKey } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const upstream = process.argv[2];
if (!upstream) {
  console.error('usage: node tools/vectors.mjs <antseed checkout>');
  process.exit(2);
}
const root = resolve(upstream);
const load = (path) => import(pathToFileURL(join(root, path)).href);
const p = await load('packages/protocol/dist/index.js');
const secure = await load('packages/node/dist/p2p/secure-channel.js');
const { Wallet } = createRequire(join(root, 'packages/protocol/dist/index.js'))('ethers');

// --- fixed-seed inputs ---

let counter = 0;
const bytes = (n) => {
  const out = [];
  while (out.length < n) out.push(...createHash('sha256').update(`antseed-blood:${counter++}`).digest());
  return Uint8Array.from(out.slice(0, n));
};
const hex = (b) => Buffer.from(b).toString('hex');
const int = (below) => Number(Buffer.from(bytes(6)).readUIntBE(0, 6) % below);
const word = () => `0x${hex(bytes(32))}`;
const address = () => `0x${hex(bytes(20))}`;
// Mostly ordinary sizes, sometimes the largest values the Blood code can hold.
const amount = () => [0n, 1n, BigInt(int(1_000_000)), BigInt(int(2 ** 40)), 2n ** 63n, 2n ** 64n - 1n][int(6)];
const times = (n, make) => Array.from({ length: n }, (_, i) => make(i));
const TEXTS = ['', 'hello', 'intro|a|b|c', 'naïve café', '日本語 🐜', 'line\nbreak\ttab "quote" \\', 'x'.repeat(1000)];

// --- cases ---

const wallets = times(12, () => new Wallet(word()));
const keys = wallets.map((w) => ({ secret: w.privateKey, address: w.address.toLowerCase() }));

const texts = TEXTS.map((text, i) => {
  const w = wallets[i % wallets.length];
  return { secret: w.privateKey, text, sig: p.signUtf8(w, text) };
});
const datas = times(8, (i) => {
  const w = wallets[i];
  const data = bytes([0, 1, 31, 32, 33, 135, 136, 137][i]);
  return { secret: w.privateKey, data: hex(data), sig: hex(p.signData(w, data)) };
});

const channels = times(8, () => {
  const [buyer, seller, salt] = [address(), address(), word()];
  return {
    buyer, seller, salt,
    paid: p.computeChannelId(buyer, seller, salt),
    free: p.computeFreeUsageChannelId(buyer, seller, salt),
  };
});

const typed = [];
for (const chain of [8453, 84532, 31337]) {
  for (let i = 0; i < 4; i++) {
    const w = wallets[int(wallets.length)];
    const contract = address();
    const [channel, hash, operator] = [word(), word(), address()];
    const [a, b] = [amount(), amount()];
    const base = { secret: w.privateKey, chain, contract, channel, hash, operator, a: `${a}`, b: `${b}` };
    const channelsDomain = p.makeChannelsDomain(chain, contract);
    const freeDomain = p.makeFreeUsageDomain(chain, contract);
    typed.push({
      ...base,
      spending: await p.signSpendingAuth(w, channelsDomain, { channelId: channel, cumulativeAmount: a, metadataHash: hash }),
      reserve: await p.signReserveAuth(w, channelsDomain, { channelId: channel, maxAmount: a, deadline: b }),
      operatorSig: await p.signSetOperator(w, p.makeDepositsDomain(chain, contract), { operator, nonce: a }),
      freeOpen: await p.signFreeUsageOpen(w, freeDomain, { channelId: channel, deadline: b }),
      freeAuth: await p.signFreeUsageAuth(w, freeDomain, { channelId: channel, sequence: a, metadataHash: hash, deadline: b }),
    });
  }
}

// Each usage case replays a list of requests. One goes past the 32-service cap.
const usages = [0, 1, 2, 5, 12, 45].map((requests) => {
  let usage = { ...p.ZERO_METADATA };
  const adds = times(requests, (i) => {
    const service = requests > 32 ? `model-${i % 40}` : ['gpt-x', ' claude-y ', 'llama/z:free', ''][int(4)];
    const d = {
      service, amount: int(1_000_000), cached: int(5000), input: int(100_000), output: int(50_000),
      images: int(3), videos: int(2), seconds: int(30), characters: int(4000),
    };
    usage = {
      ...usage,
      cumulativeInputTokens: usage.cumulativeInputTokens + BigInt(d.input),
      cumulativeOutputTokens: usage.cumulativeOutputTokens + BigInt(d.output),
      cumulativeRequestCount: usage.cumulativeRequestCount + 1n,
      cumulativeOutputImages: usage.cumulativeOutputImages + BigInt(d.images),
      cumulativeVideoGenerations: usage.cumulativeVideoGenerations + BigInt(d.videos),
      cumulativeVideoSeconds: usage.cumulativeVideoSeconds + BigInt(d.seconds),
      cumulativeInputCharacters: usage.cumulativeInputCharacters + BigInt(d.characters),
    };
    usage = p.withServiceMetadata(usage, service, {
      amount: BigInt(d.amount), inputTokens: BigInt(d.input), cachedInputTokens: BigInt(d.cached),
      outputTokens: BigInt(d.output), requests: 1n, outputImages: BigInt(d.images),
      videoGenerations: BigInt(d.videos), videoSeconds: BigInt(d.seconds), inputCharacters: BigInt(d.characters),
    });
    return d;
  });
  return {
    adds, services: usage.services.length,
    encoded: p.encodeMetadata(usage), hash: p.computeMetadataHash(usage), free: p.encodeFreeUsageMetadata(usage),
  };
});

const frames = [[0x10, 0, 8], [0x20, 1, 0], [0x22, 4294967295, 300], [0xff, 65536, 1]].map(([type, id, size]) => {
  const payload = bytes(size);
  return { type, id, payload: hex(payload), frame: hex(p.encodeFrame({ type, messageId: id, payload })) };
});

const headerSets = [
  {},
  { 'content-type': 'application/json' },
  { 'content-type': 'text/event-stream', 'x-antseed-streaming': '1', 'x-name': 'café 🐜', empty: '' },
];
const requests = headerSets.map((headers, i) => {
  const body = bytes([0, 1, 700][i]);
  const req = { requestId: `req-${i}`, method: ['GET', 'POST', 'POST'][i], path: ['/v1/models', '/v1/chat/completions', '/é'][i], headers, body };
  return { ...req, headers: Object.entries(headers), body: hex(body), encoded: hex(p.encodeHttpRequest(req)) };
});
const responses = headerSets.map((headers, i) => {
  const body = bytes([0, 1, 700][i]);
  const res = { requestId: `req-${i}`, statusCode: [204, 200, 402][i], headers, body };
  return { ...res, headers: Object.entries(headers), body: hex(body), encoded: hex(p.encodeHttpResponse(res)) };
});
const chunks = [true, false].map((done, i) => {
  const data = bytes([0, 900][i]);
  return { requestId: `req-${i}`, done, data: hex(data), encoded: hex(p.encodeHttpResponseChunk({ requestId: `req-${i}`, done, data })) };
});

// --- encrypted connection ---

const X25519_PKCS8 = Buffer.from('302e020100300506032b656e04220420', 'hex');
const x25519 = (raw) => {
  const privateKey = createPrivateKey({ key: Buffer.concat([X25519_PKCS8, raw]), format: 'der', type: 'pkcs8' });
  const spki = createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
  return { privateKey, raw: hex(raw), pub: hex(spki.subarray(spki.length - 32)) };
};
const handshakes = times(4, (i) => {
  const [buyer, seller] = [wallets[i], wallets[i + 4]];
  const id = (w) => w.address.slice(2).toLowerCase();
  const [mine, theirs] = [x25519(bytes(32)), x25519(bytes(32))];
  const [ts, nonce] = [1_790_000_000_000 + int(1e9), hex(bytes(16))];
  const [ackTs, ackNonce] = [ts + 120, hex(bytes(16))];
  const capabilities = [[], ['transport.tcp-enc.v1'], ['verification.response-auth.v1', 'transport.tcp-enc.v1'], ['odd "name"', 'é']][i];
  const intro = {
    type: 'intro',
    auth: {
      peerId: id(buyer), ts, nonce,
      sig: p.signUtf8(buyer, p.buildConnectionAuthPayloadV2('intro', id(buyer), ts, nonce, capabilities, mine.pub)), v: 2,
    },
    capabilities,
    enc: { pub: mine.pub, sig: p.signUtf8(buyer, p.buildTcpEncInitPayload(id(buyer), ts, nonce, mine.pub)) },
  };
  const ack = {
    type: 'enc-ack', peerId: id(seller), ts: ackTs, nonce: ackNonce, pub: theirs.pub,
    sig: p.signUtf8(seller, p.buildTcpEncAckPayload(id(seller), ackTs, ackNonce, theirs.pub, nonce)),
  };
  const transcript = {
    initiatorPeerId: id(buyer), responderPeerId: id(seller), initiatorNonce: nonce, responderNonce: ackNonce,
    initiatorPubHex: mine.pub, responderPubHex: theirs.pub,
  };
  const buyerSide = secure.deriveSessionKeys(mine.privateKey, theirs.pub, transcript, true);
  const sellerSide = secure.deriveSessionKeys(theirs.privateKey, mine.pub, transcript, false);
  const [out, back] = [new secure.FrameEncryptor(buyerSide.sendKey), new secure.FrameEncryptor(sellerSide.sendKey)];
  const messages = [0, 1, 17, 5000].map((n) => bytes(n));
  return {
    secret: buyer.privateKey, seller: id(seller), ephemeral: mine.raw, ts, nonce, capabilities,
    intro: JSON.stringify(intro), ack: JSON.stringify(ack), ackTs,
    sendKey: hex(buyerSide.sendKey), recvKey: hex(buyerSide.recvKey), binding: hex(buyerSide.channelBinding),
    messages: messages.map(hex),
    sent: messages.map((m) => hex(out.encrypt(m))),
    received: messages.map((m) => hex(back.encrypt(m))),
  };
});

// --- payment messages ---

const payments = (() => {
  const text = (b) => Buffer.from(b).toString('utf8');
  const spend = { channelId: word(), cumulativeAmount: '1234567', metadataHash: word(), metadata: '0x00ff', spendingAuthSig: `0x${hex(bytes(65))}` };
  const open = { ...spend, reserveSalt: word(), reserveMaxAmount: '1000000', reserveDeadline: 1790000900 };
  const batch = {
    ...spend,
    reserveBatch: {
      cumulativeAmount: '900000', metadataHash: word(), metadata: '0x01', spendingAuthSig: `0x${hex(bytes(65))}`,
      maxAmount: '5000000', deadline: 1790000901, reserveAuthSig: `0x${hex(bytes(65))}`,
    },
  };
  return {
    spend: text(p.encodeSpendingAuth(spend)), open: text(p.encodeSpendingAuth(open)), batch: text(p.encodeSpendingAuth(batch)),
  };
})();

const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'antseed', 'vectors_tests.blood');
const json = JSON.stringify({ keys, texts, datas, channels, typed, usages, frames, requests, responses, chunks, handshakes, payments });
if (json.includes('"##')) throw new Error('the data would end the Blood string early');
writeFileSync(out, `// Generated by tools/vectors.mjs from the official Antseed code. Do not edit.
namespace antseed.vectors

pub const JSON: str = r##"${json}"##
`);
console.log(`${out}: ${json.length} bytes`);
