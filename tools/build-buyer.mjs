// Build an optional buyer from a built checkout. Never patch the checkout,
// installed packages, or the gateway's default CLI.
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const upstream = resolve(process.argv[2] ?? '../antseed-upstream');
const cli = join(upstream, 'apps/cli');
// Rewritten modules no longer match the original TypeScript line map.
// In particular, the adapter and transport modules also change directory.
const read = path => readFileSync(path, 'utf8').replace(/\n\/\/# sourceMappingURL=[^\r\n]+\s*$/, '\n');
function replace(source, from, to, count = 1) {
  if (source.split(from).length !== count + 1) throw new Error(`Unexpected Antseed build at ${from}`);
  return source.replaceAll(from, () => to);
}

// Preserve Antseed's existing alias, pin, and option decisions. Only the
// representation of the three input fields and the splice operation change.
function plannedRoutes(source, local) {
  source = replace(source, 'function takeRoutingOptions(request)', 'function takeRoutingOptions(request, plan = null)');
  const read = local
    ? 'const fields = parseJsonObject(request.body);\n    completionBodies.set(request.body, { parsed: fields });'
    : "if (request.body instanceof Uint8Array && noRouting(request.body)) return { kind: 'none' };\n    const obj = parseJsonObject(request.body);";
  const plan = 'const parts = openRoute(plan, request.body);\n    ';
  source = replace(source, read, plan + (local
    ? 'const fields = parts ?? parseJsonObject(request.body);\n    completionBodies.set(request.body, parts ? {} : { parsed: fields });'
    : read.replace('if (request.body', 'if (!parts && request.body').replace('= parseJsonObject', '= parts ?? parseJsonObject')));
  const fields = local ? 'rest' : 'obj';
  const encode = 'encodeRewrittenJsonBody(request.body, ' + fields + ', request.headers, true)';
  source = replace(source, encode, 'parts ? editRoute(plan, ' + fields + ', true, request.headers, withContentLength) : ' + encode);
  for (const sig of ['substituteRoutedModelAlias(body, headers, defaultRoutedModel', 'rewritePeerPinnedServiceInBody(body, headers']) {
    const start = source.indexOf('export function ' + sig + ')');
    const end = source.indexOf('\n}', start);
    if (start === -1 || end === -1) throw new Error('Missing buyer route ' + sig);
    let fn = replace(source.slice(start, end), sig + ')', sig + ', plan = null)');
    const parse = local ? 'const fields = requestJson(body);' : 'const obj = parseJsonObject(body);';
    fn = replace(fn, parse, parse.replace('= ', '= plan?.body === body ? { ...plan.fields } : '));
    const emit = 'encodeRewrittenJsonBody(body, obj, headers)';
    fn = replace(fn, emit, 'plan?.body === body ? editRoute(plan, obj, false, headers, withContentLength) : ' + emit);
    source = source.slice(0, start) + fn + source.slice(end);
  }
  source = replace(source, 'function extractRequestedService(request)', 'function extractRequestedService(request, plan = null)');
  if (local) {
    source = source.replaceAll('request.headers, withContentLength)', 'request.headers, withContentLength, completionBodies)')
      .replaceAll('headers, withContentLength)', 'headers, withContentLength, completionBodies)');
  }
  return source;
}

function requests(source) {
  if (source.includes('function encodeRewrittenJsonBody(obj, headers)')) {
    source = replace(source, 'encodeRewrittenJsonBody(obj, headers)', 'encodeRewrittenJsonBody(original, obj, headers)', 5);
    source = replace(source, '= encodeRewrittenJsonBody(original, obj, headers)', '= encodeRewrittenJsonBody(body, obj, headers)', 4);
    const parse = 'const obj = parseJsonObject(request.body);';
    source = replace(source, parse, `if (request.body instanceof Uint8Array && noRouting(request.body)) return { kind: 'none' };\n    ${parse}`);
    source = replace(source, 'encodeRewrittenJsonBody(obj, request.headers)', 'encodeRewrittenJsonBody(request.body, obj, request.headers, true)');
  } else {
    // The local CLI already retains a parsed body. Transfer that exact value
    // when Blood certifies the bytes round-trip unchanged. Any normalization
    // by JSON.stringify must still be parsed from the final wire bytes.
    source = replace(source, 'completionBodies.set(rewritten, {});',
      'completionBodies.set(rewritten, encoded ? { parsed: obj } : {});');
    source = replace(source, 'encodeRewrittenJsonBody(request.body, rest, request.headers)', 'encodeRewrittenJsonBody(request.body, rest, request.headers, true)');
  }
  source = replace(source, 'function encodeRewrittenJsonBody(original, obj, headers)', 'function encodeRewrittenJsonBody(original, obj, headers, strip = false)');
  const local = source.includes('const completionBodies = new WeakMap()');
  source = plannedRoutes(source, local);
  const parsed = local ? 'const parsed = requestFields(request);' : 'const parsed = extractRequestBodyFields(request.headers, request.body);';
  const guard = local ? '!completionBodies.has(request.body) && ' : '';
  source = replace(source, parsed, `if (plan?.body === request.body && contentType.startsWith('application/json')) {
        return (plan.fields.service ?? plan.fields.model ?? '').trim() || null;
    }
    if (${guard}contentType.startsWith('application/json') && request.body instanceof Uint8Array) {
        const name = serviceName(request.body);
        if (name !== null) return name.trim() || null;
    }
    ${parsed}`);
  const bodyFields = 'const parsed = bodyFields !== undefined ? bodyFields : ';
  source = replace(source, bodyFields, bodyFields + (local
    ? '(!completionBodies.has(body) && routingHints(body)) || ' : 'routingHints(body) ?? '));
  return "import { openRoute, editRoute, rewrite, serviceName, noRouting, routingHints } from './blood.mjs';\n" + replace(source, 'const rewritten = new TextEncoder().encode(JSON.stringify(obj));',
    'const encoded = rewrite(original, obj, strip);\n    const rewritten = encoded ?? new TextEncoder().encode(JSON.stringify(obj));');
}

function quality(source) {
  const feed = 'const text = this.decoder.decode(chunk, { stream: true });';
  return "import { applyQuality } from './blood.mjs';\n" + replace(source, feed, `if (this.bloodReady && chunk.length <= MAX_SSE_EVENT_CHARS && applyQuality(this, chunk)) return;
        // Let TextDecoder consume the initial BOM. A blank line guarantees
        // neither the UTF-8 decoder nor the line scanner has pending bytes.
        const n = chunk.length;
        this.bloodReady = n >= 2 && chunk[n-1] === 10 &&
            (chunk[n-2] === 10 || (chunk[n-2] === 13 && chunk[n-3] === 10));
        ${feed}`);
}

function identity(source) {
  source = replace(source, 'syntheticSessionKeyFromBody(body)', 'syntheticSessionKeyFromBody(body, rawBody, plan)');
  source = replace(source, 'syntheticSessionKeyFromBody(parsedBody)', 'syntheticSessionKeyFromBody(parsedBody, rawBody, plan)');
  source = replace(source, 'extractConversationIdentity(headers, parsedBody)', 'extractConversationIdentity(headers, parsedBody, rawBody, plan)');
  source = replace(source, '|| sessionKeyFromBody(parsedBody)',
    "|| sessionKeyFromBody(typeof parsedBody === 'function' ? identityFields(plan, rawBody, parsedBody) : parsedBody)");
  const synthetic = 'function syntheticSessionKeyFromBody(body, rawBody, plan) {';
  source = replace(source, synthetic, synthetic + "\n    const prefix = firstTurn(plan, rawBody);\n    if (prefix) return 'synthetic-' + prefix;\n    if (typeof body === 'function') body = body();");
  // Later turns can dwarf the selected prefix. Use Antseed's small parsed
  // slice there, avoiding a second walk through an unrelated history.
  const before = 'const stablePrefix = JSON.stringify(candidate.slice(0, index + 1));';
  const user = 'const text = normalizeConversationText(raw);';
  source = replace(source, user, `const ordinary = classify(raw, false);
                if (ordinary !== null) return ordinary;
                ${user}`);
  const marker = 'function containsKnownTitleInstructionMarker(text) {';
  source = replace(source, marker, `${marker}
    const match = classify(text, true);
    if (match !== null) return match;`);
  return "import { classify, firstTurn, identityFields, session } from './blood.mjs';\n" + replace(source, before, `if (rawBody && index + 1 === candidate.length) {
                const digest = session(rawBody, candidate === body['input'], index);
                if (digest) return 'synthetic-' + digest;
            }
            ${before}`);
}

function adapterCopy(adapter, name, imports, patch) {
  const base = join(adapter, 'dist');
  const source = read(join(base, name + '.js')).replace(/from '\.\/([^']+)'/g,
    (_, file) => 'from ' + JSON.stringify(pathToFileURL(join(base, file)).href));
  const result = join(modules, 'blood-' + name + '.js');
  writeFileSync(result, `import { ${imports} } from './blood.mjs';\n` + patch(source));
  run(process.execPath, ['--check', result]);
}

