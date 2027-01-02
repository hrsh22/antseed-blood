// Injected into the isolated buyer's ProxyMux module. Only outgoing HTTP
// frames are combined. Payment, verification and receive paths still use
// the original protocol package.
const codecs = [encodeHttpRequest, encodeHttpResponse, encodeHttpRequestChunk, encodeHttpResponseChunk];
function packet(kind, value) { return { kind, value }; }
function wireFrame({ type, messageId, payload }) {
  const { kind, value } = payload;
  return httpFrame(kind, type, messageId, value, MAX_PAYLOAD_SIZE) ??
    encodeFrame({ type, messageId, payload: codecs[kind](value) });
}
