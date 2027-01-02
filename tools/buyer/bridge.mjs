// Installed only in the isolated CLI. Antseed chooses the policy, target
// strings and first genuine turn before asking Blood to encode them.
import { createRequire } from 'node:module';
const native = createRequire(import.meta.url)('./buyer.node');
const empty = '';
function quoted(obj, key) {
  return Object.hasOwn(obj, key) && typeof obj[key] === 'string' ? JSON.stringify(obj[key]) : empty;
}

export function rewrite(src, obj, strip) {
  return native.rewrite(src, strip ? empty : quoted(obj, 'model'), strip ? empty : quoted(obj, 'service'), strip);
}

// Transaction-local offsets, passed explicitly through the dispatch context.
// A router or chat override that supplies another body invalidates the plan.
const utf8 = new TextDecoder();
export function openRoute(plan, body) {
  if (!plan) return null;
  plan.body = null;
  const spans = new Uint32Array(14);
  const packed = native.route(body, spans);
  if (!packed) return null;
  const fields = {};
  for (const [i, key] of ['model', 'service', 'routing'].entries()) {
    const start = spans[i*2];
    if (start) fields[key] = JSON.parse(utf8.decode(packed.subarray(start, spans[i*2+1])));
  }
  plan.body = body;
  plan.packed = packed;
  plan.spans = spans;
  plan.fields = fields;
  return { ...fields };
}

export function editRoute(plan, obj, strip, headers, withContentLength, completionBodies) {
  const body = native.rewrite(plan.packed, strip ? empty : quoted(obj, 'model'),
    strip ? empty : quoted(obj, 'service'), strip, plan.spans);
  if (!body) throw new Error('Inconsistent buyer route offsets');
  plan.packed = plan.body = body;
  plan.fields = { ...obj };
  completionBodies?.set(body, {});
  return { body, headers: withContentLength(headers, body.length) };
}

// These two fields outrank synthetic IDs. Leave their interpretation to
// sessionKeyFromBody, including Claude Code's nested user_id string.
export function identityFields(plan, raw, read) {
  if (!plan || plan.body !== raw) return read();
  const s = plan.spans;
  const fields = {};
  if (s[10]) fields.metadata = JSON.parse(utf8.decode(plan.packed.subarray(s[10], s[11])));
  if (s[12]) fields.prompt_cache_key = JSON.parse(utf8.decode(plan.packed.subarray(s[12], s[13])));
  return fields;
}

export function firstTurn(plan, raw) {
  if (!plan || !raw || plan.body !== raw) return null;
  const s = plan.spans;
  const slot = s[6] ? 6 : 8;
  if (!s[slot]) return null;
  return native.firstTurn(plan.packed.subarray(s[slot], s[slot + 1]));
}

export function session(src, input, last) {
  return native.session(src, input, last);
}

// IncomingMessage yields Buffers. Own one exact-sized Uint8Array, even
// for a single chunk backed by a shared Node slab.
export function collectBody(chunks) {
  if (chunks.length === 1) return new Uint8Array(chunks[0]);
  let size = 0;
  for (const part of chunks) size += part.length;
  // Own a standalone (unpooled) allocation. The parts cover it in
  // full before it leaves this synchronous call.
  const body = new Uint8Array(Buffer.allocUnsafeSlow(size).buffer);
  let at = 0;
  for (const part of chunks) { body.set(part, at); at += part.length; }
  return body;
}

// Only the proxy's telemetry uses this projection. Leave all usage
// arithmetic to Antseed. With no reported tokens Antseed estimates from
// actual generated text, so give it the original bytes in that case.
export function telemetryUsage(read, requestBody, response, prefix, fullBody) {
  const reports = prefix ? native.reports(response.body, prefix) : native.reports(response.body);
  if (reports) {
    const result = read(requestBody, { statusCode: response.statusCode, body: reports });
    if (!result.estimated && (result.usage.inputTokens > 0 || result.usage.outputTokens > 0)) return result;
  }
  return read(requestBody, prefix ? { ...response, body: fullBody() } : response);
}

// Only for requestShape and requestWantsStreaming. Never substitute
// these two fields for a full request in the adapter or conversation log.
export function routingHints(body) {
  if (!(body instanceof Uint8Array)) return null;
  const flags = native.hints(body);
  return flags ? { max_tokens: flags >>> 1, stream: !!(flags & 1) } : null;
}

export const serviceName = native.service;
export const noRouting = native.noRouting;