function conversions(adapter, entry) {
  adapterCopy(adapter, 'request-transform', 'convertRequest, stripHistory', source => {
    for (const [name, messages] of [['ReasoningItems', false], ['ThinkingBlocks', true]]) {
      const signature = `export function withoutAdapter${name}(request) {`;
      source = replace(source, signature, `${signature}\n    const clean = stripHistory(request, ${messages});\n    if (clean) return clean;`);
    }
    const line = 'const normalized = normalize(body);';
    const parse = 'const body = parseJsonObject(request.body);';
    if (!source.includes(parse) || source.indexOf(parse) > source.indexOf(line)) throw new Error('Unexpected request adapter');
    return source.replace(parse, `const fast = convertRequest(request, options, path, headersForTargetProtocol);
    if (fast) return fast;
    ${parse}`);
  });
  adapterCopy(adapter, 'response-transform', 'encodeAnswer, plainAnswer', source => {
    const utils = pathToFileURL(join(adapter, 'dist/utils.js')).href;
    const call = 'const source = errorEventStreamAsJson(response, options.from);';
    source = `import { extractReportedUsage, openAIResponsesMessageId } from ${JSON.stringify(utils)};\n` +
      replace(source, call, `const bytes = plainAnswer(response, options, extractReportedUsage, render, openAIResponsesMessageId);
    if (bytes) return { response: { ...response, headers: options.streamRequested ? streamHeaders(response.headers) : jsonHeaders(response.headers), body: bytes }, noAnswer: false };
    ${call}`);
    const before = 'headers: jsonHeaders(response.headers),\n            body: encodeJson(body),';
    return replace(source, before, before.replace('encodeJson(body)', 'encodeAnswer(options.to, body, canonical) ?? encodeJson(body)'));
  });
  const source = replace(read(entry), 'transformRequest, transformResponse, transformResponseWithOutcome, withoutAdapterReasoningItems, withoutAdapterThinkingBlocks, ', '');
  writeFileSync(entry, "export { transformResponse, transformResponseWithOutcome } from './blood-response-transform.js';\nexport { transformRequest, withoutAdapterReasoningItems, withoutAdapterThinkingBlocks } from './blood-request-transform.js';\n" + source);
}

