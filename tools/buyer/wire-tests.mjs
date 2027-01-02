import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export async function wire(upstream, buyer, native, compare) {
  const url = file => pathToFileURL(realpathSync(join(upstream, 'packages', file))).href;
  const mux = url('buyer-core/dist/proxy-mux.js');
  const framing = url('protocol/dist/framing.js');
  const { FrameDecoder: Stock } = await import(framing + '?stock');
  await import(pathToFileURL(join(buyer, 'blood-loader.mjs')));
  const { ProxyMux: original } = await import(mux + '?stock');
  const { ProxyMux: migrated } = await import(mux);
  assert.match(migrated.prototype.sendProxyRequest.toString(), /wireFrame/);
  const protocol = await import(url('protocol/dist/request-codec.js'));
  const { encodeFrame, FrameDecoder: Fast } = await import(framing);
  assert.match(Fast.prototype.feed.toString(), /receivePacket/);
  const { MAX_PAYLOAD_SIZE, MessageType: type } = await import(url('protocol/dist/messages.js'));
  const requestId = 'id😀';
  const headers = { model: 'Ω', 'content-type': 'application/json', empty: '' };
  const req = { requestId, headers, path: '/v1/chat/completions?x=é', method: 'POST', statusCode: 207 };
  const kinds = [[type.HttpRequest, protocol.encodeHttpRequest], [type.HttpResponse, protocol.encodeHttpResponse],
    [type.HttpRequestChunk, protocol.encodeHttpRequestChunk], [type.HttpResponseEnd, protocol.encodeHttpResponseChunk]];
  for (const size of [0, 51, 65536]) {
    const data = Uint8Array.from({ length: size + 7 }, (_, i) => i % 256).subarray(7);
    const value = { ...req, body: data, data, done: true };
    for (const [i, [tag, encode]] of kinds.entries()) {
      compare('frame ' + i + ' ' + size, () => encodeFrame({ type: tag, messageId: -2, payload: encode(value) }),
        () => native.httpFrame(i, tag, -2, value, MAX_PAYLOAD_SIZE), size < 100 ? 100 : 10);
    }
  }
  for (const size of [0, 128, 65536]) {
    const data = Uint8Array.from({ length: size }, (_, i) => i & 255);
    for (const full of [false, true]) {
      const encode = full ? protocol.encodeHttpResponse : protocol.encodeHttpResponseChunk;
      const decode = full ? protocol.decodeHttpResponse : protocol.decodeHttpResponseChunk;
      const nativeRead = full ? native.incomingResponse : native.incomingChunk;
      const payload = encode({ ...req, data, body: data, done: false });
      const bytes = encodeFrame({ type: full ? type.HttpResponse : type.HttpResponseChunk, messageId: 0xffffffff, payload });
      assert.deepEqual(nativeRead(payload), decode(payload));
      for (const cut of [0, 1, 5, 9, bytes.length - 1]) {
        const a = new Stock(), b = new Fast();
        for (const piece of [bytes.subarray(0, cut), bytes.subarray(cut), Buffer.concat([bytes, bytes])]) {
          assert.deepEqual(b.feed(piece), a.feed(piece));
          assert.equal(b.bufferedBytes, a.bufferedBytes);
        }
      }
      const buf = Buffer.from(bytes);
      const frames = new Fast().feed(buf);
      buf.fill(0);
      assert.deepEqual(frames, new Stock().feed(bytes));
      assert.equal(nativeRead(payload.subarray(0, payload.length - 1)), null);
      const a = new Stock(), b = new Fast();
      compare('receive ' + (full ? 'response ' : 'chunk ') + size,
        () => decode(a.feed(bytes)[0].payload), () => nativeRead(b.feed(bytes)[0].payload), size < 256 ? 100 : 10);
    }
  }
  const payment = encodeFrame({ type: type.SpendingAuth, messageId: 1, payload: new Uint8Array() });
  assert.equal(native.receivePacket(payment, MAX_PAYLOAD_SIZE), null);
  batches({ Stock, Fast, native, encodeFrame, payment, max: MAX_PAYLOAD_SIZE, compare });
  for (const id of ['\ufeffid', 'a\0b', '']) {
    const data = protocol.encodeHttpResponseChunk({ requestId: id, done: true, data: new Uint8Array() });
    assert.deepEqual(native.incomingChunk(data) ?? protocol.decodeHttpResponseChunk(data), protocol.decodeHttpResponseChunk(data));
  }
  const record = (Mux, request) => {
    const frames = [];
    const mux = new Mux({ send: f => frames.push(f) }, { uploadThresholdBytes: 512 });
    mux.sendProxyRequest(request, () => {}, () => {}, { cancelRemotely: true });
    mux.cancelProxyRequest(request.requestId);
    mux.sendProxyResponse(request);
    mux.sendProxyChunk({ requestId, data: request.body, done: false });
    mux.sendProxyChunk({ requestId, data: new Uint8Array(), done: true });
    mux.sendProxyError(requestId);
    return frames;
  };
  for (const size of [0, 512, 513, 500000]) {
    const value = { ...req, body: Uint8Array.from({ length: size }, (_, i) => i * 7) };
    for (const request of [value, { ...value, headers: { ...headers, test: 'a\0b' } }]) {
      assert.deepEqual(record(migrated, request), record(original, request));
    }
  }
  console.log('ok   HTTP wire bytes, chunked uploads, replies, errors and cancellations');
}