// Node's UTF-8 conversion replaces unpaired surrogates. JSON.stringify
// preserves them as escapes, so leave those particular strings to the CLI.
function delta(kind, id, model, number, index, text) {
  if (typeof text !== 'string' || !text.isWellFormed() ||
      typeof id !== 'string' || !id.isWellFormed() || typeof model !== 'string' || !model.isWellFormed() ||
      !Number.isSafeInteger(index) || index < 0 || !Number.isSafeInteger(number) || number < 0) return null;
  return native.delta(kind, id, model, number, index, text);
}

export function chatDelta(event, id, model, created, reasoning) {
  if (event.type === 'text_delta') return delta(0, id, model, created, 0, event.delta);
  if (event.type === 'reasoning_delta' && reasoning) return delta(1, id, model, created, 0, event.delta);
  if (event.type === 'tool_call_delta') return delta(2, id, model, created, event.index, event.argumentsDelta);
  return null;
}

export function streamDelta(events) {
  if (events.length !== 1) return null;
  const { event, data } = events[0];
  if (event === 'content_block_delta') {
    const d = data.delta;
    if (d.type === 'text_delta') return delta(3, '', '', 0, data.index, d.text);
    if (d.type === 'thinking_delta') return delta(4, '', '', 0, data.index, d.thinking);
    if (d.type === 'input_json_delta') return delta(5, '', '', 0, data.index, d.partial_json);
  }
  if (event === 'response.output_text.delta') return delta(6, data.item_id, '', data.sequence_number, data.output_index, data.delta);
  return null;
}

export const score = native.score;

const protocols = ['openai-chat-completions', 'anthropic-messages', 'openai-responses'];
export function convertRequest(request, options, path, headersForTargetProtocol) {
  const from = protocols.indexOf(options.from), to = protocols.indexOf(options.to);
  if (from < 0 || to < 0 || from === to || !(request.body instanceof Uint8Array)) return null;
  const stream = options.streamRequested == null ? 2 : Number(options.streamRequested);
  const tuple = native.convert(request.body, from, to, stream | (options.structuredOutput === true ? 4 : 0));
  if (!tuple) return null;
  const [body, requestedModel, streamRequested, includeReasoning] = tuple;
  const headers = headersForTargetProtocol(request.headers, options.to);
  if (to === 2) headers['x-antseed-client-stream-requested'] = String(streamRequested);
  return { request: { ...request, path, headers, body }, streamRequested, requestedModel, includeReasoning };
}

// The adapter interprets reported counts and maps them to the target's
// usage object. Only these small values cross into JS as strings.
export function plainAnswer(response, options, extractUsage, render, messageId) {
  if (response.statusCode < 200 || response.statusCode >= 300) return null;
  const from = protocols.indexOf(options.from), to = protocols.indexOf(options.to);
  if (from < 0 || to < 0 || from === to) return null;
  const src = response.body;
  const spans = native.plainReply(src, from);
  if (!spans) return null;
  const field = i => JSON.parse(utf8.decode(src.subarray(spans[i], spans[i+1])));
  const id = field(0), model = field(2);
  const usage = extractUsage(spans[6] ? { usage: field(6) } : {}, options.from);
  // Use the official renderer for the small protocol-specific usage
  // fields, including cached and reasoning counts. Text stays in Blood.
  const metadata = render({ id, model, usage, stopReason: 'stop', output: [] });
  const finish = to === 0 ? metadata.choices[0].finish_reason : to === 1 ? metadata.stop_reason : messageId(id);
  // Stream usage differs from JSON even for the same set of tokens.
  // Chat omits its cache breakdown. Messages reports the total input at
  // the start and output plus reasoning at the end.
  let counts = metadata.usage;
  if (options.streamRequested && to === 0) {
    const { prompt_tokens_details, ...streamUsage } = counts;
    counts = streamUsage;
  } else if (options.streamRequested && to === 1) {
    const { input_tokens, cache_read_input_tokens, ...end } = counts;
    counts = { start: { input_tokens: usage.inputTokens, output_tokens: 0 }, end };
  }
  const tag = to | (options.streamRequested ? 8 : 0);
  return native.answer(tag, id, model, src.subarray(spans[4], spans[5]), finish,
    JSON.stringify(counts), metadata.created ?? metadata.created_at ?? 0, from === 0 ? 2 : 0);
}

