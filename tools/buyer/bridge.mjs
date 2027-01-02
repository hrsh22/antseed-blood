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

export function session(src, input, last) {
  return native.session(src, input, last);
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

// A decoder-produced block is well-formed Unicode. Pass ambiguous,
// multiline, escaped or error events to the original SSE/JSON parser.
export function textBlock(block, anthropic) {
  const text = native.event(block, anthropic);
  if (text === null) return null;
  return anthropic
    ? { type: 'content_block_delta', delta: { type: 'text_delta', text } }
    : { type: 'response.output_text.delta', delta: text };
}

export const score = native.score;

const protocols = ['openai-chat-completions', 'anthropic-messages', 'openai-responses'];
export function convertRequest(request, options, path, headersForTargetProtocol) {
  const from = protocols.indexOf(options.from), to = protocols.indexOf(options.to);
  if (from < 0 || to < 0 || from === to || !(request.body instanceof Uint8Array)) return null;
  const tuple = native.convert(request.body, from, to, options.streamRequested == null ? 2 : Number(options.streamRequested));
  if (!tuple) return null;
  const [body, requestedModel, streamRequested] = tuple;
  const headers = headersForTargetProtocol(request.headers, options.to);
  if (to === 2) headers['x-antseed-client-stream-requested'] = String(streamRequested);
  return { request: { ...request, path, headers, body }, streamRequested, requestedModel, includeReasoning: false };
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
