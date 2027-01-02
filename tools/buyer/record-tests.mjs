import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Run after wire() registers the optional CLI's real module hooks.
export async function records(upstream, native, compare) {
  const url = file => pathToFileURL(realpathSync(join(upstream, 'packages/node/dist/p2p', file))).href;
  const secure = url('secure-channel.js');
  const stock = await import(secure + '?stock');
  const fast = await import(secure);
  const { PeerConnection } = await import(url('connection-manager.js'));
  assert.match(PeerConnection.prototype.attachRawSocket.toString(), /push\(chunk, owned\)/);
  assert.match(fast.FrameDecryptor.toString(), /record\(/);
  const a = fast.generateEphemeralKeyPair(), b = stock.generateEphemeralKeyPair();
  const transcript = {
    initiatorPeerId: 'a', responderPeerId: 'b', initiatorNonce: '1', responderNonce: '2',
    initiatorPubHex: a.publicKeyHex, responderPubHex: b.publicKeyHex,
  };
  const clientKeys = fast.deriveSessionKeys(a.privateKey, b.publicKeyHex, transcript, true);
  const client = fast.createTransportCrypto(clientKeys);
  const server = stock.createTransportCrypto(stock.deriveSessionKeys(b.privateKey, a.publicKeyHex, transcript, false));
  assert.deepEqual(client.channelBinding, server.channelBinding);
  for (const size of [0, 1, 127, 4096, 65536, 1048576, stock.MAX_FRAME_PLAINTEXT_BYTES]) {
    const plain = new Uint8Array(randomBytes(size + 7)).subarray(7);
    assert.deepEqual(server.decryptor.push(client.encryptor.encrypt(plain)), [plain]);
    assert.deepEqual(client.decryptor.push(server.encryptor.encrypt(plain)), [plain]);
  }
  assert.throws(() => client.encryptor.encrypt(new Uint8Array(stock.MAX_FRAME_PLAINTEXT_BYTES + 1)), /exceeds/);

  const key = randomBytes(32);
  const original = new stock.FrameEncryptor(key);
  const messages = [new Uint8Array(), Uint8Array.of(11, 0, 8), new Uint8Array(39)];
  const wire = Buffer.concat(messages.map(m => original.encrypt(m)));
  for (let i = 0; i <= wire.length; i++) {
    const decoder = new fast.FrameDecryptor(key);
    const start = Buffer.from(wire.subarray(0, i));
    const result = decoder.push(start);
    start.fill(0);
    assert.deepEqual(result.concat(decoder.push(wire.subarray(i))), messages);
  }
  const big = new Uint8Array(randomBytes(131073));
  const bytes = Buffer.concat([wire, original.encrypt(big), original.encrypt(messages[1])]);
  for (const owned of [true, false]) {
    for (const step of [1, 17, 511, 512, 1024, 4093, 4096, 65536]) {
      const decoder = new fast.FrameDecryptor(key);
      const result = [];
      for (let i = 0; i < bytes.length; i += step) {
        const part = bytes.subarray(i, i + step);
        const chunk = owned ? part : Buffer.from(part);
        result.push(...decoder.push(chunk, owned));
        if (!owned) chunk.fill(0);
      }
      assert.deepEqual(result, [...messages, big, messages[1]]);
    }
  }
  const corrupt = Buffer.from(wire);
  corrupt[corrupt.length - 1] ^= 1;
  for (const invalid of [corrupt, wire.subarray(20), Buffer.alloc(4), Buffer.from([1, 0, 0, 17]), Buffer.alloc(4, 255)]) {
    const dec = new fast.FrameDecryptor(key);
    assert.throws(() => dec.push(invalid));
    assert.throws(() => dec.push(wire), /closed/);
  }
  for (const counter of [-1n, 1n << 64n]) {
    assert.throws(() => native.record(key, counter, wire, 4, 16, false), /Invalid/);
  }
  const conn = new PeerConnection({ remotePeerId: 'b', isInitiator: true });
  const socket = Object.assign(new EventEmitter(), {
    setKeepAlive() {}, destroy() { this.destroyed = true; },
  });
  const delivered = [];
  conn.on('message', m => delivered.push(m));
  conn.attachRawSocket(socket, undefined, fast.createTransportCrypto({ ...clientKeys, recvKey: key }));
  socket.emit('data', corrupt);
  assert.deepEqual(delivered, []);
  assert.equal(socket.destroyed, true);
  assert.match(conn.failureReason.message, /record failed/);
  console.log('ok   encrypted TCP interop, fragmentation, channel binding and fatal authentication errors');

  for (const [size, count, step] of [[128, 64, 0], [65536, 1, 0], [65536, 1, 1024], [1048576, 1, 65536]]) {
    const key = randomBytes(32), plain = randomBytes(size);
    const writer = new stock.FrameEncryptor(key);
    const records = Buffer.concat(Array.from({ length: count }, () => writer.encrypt(plain)));
    const parts = [];
    for (let i = 0; i < records.length; i += step || records.length) parts.push(records.subarray(i, i + (step || records.length)));
    const open = sdk => {
      const decoder = new sdk.FrameDecryptor(key);
      let result;
      for (const part of parts) result = decoder.push(part, true);
      return result;
    };
    compare('TCP open ' + count + ' x ' + size + ' split ' + step, () => open(stock), () => open(fast), size < 100000 ? 5 : 1);
    if (step && size === 65536) continue;
    const ref = new stock.FrameEncryptor(key), test = new fast.FrameEncryptor(key);
    compare('TCP seal ' + size, () => ref.encrypt(plain), () => test.encrypt(plain), size === 128 ? 100 : 1);
  }
}