export function encodeAnswer(protocol, body, canonical) {
  if (canonical.reasoning || canonical.output.length !== 1) return null;
  const item = canonical.output[0];
  if (item.type !== 'text' || !item.text || item.phase) return null;
  const to = protocols.indexOf(protocol);
  if (to === 2 && body.status !== 'completed') return null;
  const finish = to === 0 ? body.choices[0].finish_reason : to === 1 ? body.stop_reason : body.output[0].id;
  if (typeof finish !== 'string' || !finish.isWellFormed() || !item.text.isWellFormed() ||
      !body.model.isWellFormed() || !body.id.isWellFormed()) return null;
  return native.answer(to, body.id, body.model, item.text, finish, JSON.stringify(body.usage),
    body.created ?? body.created_at ?? 0, body.end_turn === undefined ? 0 : body.end_turn ? 2 : 1);
}

// Hold only the unfinished event. Each byte enters a geometrically grown
// buffer once and the decoder sees only complete blocks. No JS string
// concatenation or repeated scan of a growing partial line.
function appendFragment(scanner, data, old) {
  const size = old + data.length;
  let buffer = scanner.pendingBytes;
  if (!buffer || buffer.length < size) {
    // Round up once so the second half of a split token usually fits.
    // Only the initialized prefix is visible to the decoder.
    buffer = new Uint8Array(2 ** Math.ceil(Math.log2(size)));
    if (old) buffer.set(scanner.pendingBytes.subarray(0, old));
    scanner.pendingBytes = buffer;
  }
  buffer.set(data, old);
  scanner.pendingSize = size;
  return buffer.length === size ? buffer : buffer.subarray(0, size);
}

function completeBlock(data) {
  const n = data.length;
  return n >= 2 && data[n-1] === 10 && (data[n-2] === 10 || (data[n-2] === 13 && data[n-3] === 10));
}

export function readEvents(scanner, decoder, bytes, done, source, parse) {
  if (!bytes.length && !done) return [];
  const old = scanner.pendingSize || 0;
  const data = old ? appendFragment(scanner, bytes, old) : bytes;
  const n = data.length;
  if (!done && !completeBlock(data)) {
    const end = native.boundary(data, old);
    if (!end) {
      if (!old) appendFragment(scanner, bytes, 0);
      return [];
    }
    if (end < n) {
      scanner.pendingBytes = null;
      appendFragment(scanner, data.subarray(end), 0);
      return readBlock(scanner, decoder, data.subarray(0, end), false, source, parse);
    }
  }
  if (old) {
    scanner.pendingBytes = null;
    scanner.pendingSize = 0;
  }
  return readBlock(scanner, decoder, data, done, source, parse);
}

function readBlock(scanner, decoder, bytes, done, source, parse) {
  if (scanner.aligned && !scanner._partial && !scanner._block.length) {
    const pairs = native.frames(bytes, source);
    if (typeof pairs === 'string') {
      if (source === 0) return [{ event: null, data: pairs }];
      return [{ token: source === 1
        ? { type: 'content_block_delta', delta: { type: 'text_delta', text: pairs } }
        : { type: 'response.output_text.delta', delta: pairs } }];
    }
    if (pairs) {
      const events = [];
      for (let i = 0; i < pairs.length; i += 2) {
        const event = pairs[i], data = pairs[i + 1];
        if (event !== true) events.push({ event, data });
        else events.push({ token: source === 1
          ? { type: 'content_block_delta', delta: { type: 'text_delta', text: data } }
          : { type: 'response.output_text.delta', delta: data } });
      }
      return events;
    }
  }
  // TextDecoder owns the first BOM, replacement of invalid sequences,
  // and the stock adapter's rules for an unfinished last event.
  const decoded = source === 0 && !bytes.length ? '' : decoder.decode(bytes, { stream: !done });
  scanner.aligned = true;
  return scanner.push(decoded).map(parse);
}

export function stripHistory(request, messages) {
  if (!(request.body instanceof Uint8Array)) return null;
  const body = native.stripHistory(request.body, messages);
  if (!body) return null;
  if (body === request.body) return request;
  const headers = { ...request.headers };
  for (const key in headers) if (key.toLowerCase() === 'content-length') headers[key] = String(body.length);
  return { ...request, headers, body };
}

// Only pay for incremental parsing when another call actually needs to
// wait. An unfinished string or object cannot yet be valid JSON.
export function openArguments() {
  let state = null, text = '';
  return {
    push(part) {
      text += part;
      if (state !== null && state !== 1) state = native.argumentPrefix(state, part);
    },
    complete() {
      state ??= native.argumentPrefix(0, text);
      return state === 1 && wholeArguments(text);
    },
    reset() { text = ''; state = null; },
  };
}

export function wholeArguments(text) {
  const result = native.wholeArguments(text);
  if (result !== null) return result;
  try { JSON.parse(text); return true; } catch { return false; }
}