function batches({ Stock, Fast, native, encodeFrame, payment, max, compare }) {
  const packet = (type, messageId, size) => encodeFrame({
    type, messageId, payload: Uint8Array.from({ length: size }, (_, i) => (i + type) & 255),
  });
  const http = Buffer.concat(Array.from({ length: 9 }, (_, i) => packet(32 + i, 0xffffffff - i, i * 3)));
  const mixed = Buffer.concat([http, payment, packet(17, 0, 5), http]);
  const state = { _buffer: new Uint8Array() };
  assert.equal(native.receivePackets(state, mixed, max), null);
  assert.deepEqual(native.receivePackets(state, http, max), new Stock().feed(http));
  for (const bytes of [http, mixed]) {
    for (let cut = 0; cut <= bytes.length; cut++) {
      const a = new Stock(), b = new Fast();
      for (const part of [bytes.subarray(0, cut), Buffer.alloc(0), bytes.subarray(cut)]) {
        const borrowed = Buffer.from(part);
        const actual = b.feed(borrowed);
        borrowed.fill(0);
        assert.deepEqual(actual, a.feed(part));
        assert.equal(b.bufferedBytes, a.bufferedBytes);
      }
    }
    const a = new Stock(), b = new Fast();
    for (const byte of bytes) {
      const part = new Uint8Array([byte]);
      assert.deepEqual(b.feed(part), a.feed(part));
      assert.equal(b.bufferedBytes, a.bufferedBytes);
    }
    for (const n of [5, 9, 23]) {
      b.feed(packet(33, 8, 60).subarray(0, n));
      assert.equal(b.bufferedBytes, n);
      b.reset();
      assert.equal(b.bufferedBytes, 0);
      assert.deepEqual(b.feed(bytes), a.feed(bytes));
    }
  }
  const invalid = packet(34, 99, 0);
  new DataView(invalid.buffer).setUint32(5, max + 1);
  for (let n = 0; n < 9; n++) {
    const a = new Stock(), b = new Fast();
    const prefix = Buffer.concat([http, invalid.subarray(0, n)]);
    assert.deepEqual(b.feed(prefix), a.feed(prefix));
    const error = decoder => {
      try { decoder.feed(invalid.subarray(n)); } catch (e) { return [e.name, e.message]; }
      assert.fail('Expected a length error');
    };
    assert.deepEqual(error(b), error(a));
    assert.equal(b.bufferedBytes, 0);
    assert.deepEqual(b.feed(http), a.feed(http));
    assert.throws(() => b.feed(Buffer.concat([http, invalid])), /exceeds maximum/);
    assert.equal(b.bufferedBytes, 0);
  }
  const partial = new Fast();
  partial.feed(packet(33, 2, 15).subarray(0, 11));
  assert.throws(() => partial.feed(Buffer.concat([Buffer.alloc(13), invalid])), /exceeds maximum/);
  assert.equal(partial.bufferedBytes, 0);
  const batch = new Uint8Array(Buffer.concat(Array.from({ length: 64 }, (_, i) => packet(34, i, 256))));
  const frame = packet(33, 0xffffffff, 65536);
  const parts = Array.from({ length: Math.ceil(frame.length / 1024) }, (_, i) => frame.subarray(i * 1024, (i + 1) * 1024));
  const decode = (C, chunks) => {
    const decoder = new C();
    let result;
    for (const chunk of chunks) result = decoder.feed(chunk);
    return result;
  };
  compare('receive 64 combined', () => decode(Stock, [batch]), () => decode(Fast, [batch]));
  compare('receive 64 KiB split', () => decode(Stock, parts), () => decode(Fast, parts));
}
