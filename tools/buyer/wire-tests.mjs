import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export async function wire(upstream, buyer, native, compare) {
  const url = file => pathToFileURL(realpathSync(join(upstream, 'packages', file))).href;
  const mux = url('buyer-core/dist/proxy-mux.js');
  const { ProxyMux: original } = await import(mux + '?stock');
  await import(pathToFileURL(join(buyer, 'blood-loader.mjs')));
  const { ProxyMux: migrated } = await import(mux);
  assert.match(migrated.prototype.sendProxyRequest.toString(), /wireFrame/);
  const protocol = await import(url('protocol/dist/request-codec.js'));
  const { encodeFrame } = await import(url('protocol/dist/framing.js'));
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