// FrameDecoder promises an independent payload. Keep that ownership
// boundary even for Buffer input, whose slice method would alias the source.
export function receivePacket(src, max) {
  if (src.length < 9 || src.length - 9 > max || src[0] < 33 || src[0] > 36) return null;
  const messageId = native.packet(src);
  if (messageId === null) return null;
  const payload = src.constructor === Uint8Array ? src.slice(9) : new Uint8Array(src.subarray(9));
  return [{ type: src[0], messageId, payload }];
}

// Keep incomplete headers in the protocol decoder's _buffer. Once Blood
// validates all nine bytes, build the final payload in its own storage.
// Grow only as bytes arrive, independent of an untrusted advertised size.
function appendPayload(frame, chunk) {
  const size = frame.used + chunk.length;
  if (size > frame.payload.length) {
    const next = new Uint8Array(Math.min(frame.size, Math.max(size, frame.payload.length * 2)));
    next.set(frame.payload);
    frame.payload = next;
  }
  frame.payload.set(chunk, frame.used);
  frame.used = size;
}

export function finishPacket(decoder, chunk) {
  const frame = decoder._http;
  const remaining = frame.size - frame.used;
  if (chunk.length < remaining) {
    appendPayload(frame, chunk);
    return [];
  }
  appendPayload(frame, chunk.length === remaining ? chunk : chunk.subarray(0, remaining));
  decoder._http = undefined;
  const message = { type: frame.type, messageId: frame.messageId, payload: frame.payload };
  if (chunk.length === remaining) return [message];
  const messages = decoder.feed(chunk.subarray(remaining));
  messages.unshift(message);
  return messages;
}

export function receivePackets(decoder, chunk, max) {
  const prefix = decoder._buffer;
  const spans = native.packets(prefix, chunk, max);
  if (spans === null) return null;
  if (spans === 0) {
    if (chunk.length) {
      const header = new Uint8Array(prefix.length + chunk.length);
      header.set(prefix);
      header.set(chunk, prefix.length);
      decoder._buffer = header;
    }
    return [];
  }
  const messages = new Array(spans.length / 2);
  let pos = -prefix.length;
  for (let i = 0; i < spans.length; i += 2) {
    const type = pos < 0 ? prefix[0] : chunk[pos];
    const messageId = spans[i], size = spans[i + 1];
    const start = pos + 9, end = start + size;
    // A mixed batch may leave a partial HTTP payload in the stock decoder.
    let payload;
    if (start < 0) {
      payload = new Uint8Array(Math.min(end, chunk.length) - start);
      payload.set(prefix.subarray(9));
      payload.set(chunk.subarray(0, end), -start);
    } else {
      payload = chunk.constructor === Uint8Array ? chunk.slice(start, end) : new Uint8Array(chunk.subarray(start, end));
    }
    if (end > chunk.length) {
      decoder._http = { type, messageId, size, used: payload.length, payload };
      messages.length--;
      pos = chunk.length;
      break;
    }
    messages[i / 2] = { type, messageId, payload };
    pos = end;
  }
  if (pos < chunk.length) decoder._buffer = new Uint8Array(chunk.subarray(pos));
  else if (prefix.length) decoder._buffer = new Uint8Array(0);
  return messages;
}

// The mux exclusively owns this payload. Hand its body view to the
// recipient without retaining unrelated packets or the socket's buffer.
export function incomingChunk(src) {
  const requestId = native.incoming(src, true);
  if (requestId === null) return null;
  const i = 2 + (src[0] << 8) + src[1];
  return { requestId, data: src.subarray(i + 5), done: src[i] === 1 };
}

export function incomingResponse(src) {
  const fields = native.incoming(src, false);
  if (!fields) return null;
  const headers = {};
  for (let i = 3; i < fields.length; i += 2) headers[fields[i]] = fields[i + 1];
  return { requestId: fields[0], statusCode: fields[1], headers, body: src.subarray(fields[2]) };
}