function streams() {
  const adapter = join(upstream, 'packages/api-adapter');
  if (JSON.parse(read(join(adapter, 'package.json'))).version !== '0.1.83') throw new Error('Expected api-adapter 0.1.83');
  const entry = join(modules, 'service-api-adapter.js');
  const exports = replace(read(entry), 'export { createStreamingAdapter, ', 'export { ');
  writeFileSync(entry, "export { createStreamingAdapter } from './blood-stream.js';\n" + exports);

  conversions(adapter, entry);
  let source = read(join(adapter, 'dist/stream-transform.js'));
  const lifecycle = source.match(/let ending = null;[\s\S]*?(?=    return \{\n        adaptStart\(response\))/)?.[0];
  if (!lifecycle?.includes('events.push(STREAM_CUT_OFF)') || !lifecycle.includes('const failStream ='))
    throw new Error('Unexpected adapter lifecycle');
  source = replace(source, lifecycle, 'const { adaptChunk, failStream, outcome } = streamFlow(normalizer, renderer, STREAM_CUT_OFF);\n');
  source = replace(source, 'outcome: () => ending,', 'outcome,');
  source = replace(source, 'return [...emitted];', 'return emitted;');
  source = replace(source, 'render(events, chunk) {\n            const chunks = [];', `textRun(data, normalizer) {
            return deltaRun(data, normalizer, 0, createdTimestamp, 0, '', responseId || fallbackId, responseModel);
        },
        toolRun(data, normalizer, slot, raw) {
            return deltaRun(data, normalizer, 0, createdTimestamp, slot, '', responseId || fallbackId, responseModel, raw);
        },
        render(events, chunk) {
            const chunks = [];`);
  source = replace(source, 'render(events, chunk) {\n            const emitted = [];', `textRun(data, normalizer) {
            if (openTextIndex === null || openToolIndex !== null || heldTools.size) return null;
            return deltaRun(data, normalizer, 1, 0, openTextIndex);
        },
        toolRun(data, normalizer, slot, raw) {
            if (slot !== openToolIndex || heldTools.size) return null;
            const run = deltaRun(data, normalizer, 1, 0, toolBlockIndexes.get(slot), '', '', '', raw);
            if (run) openToolArguments.push(run[1]);
            return run;
        },
        render(events, chunk) {
            const emitted = [];`);
  source = replace(source, 'render(events, chunk, outcome) {', `textRun(data, normalizer) {
            if (!outputStarted || messageOutputIndex === null) return null;
            const run = deltaRun(data, normalizer, 2, sequenceNumber, messageOutputIndex, getMessageId());
            if (!run) return null;
            textBuffer += run[1];
            sequenceNumber += run[2];
            lastWritten = 'text';
            return run[0];
        },
        toolRun(data, normalizer, slot, raw) {
            const call = toolCalls.get(slot);
            if (!call || !toolOutputIndexes.has(slot) || closedToolCalls.has(slot)) return null;
            const run = deltaRun(data, normalizer, 2, sequenceNumber, toolOutputIndexes.get(slot),
                openAIResponsesFunctionCallId(call.id), '', '', raw, call.id);
            if (run) {
                call.arguments += run[1];
                sequenceNumber += run[2];
                lastWritten = slot;
            }
            return run;
        },
        render(events, chunk, outcome) {`);
  source = replace(source, 'feed(chunk) {\n            emitted.length = 0;', `source: 0, parser, scanner: parser.scanner,
        readyForRun() { return responseStarted && parser.readyForRun(); },
        currentTool: parser.currentTool,
        feed(chunk) {
            emitted.length = 0;`);
  const utils = join(modules, 'blood-utils');
  mkdirSync(join(utils, 'node_modules'), { recursive: true });
  for (const dep of ['tokenx', '@antseed/protocol']) {
    const path = [adapter, upstream].map(base => join(base, 'node_modules', dep)).find(existsSync);
    const local = join(utils, 'node_modules', dep);
    mkdirSync(dirname(local), { recursive: true });
    symlinkSync(path, local, 'dir');
  }
  let scanner = read(join(adapter, 'dist/utils.js'));
  scanner = replace(scanner, 'let lastSlot = null;', 'let lastSlot = null, lastRaw = null;');
  scanner = replace(scanner, 'lastSlot = idx;', 'lastSlot = idx; lastRaw = rawIdx;');
  scanner = replace(scanner, 'getModel: () => model,', `getModel: () => model, scanner: sseBlocks,
        currentTool(index) {
            if (lastSlot !== index || slotByIndex.get(lastRaw) !== index) return null;
            return { raw: lastRaw, call: toolCalls.get(index) };
        },
        readyForRun() {
            return !sawDoneMarker && finishReason === null && !heldReasoning && sseBlocks.aligned &&
                !sseBlocks._partial && !sseBlocks._block.length;
        },`);
  scanner = replace(scanner, "from './speech-audio.js'", 'from ' + JSON.stringify(pathToFileURL(join(adapter, 'dist/speech-audio.js')).href));
  scanner = replace(scanner, "const decoded = data.length > 0 ? streamDecoder.decode(data, { stream: !done }) : '';", '');
  scanner = replace(scanner, 'for (const block of sseBlocks.push(decoded)) {\n                const event = parseSseBlock(block);',
    'for (const event of readEvents(sseBlocks, streamDecoder, data, done, 0, parseSseBlock)) {');
  writeFileSync(join(utils, 'index.js'), "import { readEvents } from '../blood.mjs';\n" + scanner);
  source = replace(source, "from './utils.js'", "from './blood-utils/index.js'");
  source = replace(source, 'const chunks = [];', `if (events.length === 1) {
                const data = chatDelta(events[0], responseId || fallbackId, responseModel, createdTimestamp, options.includeReasoning);
                if (data) return [{ requestId: chunk.requestId, data, done: chunk.done }];
            }
            const chunks = [];`);
  source = replace(source, 'data: encodeSseEvents(emitted)', 'data: streamDelta(emitted) ?? encodeSseEvents(emitted)', 2);
  const whole = source.match(/const isWholeJson = \(text\) => \{[\s\S]*?\n    \};/)?.[0];
  if (!whole?.includes('JSON.parse(text)')) throw new Error('Unexpected tool validation');
  source = replace(source, whole, '');
  source = replace(source, "let openToolArguments = '';", 'const openToolArguments = openArguments();');
  source = replace(source, "openToolArguments = '';", 'openToolArguments.reset();', 2);
  source = replace(source, 'openToolArguments += event.argumentsDelta;', 'openToolArguments.push(event.argumentsDelta);');
  source = replace(source, 'openToolArguments += delta;', 'openToolArguments.push(delta);');
  source = replace(source, 'isWholeJson(openToolArguments)', 'openToolArguments.complete()', 2);
  const boundary = 'function createResponsesStreamNormalizer(options) {';
  const parts = source.split(boundary);
  if (parts.length !== 2) throw new Error('Unexpected stream normalizer layout');
  source = parts.map((part, i) => {
    const feed = 'feed(chunk) {\n            const emitted = [];';
    const ready = i === 0 ? 'finishReason === null' : '(tool !== null || streamedText)';
    const mapping = i === 0 ? 'toolBlockIndexes' : 'toolOutputIndexes';
    const param = i === 0 ? 'blockIndex' : 'outputIndex';
    const lookup = `const toolIndexFor${i === 0 ? 'Block' : 'Output'} = (${param}) => {`;
    part = replace(part, lookup, `let lastRaw = null;\n    ${lookup}\n        lastRaw = ${param};`);
    part = replace(part, feed, `source: ${i + 1}, scanner: sseBlocks,
        currentTool(index) {
            if (${mapping}.get(lastRaw) !== index || !toolCalls.has(index)) return null;
            return { raw: lastRaw, call: toolCalls.get(index) };
        },
        readyForRun(tool) {
            return responseStarted && ${ready} && sseBlocks.aligned &&
                !sseBlocks._partial && !sseBlocks._block.length;
        },
        ${feed}`);
    part = replace(part, 'const text = decoder.decode(chunk.data, { stream: !chunk.done });', '');
    part = replace(part, 'for (const block of sseBlocks.push(text)) {\n                const event = parseSseBlock(block);',
      `for (const event of readEvents(sseBlocks, decoder, chunk.data, chunk.done, ${i + 1}, parseSseBlock)) {\n                const token = event?.token;`);
    return replace(part, 'const parsed = parseJsonSafe(event.data);', 'const parsed = token ?? parseJsonSafe(event.data);');
  }).join(boundary);
  const file = join(modules, 'blood-stream.js');
  writeFileSync(file, "import { chatDelta, streamDelta, readEvents, openArguments, streamFlow, deltaRun } from './blood.mjs';\n" + source);
  run(process.execPath, ['--check', file]);
}

function tcpRecords(bridge) {
  const sdk = join(upstream, 'packages/node');
  const secure = realpathSync(join(sdk, 'dist/p2p/secure-channel.js'));
  const connection = realpathSync(join(sdk, 'dist/p2p/connection-manager.js'));
  const src = read(secure);
  const start = src.indexOf('function counterIv(');
  const end = src.indexOf('export function createTransportCrypto(');
  if (start < 0 || end <= start ||
      !src.includes('const AEAD_ALGORITHM = "aes-256-gcm";') || !src.includes('const AEAD_TAG_BYTES = 16;') ||
      !src.includes('const FRAME_HEADER_BYTES = 4;') || !src.includes('const MAX_FRAME_PLAINTEXT_BYTES = 16 * 1024 * 1024;')) {
    throw Error('Unexpected encrypted TCP transport');
  }
  const recordModule = "import { record } from " + JSON.stringify(bridge) + ";\n" +
    src.slice(0, start) + read(join(root, 'tools/buyer/records.mjs')) + src.slice(end);
  writeFileSync(join(modules, 'blood-secure.js'), recordModule);
  let socket = replace(read(connection), 'const deliver = (chunk) => {', 'const deliver = (chunk, owned = false) => {');
  socket = replace(socket, 'this._crypto.decryptor.push(chunk)', 'this._crypto.decryptor.push(chunk, owned)');
  writeFileSync(join(modules, 'blood-connection.js'), replace(socket,
    'deliver(new Uint8Array(chunk));', 'deliver(this._crypto ? chunk : new Uint8Array(chunk), true);'));
  return { secure, connection };
}

// The CLI uses the workspace's shared dependency graph. Interpose only
// exact installed module URLs and remove the hook once loaded. No
// package on disk is patched.
function wire() {
  const core = join(upstream, 'packages/buyer-core');
  const protocol = join(upstream, 'packages/protocol');
  if (JSON.parse(read(join(core, 'package.json'))).version !== '0.1.77' ||
      JSON.parse(read(join(protocol, 'package.json'))).version !== '0.1.30') throw new Error('Unexpected buyer wire protocol');
  const original = realpathSync(join(core, 'dist/proxy-mux.js'));
  let mux = read(original);
  mux = replace(mux, 'encodeHttpRequest(', 'packet(0, ', 2);
  mux = replace(mux, 'encodeHttpResponse(', 'packet(1, ', 2);
  mux = replace(mux, 'encodeHttpRequestChunk(', 'packet(2, ');
  mux = replace(mux, 'encodeHttpResponseChunk(', 'packet(3, ', 4);
  mux = replace(mux, 'encodeFrame(', 'wireFrame(', 9);
  mux = replace(mux, 'data: body.slice(offset, end)', 'data: body.subarray(offset, end)');
  const bridge = pathToFileURL(join(target, 'dist/proxy/blood.mjs')).href;
  const { secure, connection } = tcpRecords(bridge);
  mux = replace(mux, 'decodeHttpResponseChunk(frame.payload)', 'incomingChunk(frame.payload) ?? decodeHttpResponseChunk(frame.payload)', 4);
  mux = replace(mux, 'decodeHttpResponse(frame.payload)', 'incomingResponse(frame.payload) ?? decodeHttpResponse(frame.payload)', 2);
  const framing = realpathSync(join(protocol, 'dist/framing.js'));
  const feed = 'feed(chunk) {';
  let decoder = replace(read(framing), feed, `${feed}
        if (this._http) return finishPacket(this, chunk);
        if (!this._buffer.length) {
            const packet = receivePacket(chunk, MAX_PAYLOAD_SIZE);
            if (packet) return packet;
        }
        const batch = receivePackets(this, chunk, MAX_PAYLOAD_SIZE);
        if (batch) return batch;`);
  decoder = replace(decoder, 'reset() {', 'reset() { this._http = undefined;');
  decoder = replace(decoder, 'return this._buffer.length;', 'return this._http ? 9 + this._http.used : this._buffer.length;');
  writeFileSync(join(modules, 'blood-framing.js'), `import { receivePacket, receivePackets, finishPacket } from ${JSON.stringify(bridge)};\n${decoder}`);
  const source = `import { httpFrame, incomingChunk, incomingResponse } from ${JSON.stringify(bridge)};
import { MAX_PAYLOAD_SIZE } from '@antseed/protocol/messages';
${read(join(root, 'tools/buyer/mux.mjs'))}
${mux}`;
  const accumulator = realpathSync(join(core, 'dist/stream-buffer.js'));
  const slabs = read(accumulator);
  const first = slabs.indexOf('const output = new Uint8Array(prefix.length + this.totalBytes);');
  const last = slabs.indexOf('this.clear();', first);
  if (first < 0 || last < 0) throw Error('Missing stream buffer assembly');
  let buffer = replace(slabs, 'slabs = [];\n    tailUsed', 'slabs = [];\n    last = EMPTY;\n    tailUsed');
  buffer = replace(buffer, 'this.slabs.push(slab);', 'this.slabs.push(slab); this.last = slab;');
  buffer = replace(buffer, 'this.slabs = [];', 'this.slabs = []; this.last = EMPTY;');
  const opening = slabs.indexOf('let offset = 0;');
  const growth = slabs.indexOf('if (offset < chunk.length)', opening);
  if (opening < 0 || growth < 0) throw Error('Missing stream-buffer growth');
  buffer = replace(buffer, slabs.slice(opening, growth), `const current = this.last;
        const offset = current.length - this.tailUsed;
        if (chunk.length <= offset) {
            if (chunk.length === 1) current[this.tailUsed] = chunk[0];
            else current.set(chunk, this.tailUsed);
            this.tailUsed += chunk.length;
            this.totalBytes += chunk.length;
            return true;
        }
        if (offset) {
            current.set(chunk.subarray(0, offset), this.tailUsed);
            this.totalBytes += offset;
        }
        `);
  // A full slab can be constructed directly from its input. This is an
  // owned copy even for a Buffer or an offset view. Only partial slabs
  // need a zeroed tail for later appends.
  buffer = replace(buffer, `const slab = new Uint8Array(size);
            slab.set(offset === 0 ? chunk : chunk.subarray(offset));`, `const rest = offset === 0 ? chunk : chunk.subarray(offset);
            const slab = size === needed ? new Uint8Array(rest) : new Uint8Array(size);
            if (size !== needed) slab.set(rest);`);
  buffer = replace(buffer, slabs.slice(first, last), `const output = gather(prefix, this.slabs, this.tailUsed, prefix.length + this.totalBytes);
        `);
  writeFileSync(join(modules, 'blood-buffer.js'), `import { gather } from ${JSON.stringify(bridge)};\n${buffer}`);
  const patched = join(modules, 'blood-mux.js');
  writeFileSync(patched, source);
  run(process.execPath, ['--check', patched]);
  writeFileSync(join(modules, 'blood-loader.mjs'), `import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
const modules = new Map([
  [${JSON.stringify(pathToFileURL(secure).href)}, './blood-secure.js'],
  [${JSON.stringify(pathToFileURL(connection).href)}, './blood-connection.js'],
  [${JSON.stringify(pathToFileURL(accumulator).href)}, './blood-buffer.js'],
  [${JSON.stringify(pathToFileURL(original).href)}, './blood-mux.js'],
  [${JSON.stringify(pathToFileURL(framing).href)}, './blood-framing.js'],
]);
const hook = registerHooks({ load(url, context, next) {
  const file = modules.get(url);
  if (!file) return next(url, context);
  modules.delete(url);
  if (!modules.size) hook.deregister();
  return { format: 'module', shortCircuit: true, source: readFileSync(new URL(file, import.meta.url), 'utf8') };
} });
`);
  const entry = join(dist, 'cli/index.js');
  // Static imports link before evaluation. Register the hook before
  // linking even the stock CLI's eager dependency graph.
  renameSync(entry, join(dist, 'cli/blood-entry.js'));
  writeFileSync(entry, "#!/usr/bin/env node\nimport '../proxy/blood-loader.mjs';\nawait import('./blood-entry.js');\n");
}

function catalog(source) {
  // The CLI and selectLowestPricedCanonicalOffers both group by the
  // same peer and canonical key. A singleton is already its own cheapest
  // offer. Keep Antseed's tie and coding-only rules for duplicate groups.
  source = replace(source, `const duplicateOffers = offersByPeerModel.get(peerModelKey) ?? [];
        duplicateOffers.push(offer);
        offersByPeerModel.set(peerModelKey, duplicateOffers);`,
    `const group = offersByPeerModel.get(peerModelKey);
        if (group) group.duplicateOffers.push(offer);
        else offersByPeerModel.set(peerModelKey, { key, duplicateOffers: [offer] });`);
  source = replace(source, `const selectedOffers = new Set(selectLowestPricedCanonicalOffers(allOffers));
    for (const duplicateOffers of offersByPeerModel.values()) {
        const offer = duplicateOffers.find((candidate) => selectedOffers.has(candidate));
        if (!offer)
            continue;
        const key = canonicalModelKey(offer.serviceId);
        if (!key)
            continue;`, `for (const { key, duplicateOffers } of offersByPeerModel.values()) {
        const offer = duplicateOffers.length === 1
            ? duplicateOffers[0] : selectLowestPricedCanonicalOffers(duplicateOffers)[0];
        if (!offer) continue;`);
  const aggregate = 'function aggregateModelCapabilities(entry) {';
  source = replace(source, aggregate, aggregate + '\n    if (aggregateOffers(entry, guaranteedIntersection)) return;');
  source = replace(source, 'const ranked = rankModelRoutes(', 'const ranked = rankBuyerRoutes(');
  return "import { aggregateOffers } from './blood-catalog.mjs';\nimport { rankBuyerRoutes } from './blood-ranking.mjs';\n" + source;
}

function video(source) {
  // Incoming chunks own their bytes until ServerResponse has drained.
  // Completion, verification, price, acknowledgement and slot ownership
  // are entirely the original Antseed implementation.
  source = replace(source, 'response.write(Buffer.from(chunk.data))', 'response.write(chunk.data)');
  return replace(source, 'response.end(Buffer.from(answer));', 'response.end(answer);');
}

function telemetry(source) {
  source = replace(source, 'function computeResponseTelemetry(request, response, selectedPeer)',
    'function computeResponseTelemetry(request, response, selectedPeer, prefix = null, fullBody = null)');
  return "import { telemetryUsage } from './blood.mjs';\n" + replace(source, 'usageForBilling(request.body, response)',
    'telemetryUsage(usageForBilling, request.body, response, prefix, fullBody)');
}

function proxy(source) {
  source = replace(source, 'let routingOptions = {};', 'const routePlan = {};\n        let routingOptions = {};');
  source = replace(source, 'takeRoutingOptions(serializedReq)', 'takeRoutingOptions(serializedReq, routePlan)');
  source = replace(source, 'request: serializedReq, requiredParameters,', 'request: serializedReq, routePlan, requiredParameters,');
  source = replace(source, 'substituteRoutedModelAlias(serializedReq.body, serializedReq.headers, effectiveRoutedModel)',
    'substituteRoutedModelAlias(serializedReq.body, serializedReq.headers, effectiveRoutedModel, context.routePlan)');
  source = replace(source, 'rewritePeerPinnedServiceInBody(serializedReq.body, serializedReq.headers)',
    'rewritePeerPinnedServiceInBody(serializedReq.body, serializedReq.headers, context.routePlan)');
  source = replace(source, 'const requestedService = extractRequestedService(serializedReq);',
    'const requestedService = extractRequestedService(serializedReq, context.routePlan);');
  // ServerResponse accepts Uint8Array. Completed adapter outputs and
  // received packet bodies remain immutable while Node drains its writes.
  source = replace(source, 'res.write(Buffer.from(bytes));', 'res.write(bytes);');
  source = replace(source, 'res.end(Buffer.from(response.body));', 'res.end(response.body);');
  source = replace(source, 'computeResponseTelemetry(requestForPeer, { ...response, body: fullBody() }, selectedPeer)',
    'computeResponseTelemetry(requestForPeer, response, selectedPeer, started.body, fullBody)');
  source = "import { collectBody, routingHints } from './blood.mjs';\n" +
    replace(source, 'const body = Buffer.concat(chunks);', 'const body = collectBody(chunks);');
  source = replace(source, 'new Uint8Array(body)', 'body', 2);
  // The local CLI already has a parsed object for the current body.
  // In stock Antseed, avoid building it again just to weigh a route.
  if (!source.includes('const fields = requestFields(request);')) {
    const head = 'function requestShape(request) {\n    const fields = ';
    source = replace(source, head, head +
      "(request.headers['content-type']?.toLowerCase().startsWith('application/json') ? routingHints(request.body) : null) ?? ");
  }
  source = "import { rankBuyerRoutes, policyPasses } from './blood-ranking.mjs';\n" +
    replace(source, 'rankModelRoutes(', 'rankBuyerRoutes(', 2);
  const filter = `const allowed = ranked.filter((candidate) => {
                const facts = this._policyFacts(candidate.peer, candidate.offer, { includeFreeOnlyPricing, targetProtocol: candidate.targetProtocol });`;
  source = replace(source, filter, `const evidence = ranked.length > 2 && !includeFreeOnlyPricing ? ranked.map(candidate =>
                this._policyFacts(candidate.peer, candidate.offer, { includeFreeOnlyPricing, targetProtocol: candidate.targetProtocol })) : null;
            const passes = evidence && policyPasses(ranked, evidence, requestPolicy, buyerPreferences, includeFreeOnlyPricing);
            const allowed = ranked.filter((candidate, i) => {
                if (passes?.[9 + i * 10]) return true;
                const facts = evidence ? evidence[i] : this._policyFacts(candidate.peer, candidate.offer, { includeFreeOnlyPricing, targetProtocol: candidate.targetProtocol });`);
  // Delay the full tree until the first consumer that actually needs it.
  // Keep the original request even if the dispatch later changes its model.
  source = replace(source, `const conversationBody = isConversationRequest
            ? parseRequestBodyObject(serializedReq.body, serializedReq.headers)
            : null;`, `const inputRequest = serializedReq;
        let parsedConversation;
        const readConversation = () => {
            if (parsedConversation === undefined) parsedConversation = isConversationRequest
                ? parseRequestBodyObject(inputRequest.body, inputRequest.headers) : null;
            return parsedConversation;
        };`);
  source = replace(source, 'extractConversationIdentity(serializedReq.headers, conversationBody)',
    'extractConversationIdentity(serializedReq.headers, readConversation, serializedReq.body, routePlan)');
  source = replace(source, 'serializedReq.body, conversationBody,', 'serializedReq.body, readConversation(),');
  source = replace(source, 'conversationIdentity, serializedReq.headers, conversationBody)', 'conversationIdentity, serializedReq.headers, readConversation())');
  source = replace(source, 'earlierTurns: () => hasEarlierTurns(conversationBody)', 'earlierTurns: () => hasEarlierTurns(readConversation())');
  return replace(source, 'systemRoutedModel, conversationIdentity, conversationBody, storedConversation,',
    'systemRoutedModel, conversationIdentity, get conversationBody() { return readConversation(); }, storedConversation,');
}

const build = join(root, 'build');
const target = join(build, 'buyer-cli');
const marker = '.blood-buyer';
if (existsSync(target) && !existsSync(join(target, marker))) throw new Error(`Unrecognized directory ${target}`);
const manifest = JSON.parse(read(join(cli, 'package.json')));
if (manifest.version !== '0.1.294') throw new Error('Expected Antseed CLI 0.1.294');
mkdirSync(build, { recursive: true });
const stage = mkdtempSync(join(build, 'buyer-'));
const dist = join(stage, 'dist');
const modules = join(dist, 'proxy');
function run(program, args) {
  execFileSync(program, args, { cwd: root, stdio: 'inherit' });
}
try {
  cpSync(join(cli, 'dist'), dist, { recursive: true, dereference: true });
  copyFileSync(join(cli, 'package.json'), join(stage, 'package.json'));
  // pnpm may install a dependency at the package level or hoist it.
  for (const name of Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies })) {
    const dep = [cli, dirname(cli), upstream].map(base => join(base, 'node_modules', name)).find(existsSync);
    if (!dep && manifest.optionalDependencies?.[name]) continue;
    if (!dep) throw new Error('Missing CLI dependency ' + name);
    const local = join(stage, 'node_modules', name);
    mkdirSync(dirname(local), { recursive: true });
    symlinkSync(dep, local, 'dir');
  }
  for (const [name, patch] of [['video-download', video], ['telemetry', telemetry], ['response-quality', quality], ['request-utils', requests], ['conversation-identity', identity], ['buyer-proxy', proxy], ['network-models', catalog]]) {
    const file = join(modules, name + '.js');
    writeFileSync(file, patch(read(file)));
    run(process.execPath, ['--check', file]);
  }
  copyFileSync(join(root, 'tools/buyer/bridge.mjs'), join(modules, 'blood.mjs'));
  if (JSON.parse(read(join(upstream, 'packages/node/package.json'))).version !== '0.2.216') throw new Error('Expected @antseed/node 0.2.216');
  copyFileSync(join(root, 'tools/buyer/ranking.mjs'), join(modules, 'blood-ranking.mjs'));
  copyFileSync(join(root, 'tools/buyer/catalog.mjs'), join(modules, 'blood-catalog.mjs'));
  streams();
  wire();
  const lib = join(stage, 'libbuyer.a');
  run('blood', ['--frozen', 'build', 'buyer', '--emit', 'staticlib', '--emit-header', join(stage, 'buyer.h'), '-o', lib]);
  const include = process.env.NODE_INCLUDE_DIR ?? resolve(dirname(process.execPath), '../include/node');
  run(process.env.CC ?? 'cc', ['-O3', '-Wall', '-Wextra', '-Werror', '-std=c11', '-fPIC', '-I', stage, '-I', include,
    'tools/buyer/addon.c', lib, ...(process.platform === 'darwin' ? ['-bundle', '-undefined', 'dynamic_lookup'] : ['-shared', '-lm', '-ldl', '-pthread']),
    '-o', join(modules, 'buyer.node')]);
  run(process.execPath, [join(modules, 'blood.mjs')]);
  chmodSync(join(dist, 'cli/index.js'), 0o755);
  writeFileSync(join(stage, marker), 'Generated by tools/build-buyer.mjs\n');
  rmSync(target, { recursive: true, force: true });
  renameSync(stage, target);
  console.log(join(target, 'dist/cli/index.js'));
} finally {
  rmSync(stage, { recursive: true, force: true });
}