// ProxyMux passes its body by reference until the frame is written.
// Fields containing NUL cannot use the packed label representation.
// Blood checks the exact field count and asks for the original codec.
export function httpFrame(kind, type, id, value, max) {
  if (kind >= 2) return native.wire(kind, type, id, +!!value.done, 0, value.requestId, value.data, max);
  let labels = value.requestId;
  if (!kind) labels += '\0' + value.method + '\0' + value.path;
  const headers = value.headers;
  let count = 0;
  for (const name of Object.keys(headers)) {
    if (typeof headers[name] !== 'string') return null;
    labels += '\0' + name + '\0' + headers[name];
    count++;
  }
  return native.wire(kind, type, id, kind ? value.statusCode : 0, count, labels, value.body ?? new Uint8Array(), max);
}
// Apply a complete observation atomically to the same state used by
// the stock tracker for multiple choices, loose lines and unusual events.
export function applyQuality(t, chunk) {
  const f = native.quality(chunk);
  if (!f) return false;
  if (f & 1) t.sawEvent = true;
  if (f & 2) t.content.recognised = true;
  if (f & 4) t.content.answered = true;
  if (f & 8) t.choices.feed(0, f & (128 | 256 | 512) ? 'finished' : null);
  if (f & 16) t.anthropicStream = true;
  if (f & 32) t.ended = true;
  if (f & 64) t.hasError = true;
  if (f & 128) t.finishReason = 'stop';
  if (f & 256) { t.finishReason = 'length'; t.content.truncated = true; }
  if (f & 512) t.finishReason = 'tool_call';
  return true;
}

export const policy = native.policy;
export const classify = native.classify;
export const catalog = native.catalog;

// Map the adapter's normalized observations into Blood's stream state.
// A steady run with no new observation needs no transition or array copy.
const endings = [null, null, null, null, 'error', 'incomplete', 'no_answer', 'completed', 'cut_off'];
export function streamFlow(normalizer, renderer, cutOff) {
  let state = 0, activeTool = null;
  const outcome = () => endings[state];
  const adaptChunk = chunk => {
    if (state >= 4) return renderer.render([], chunk, outcome());
    if ((activeTool !== null || (state & 1)) && !chunk.done && completeBlock(chunk.data) && normalizer.readyForRun(activeTool)) {
      const scanner = normalizer.scanner;
      let input = chunk.data;
      if (scanner.pendingSize) {
        input = appendFragment(scanner, input, scanner.pendingSize);
        scanner.pendingSize = 0;
        scanner.pendingBytes = null;
      }
      let data;
      if (activeTool === null) {
        data = renderer.textRun(input, normalizer);
      } else {
        // The parser owns slot assignment. A change of id, slot or field
        // shape rejects the entire run before either side advances.
        const tool = normalizer.currentTool(activeTool);
        if (tool?.call && Number.isSafeInteger(tool.raw) && tool.raw >= 0) {
          const run = renderer.toolRun(input, normalizer, activeTool, tool.raw);
          if (run) {
            tool.call.arguments += run[1];
            data = run[0];
          }
        }
      }
      if (data) return [{ requestId: chunk.requestId, data, done: chunk.done }];
      if (input !== chunk.data) chunk = { ...chunk, data: input };
    }
    const events = normalizer.feed(chunk);
    let flags = chunk.done ? 64 : 0;
    let reason = '';
    for (let i = 0; i < events.length; i++) {
      const event = events[i];
      activeTool = null;
      if (event.type === 'text_delta') {
        if (!((flags | state) & 1) && event.delta.trim()) flags |= 1;
      } else if (event.type === 'tool_call_start' || event.type === 'tool_call_delta') {
        activeTool = event.index;
        if (!(state & 2)) flags |= 2;
      } else if (event.type === 'response_done' || event.type === 'response_error') {
        if (event.type === 'response_error') flags |= 4;
        else {
          flags |= 8;
          if (event.incomplete) flags |= 16;
          if (event.finishReason === null) flags |= 32;
          if (typeof event.finishReason === 'string') reason = event.finishReason;
        }
        events.length = i + 1;
        break;
      }
    }
    if (flags) state = native.advance(state, flags, reason);
    if (state === 8) events.push(cutOff);
    return renderer.render(events, chunk, outcome());
  };
  function failStream(requestId, message, code = null) {
    if (state >= 4) return [];
    state = native.advance(state, 4, '');
    return renderer.render([{ type: 'response_error', message, code }],
      { requestId, data: new Uint8Array(0), done: true }, outcome());
  }
  return { adaptChunk, failStream, outcome };
}

export function deltaRun(data, normalizer, target, number, index, item = '', id = '', model = '', raw, call = '') {
  if (normalizer.source === 0) {
    id = normalizer.parser.getId();
    model = normalizer.parser.getModel();
  }
  if (!id.isWellFormed() || !model.isWellFormed() || !item.isWellFormed()) return null;
  if (raw === undefined) return native.deltaRun(data, normalizer.source, target, id, model, item, number, index);
  if (!call.isWellFormed()) return null;
  return native.deltaRun(data, normalizer.source, target, id, model, item, number, index, raw, call);
}

export const gather = native.gather;

export const record = native.record;
