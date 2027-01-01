#!/usr/bin/env node
// Writes gateway/vectors_tests.blood: answers from the official Antseed gateway that the Blood gateway
// must reproduce exactly.
//
//   node tools/gateway-vectors.mjs <path to an antseed checkout with apps/cli built>
//
// The inputs come from a fixed-seed generator, so running it twice gives the same file. All ids here
// are made up. Never put a real one in.
import { writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { registerHooks } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const upstream = process.argv[2];
if (!upstream) {
  console.error('usage: node tools/gateway-vectors.mjs <antseed checkout>');
  process.exit(2);
}
// Some of the functions to compare with aren't exported. This exports them while loading, and leaves the files alone.
const PRIVATE = ['canonicalizeRoute', 'forwardedHeaders', 'tunnelRequestSource', 'filterModelAnswer', 'freeSellerPricing'];
registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);
    return url.endsWith('/gateway/server.js') ? { ...loaded, source: `${loaded.source}\nexport { ${PRIVATE.join(', ')} };\n` } : loaded;
  },
});
const root = resolve(upstream);
const load = (path) => import(pathToFileURL(join(root, path)).href);
const policy = await load('apps/cli/dist/routing-policy/policy.js');
const limits = await load('apps/cli/dist/gateway/limits.js');
const money = await load('apps/cli/dist/gateway/money.js');
const server = await load('apps/cli/dist/gateway/server.js');
const pinned = await load('apps/cli/dist/gateway/pinned-model.js');
const shaping = await load('apps/cli/dist/gateway/request-shaping.js');
const reading = await load('apps/cli/dist/gateway/response-usage.js');
const selection = await load('apps/cli/dist/proxy/route-selection.js');
const identity = await load('packages/protocol/dist/model-identity.js');

// --- fixed-seed inputs ---

let counter = 0;
const bytes = (n) => {
  const out = [];
  while (out.length < n) out.push(...createHash('sha256').update(`antseed-blood-gateway:${counter++}`).digest());
  return Uint8Array.from(out.slice(0, n));
};
const int = (below) => Number(Buffer.from(bytes(6)).readUIntBE(0, 6) % below);
const pick = (list) => list[int(list.length)];
const chance = (percent) => int(100) < percent;
const times = (n, make) => Array.from({ length: n }, (_, i) => make(i));
const some = (list, percent) => list.filter(() => chance(percent));

// --- model names ---

const SEPS = ['-', '-', '-', '.', ':', '_', ' ', '--', ''];
const VENDORS = ['', '', 'openai', 'anthropic', 'google', 'aion-labs', 'zai-org', 'z-ai', 'z.ai', 'stealth', 'claude', 'e2ee', 'venice', 'acme'];
const FAMILIES = [
  'gpt', 'claude', 'opus', 'sonnet', 'haiku', 'fable', 'gemma', 'gemini', 'glm', 'ox-alpha', 'ox', 'aion', 'llama', 'qwen', 'deepseek',
  'kimi', 'uncensored', 'minimax', 'mistral', 'hermes', 'grok', 'mimo', 'seedance', 'text-to-video', 'o3', 'gptx', 'Café', '模型', '',
];
const VERSIONS = ['', '', '5', '5.6', '5-6', '56', '3-5', '4_1', '3.5-sonnet', '3-opus', 'sonnet-4', '70b', 'v3.2', '2.5.1', '4o-mini'];
const ENDS = [
  '', '', '', 'latest', '20250514', '2025-05-14', '2025-05', '250514', '2505141', '1234', '202505140', 'coding-only', 'codingonly', 'coding.only',
  'preview', 'instruct', 'latest-latest', '2025-05-14-latest', '-', '.',
];
const PATHS = ['', '', '', '', 'acme/', 'z-ai/', 'accounts/acme/models/', 'accounts//models/', 'accounts/acme/', 'a/b/', '/'];
const modelName = () => {
  const parts = [pick(VENDORS), pick(FAMILIES), pick(VERSIONS), pick(ENDS)].filter((part, i) => part || (i === 1 && chance(5)));
  let name = parts.reduce((text, part) => (text ? text + pick(SEPS) + part : part), '');
  name = pick(PATHS) + name;
  if (chance(25)) name = name.toUpperCase();
  if (chance(8)) name = `${pick([' ', '\t', '\u00a0', '\ufeff'])}${name}${pick([' ', '\n', ''])}`;
  if (chance(8)) name = `${pick(['ab'.repeat(20), `0x${'CD'.repeat(20)}`, 'peer', ''])}@${name}`;
  return name;
};
const names = [...new Set(times(1500, modelName))];
const models = names.map((name) => [name, identity.canonicalModelKey(name), policy.policyModelKey(name)]);

const PEERS = times(12, () => Buffer.from(bytes(20)).toString('hex'));
const pins = [
  ...PEERS.slice(0, 3).flatMap((id) => [`${id}@glm-5`, `0x${id}@glm-5`, `${id.toUpperCase()}@GLM-5`, `${id}@`, `${id}`, `${id.slice(1)}@glm-5`, `0X${id}@glm-5`, `${id}@a@b`]),
  'glm-5', '@glm-5', `${'g'.repeat(40)}@glm-5`, '',
].map((name) => [name, pinned.splitPinnedModel(name)]);

// --- policies ---

const LISTS = { fast: [PEERS[0], PEERS[1], `0x${PEERS[2].toUpperCase()}`], cheap: [PEERS[2], PEERS[3]], none: [] };
const peerText = () => { const id = pick(PEERS); return pick([id, id, `0x${id}`, id.toUpperCase(), ` ${id} `]); };
const peerList = () => times(int(6), peerText);
const listNames = () => times(int(3), () => pick(['fast', 'cheap', 'none', 'gone', ' fast ']));
const price = () => pick([0, 0, 0.1, 0.25, 1, 2.5, 3.75, 10, 100, 0.0125, 1234567.125]);
const routeModels = ['gpt-5.6', 'GPT-5-6', 'glm-5', 'z-ai/glm-5', 'claude-3-5-sonnet', 'sonnet-3.5', 'ox-alpha', ' llama-4 '];
const maybe = (object, name, percent, make) => { if (chance(percent)) object[name] = make(); };
const level = (busy) => {
  const p = {};
  maybe(p, 'allowedPeerIds', busy, peerList);
  maybe(p, 'blockedPeerIds', busy, peerList);
  maybe(p, 'allowedPeerLists', busy / 2, listNames);
  maybe(p, 'blockedPeerLists', busy / 2, listNames);
  maybe(p, 'allowedPeerGroups', busy / 4, () => times(1 + int(2), () => (chance(50) ? { peerLists: listNames() } : { peerIds: peerList(), peerLists: listNames() })));
  maybe(p, 'minTrustScore', busy, () => pick([0, 10, 50.5, 90]));
  maybe(p, 'minReputation', busy, () => pick([0, 10, 50.5, 90]));
  maybe(p, 'requireVerified', busy, () => chance(60));
  maybe(p, 'requireTee', busy / 2, () => chance(60));
  maybe(p, 'maxInputUsdPerMillion', busy, price);
  maybe(p, 'maxOutputUsdPerMillion', busy, price);
  maybe(p, 'maxCachedInputUsdPerMillion', busy, price);
  maybe(p, 'maxImageUsdPerImage', busy, price);
  maybe(p, 'preferFreePeers', busy, () => chance(60));
  maybe(p, 'sort', busy, () => pick(['balanced', 'price', 'latency', 'trust']));
  maybe(p, 'allowedModels', busy, () => times(1 + int(5), () => pick(routeModels)));
  maybe(p, 'modelRoutes', busy, () => Object.fromEntries(times(1 + int(4), () => [pick(routeModels), { peerIds: peerList(), ...(chance(40) ? { strict: true } : {}) }])));
  return p;
};
const PREFERENCES = new Set(['allowedModels', 'sort', 'preferFreePeers']);
const combined = (levels) => {
  let result = {};
  for (const one of levels) result = policy.narrowPolicy(result, one && policy.expandPeerLists(one, (id) => LISTS[id] ?? null));
  const sent = policy.meaningfulPolicy(policy.normalizePolicy(result));
  return {
    levels: levels.map((one) => JSON.stringify(one)),
    sent: JSON.stringify(sent),
    header: policy.encodePolicyHeader(sent),
    matters: Object.keys(sent).length > 0,
    restricts: Object.keys(sent).some((name) => !PREFERENCES.has(name)),
    free: policy.isFreeOnlyPolicy(result),
    models: [...routeModels, null, '', `${PEERS[0]}@glm-5`, 'other'].map((model) => [model, policy.policyAllowsModel(result, model)]),
  };
};
const policies = [
  ...times(150, () => combined(times(1 + int(5), () => (chance(10) ? null : level(pick([10, 25, 50])))))),
  combined([policy.FREE_ONLY_PRICE_CAPS]),
  combined([{ maxInputUsdPerMillion: 0, maxOutputUsdPerMillion: 0, maxImageUsdPerImage: 0 }]),
  combined([{}]),
];

// --- spend limits ---

const DAY = 86_400_000;
const moments = [
  ...times(150, () => int(4_102_444_800_000)),
  ...[2024, 2025, 2026, 2028, 2100].flatMap((year) => times(12, (month) => Date.UTC(year, month, 1)).flatMap((at) => [at, at - 1])),
  Date.UTC(2024, 1, 29), Date.UTC(2100, 1, 28, 23, 59, 59, 999), 5 * DAY, 4 * DAY,
].map((now) => ({
  now,
  iso: new Date(now).toISOString(),
  starts: limits.BUDGET_PERIODS.map((period) => limits.periodStart(period, now)),
  ends: limits.BUDGET_PERIODS.map((period) => limits.periodResetsAt(period, now)),
}));
const AMOUNTS = [0, 1, 49, 50, 51, 99, 100, 149, 150, 9949, 9950, 9999, 10_000, 14_999, 15_000, 15_001, 25_000, 1_005_000, 1_015_000, 1_025_000, 999_995_000, 8_999_999_999_999];
const amount = () => pick([int(200), int(20_000), 5_000 * int(5_000), 50 * int(200), int(10 ** 9), pick(AMOUNTS)]);
const amounts = [...AMOUNTS, ...times(600, amount)].map((n) => [n, money.usdcToDecimalString(n), money.formatUsdc(n)]);

const breaches = times(120, () => {
  const now = pick(moments).now;
  const caps = Object.fromEntries(limits.BUDGET_PERIODS.map((period) => [period, chance(40) ? amount() : null]));
  const spent = Object.fromEntries(limits.BUDGET_PERIODS.map((period) => [period, amount()]));
  const held = { requests: chance(50) ? amount() : 0, videos: chance(30) ? amount() : 0 };
  const owner = pick(['key', 'member', 'workspace']);
  const found = limits.findLimitBreach(caps, spent, held.requests + held.videos, now);
  const breach = found && { ...found, level: owner, heldRequestsUsdc: held.requests, heldVideoUsdc: held.videos };
  return { now, caps, spent, held, level: owner, body: breach && JSON.stringify({ error: server.spendLimitError(breach) }) };
});

// --- routes and headers ---

const PATHS_ASKED = [
  '/v1/models', '/v1/models/glm-5', '/v1/models/z-ai%2FGLM-5', '/v1/messages', '/v1/messages/count_tokens', '/v1/chat/completions', '/v1/responses',
  '/v1/images/generations', '/v1/images/edits', '/v1/systemone', '/v1/audio/speech', '/v1/key', '/v1/key/topup', '/v1/key/rewards', '/v1/key/savings',
  '/api/v1/video/queue', '/api/v1/video/retrieve', '/fal/v1/video/queue', '/fal/v1/video/retrieve', '/v1/embeddings', '/v1/models/', '/', '/v1', '/v1/',
];
const routes = PATHS_ASKED.flatMap((path) => [path, `/v1${path}`, path.replace('/v1', ''), path.toUpperCase(), `${path}?a=B&c`, `${path}/`, `/v1/v1${path}`])
  .flatMap((target) => ['GET', 'POST', 'PUT'].map((method) => {
    const found = target ? server.canonicalizeRoute(method, target) : null;
    const official = found && (found.local || found.prefix.includes('/video/'));
    return [method, target, found && { prefix: found.prefix, path: found.path, kind: official ? 'Official' : found.paid ? 'Paid' : 'Free' }];
  })).filter(([, target]) => target);

const SENT = [
  'authorization', 'x-api-key', 'cookie', 'host', 'content-type', 'content-length', 'accept', 'user-agent', 'originator', 'x-cursor-id', 'x-antseed-pin-peer',
  'x-antseed-gateway-auth', 'x-antseed-gateway-key', 'x-antseed-routing-policy', 'x-antseed-end-user', 'x-antseed-require-tee', 'x-antseed-buyer-identity',
  'x-antseed-attribution-tag', 'x-antseed-max-video-usdc', 'x-antseed-exclude-video-models', 'x-antseed-spending-auth', 'x-antseed-request-id',
  'x-antseed-capture-response-auth-preimages', 'x-forwarded-for', 'x-forwarded-proto', 'x-goog-api-key', 'api-key', 'proxy-authorization', 'connection', 'te',
  'keep-alive', 'upgrade', 'trailer', 'transfer-encoding', 'origin', 'referer', 'sec-fetch-site', 'sec-fetch-mode', 'anthropic-version', 'anthropic-beta', 'x-real-ip',
  'x-stainless-lang', 'openai-organization', 'accept-encoding', 'forwarded', 'cf-connecting-ip',
];
const passed = SENT.map((name) => [name, Object.keys(server.forwardedHeaders({ [name]: 'x' })).length === 1]);

const AGENTS = ['', 'Cursor/1.2', 'cursor-agent 3', 'claude-cli/2.1 (external)', 'OpenAI/Python', '  CURSOR  ', 'my cursor', 'Mozilla/5.0'];
const ORIGINATORS = ['', '', 'codex_cli_rs', 'Cursor App', ' --Odd  Name!! ', 'a.b-c', '***', 'x'.repeat(80), `${'y'.repeat(63)} z`, 'cursor'];
const sources = ORIGINATORS.flatMap((originator) => AGENTS.flatMap((agent) => [false, true].map((cursor) => {
  const headers = { ...(originator ? { originator } : {}), ...(agent ? { 'user-agent': agent } : {}), ...(cursor ? { 'x-cursor-checksum': '1' } : {}) };
  return [Object.entries(headers), server.tunnelRequestSource(headers)];
})));

const PRICES = [undefined, '', '0', '0.0', '0e0', ' 0 ', '0.1', 'free', '-0', '1e400', 'NaN'];
const free = times(200, () => {
  const headers = {};
  for (const name of ['input', 'output', 'cached-input']) {
    const value = chance(50) ? '0' : pick(PRICES);
    if (value !== undefined) headers[`x-antseed-${name}-usd-per-million`] = value;
  }
  return [Object.entries(headers), server.freeSellerPricing(headers)];
});

// --- the model, the end user and presets ---

const JSON_TYPES = ['application/json', 'application/json; charset=utf-8', undefined, 'text/plain', 'application/vnd.x+json', 'Application/JSON'];
const jsonBodies = [
  '{"model":"glm-5"}', '{"model":" glm-5 ","user":" someone "}', '{"service":"gpt-5","model":"glm-5"}', '{"service":null,"model":"glm-5"}', '{"service":"","model":"glm-5"}',
  '{"service":5,"model":"glm-5"}', '{"model":5}', '{"model":"a","model":"b"}', '{"mod\\u0065l":"escaped"}', '{"model":"naïve 日本 🐜 \\ud83d\\udc1c"}', '[1]', '"x"', '', '{', '{"model":"x"} x',
  '{"model":"x"}\n ', ' { "messages" : [ {"role":"user","content":"{\\"model\\":\\"no\\"}"} ] , "model" : "yes" } ', `{"user":"${'é🐜'.repeat(120)}"}`, '{"user":""}', '{"user":7}', '{"nested":{"model":"no"}}', '{}',
];
const asked = jsonBodies.flatMap((body) => JSON_TYPES.map((type) => {
  const header = pick(['', 'header-user', '  ', `  ${'u'.repeat(300)}`]);
  const buffer = Buffer.from(body);
  let parsed = null;
  if (buffer.length > 0 && (!type || type.includes('json'))) {
    try { const value = JSON.parse(body); parsed = value && typeof value === 'object' && !Array.isArray(value) ? value : null; } catch { /* not JSON */ }
  }
  return { body, type: type ?? null, header, json: parsed !== null, model: shaping.effectiveRequestModel(parsed, buffer, type), user: shaping.extractEndUser(parsed, header || undefined) };
}));

const part = (head, value) => `\r\n${head}\r\n\r\n${value}\r\n`;
const disposition = (rest) => `Content-Disposition: form-data${rest}`;
const PARTS = [
  part(disposition('; name="model"'), 'gpt-image-1'), part(disposition('; name=model'), ' plain '), part(disposition('; name="service"'), 'svc'), part(disposition('; name="service"'), ''),
  part(disposition('; name="model"; filename="a.png"'), 'file'), part(disposition('; filename*=x; name="model"'), 'file'), part(disposition('; name="mod\\"el"'), 'quote'),
  part(disposition('; name="model"; name="other"'), 'twice'), part(disposition(' ; name="model" ; '), 'spaces'), part(disposition('; name="model" junk'), 'junk'),
  part(`Content-Type: text/plain\r\n${disposition('; name="model"')}`, 'second line'), part(disposition('; NAME="model"'), 'caps'), part('content-disposition:form-data;name="model"', 'tight'),
  part(disposition('; name="model"'), 'm'.repeat(4097)), part(disposition('; name="prompt"'), 'a\r\n\r\nb'), part('X: y', 'nothing'), part(disposition('; name=""'), 'empty'),
  part(disposition('x; name="model"'), 'wrong word'), part(disposition('; name="model'), 'open'), part(disposition('; name="prompt"'), 'line\r\n--b'),
  part(disposition('; name="modèle"'), 'accent'), part(disposition('; name=modèle'), 'accent'), part(disposition('; name="模型"; name="model"'), '模型'),
];
const FORM_TYPES = [
  'multipart/form-data; boundary=b1', 'multipart/form-data; boundary="b1"', 'Multipart/Form-Data; charset=x; BOUNDARY=b1; x', 'multipart/form-data;boundary=b1', ' multipart/form-data; boundary=b1',
  'multipart/form-data', 'multipart/form-data; boundary=', 'multipart/form-data; boundary=""', 'multipart/form-data boundary=b1', 'multipart/form-datax; boundary=b1', 'multipart/form-data; boundary="b1',
];
const forms = [
  ...PARTS.map((one) => [FORM_TYPES[0], `--b1${one}--b1--\r\n`]),
  ...FORM_TYPES.map((type) => [type, `--b1${PARTS[0]}--b1--\r\n`]),
  ...times(120, () => [pick(FORM_TYPES.slice(0, 4)), `${pick(['', 'preamble\r\n'])}--b1${times(1 + int(4), () => pick(PARTS)).join('--b1')}${pick(['--b1--\r\n', '--b1--\r\n', '--b1', ''])}`]),
].map(([type, body]) => ({ type, body, model: shaping.effectiveRequestModel(null, Buffer.from(body), type) }));

const PROMPTS = [null, '', '  ', 'Be brief.', ' Say "hi"\n'];
const PREFIXES = ['/v1/chat/completions', '/v1/messages', '/v1/responses', '/v1/images/generations'];
const presetBodies = [
  { model: '@preset/a' }, { model: '@preset/a', service: 'x', messages: [{ role: 'user', content: 'hi' }] }, { messages: 'odd', system: 'You are.', model: '@preset/a' },
  { system: [{ type: 'text', text: 'You are.' }], model: '@preset/a', temperature: 1 }, { system: '', instructions: 'Do.', model: '@preset/a' }, { instructions: 5, system: null, model: '@preset/a' },
  { messages: [], instructions: '', system: {}, model: '@preset/a', 'odd "name"': [1, { a: null }] },
];
const presets = PREFIXES.flatMap((prefix) => PROMPTS.flatMap((systemPrompt) => presetBodies.map((body) => {
  const params = pick([{}, { temperature: 0.5, top_p: 1 }, { system: 'From params.', messages: [{ role: 'user', content: 'p' }], instructions: 'Params.' }, { model: 'sneaky', service: 'sneaky', stream: true }]);
  const preset = { model: pick(['glm-5', `${PEERS[0]}@glm-5`]), params, systemPrompt };
  return { prefix, body: JSON.stringify(body), model: preset.model, params: JSON.stringify(params), prompt: systemPrompt, result: JSON.stringify(shaping.applyPreset(body, preset, prefix)) };
})));

// --- answers ---

const problems = [
  '{"error":{"message":" No. ","type":"t","code":"c"}}', '{"error":{"message":"No.","type":"t"}}', '{"error":{"code":5,"type":"","message":""},"message":"outer","detail":"d"}', '{"error":"flat","code":"c"}',
  '{"error":"","code":" "}', '{"error":null,"message":"m","code":"root"}', '{"detail":"d"}', '{"code":"c","type":"t","detail":"d","message":5}', '[]', '5', 'null', '"text"', '', '   ', '<html>\n <b>Bad\u00a0 gateway</b>\n</html>',
  'x'.repeat(700), '🐜'.repeat(300), `{"error":{"message":"${'é'.repeat(600)}","code":"${'k'.repeat(150)}"}}`, '{"error":', `{"error":{"message":"${'z'.repeat(20000)}"}}`, '{"error":[1],"message":"m"}',
].flatMap((body) => [400, 502].map((status) => ({ body, status, ...server.parseErrorBody(Buffer.from(body), status) })));

const FAULT = 'antseed_buyer_fault';
const credits = [
  { error: { message: 'Add funds', type: 'x', code: FAULT, param: 'insufficient_deposits' } }, { type: 'error', error: { type: FAULT, message: 'Add funds (insufficient_deposits)' }, request_id: 'r' },
  { error: { message: 'Add funds', code: FAULT, param: 'other' } }, { error: { type: FAULT, message: 'Add funds' } }, { error: { code: FAULT, param: 'insufficient_deposits' } }, { error: 'no' }, [], { a: 1 },
].flatMap((body) => [null, `0x${'12'.repeat(20)}`].map((walletAddress) => {
  const result = server.workspaceOutOfCreditsBody(Buffer.from(JSON.stringify(body)), { name: 'Team "A"', walletAddress });
  return { body: JSON.stringify(body), wallet: walletAddress, result: result && result.toString('utf8') };
}));

const listing = { object: 'list', data: [
  { id: 'glm-5', aliases: ['z-ai/glm-5'] }, { id: 'gpt-5.6', owned_by: 'x' }, { id: 'text-to-video', type: 'video' }, { id: 'glm-video', aliases: ['glm-5'], type: 'video' }, { id: 5 }, null, { id: 'other', aliases: 'glm-5' }, { aliases: ['GLM-5'] },
], more: { a: 1 } };
const visible = [listing, { id: 'glm-5', object: 'model' }, { id: 'gpt-5.6', object: 'model' }, { id: 'glm-video', type: 'video' }, { data: 'odd', id: 'x' }, [], 'text', { object: 'x' }].flatMap((body) => [
  [null, true], [['glm-5'], false], [['glm-5'], true], [[], false], [['gpt-5-6', 'other'], false],
].map(([allowedModels, hide]) => {
  const text = JSON.stringify(body);
  const answer = server.filterModelAnswer(Buffer.from(text), allowedModels && { allowedModels }, hide);
  return { body: text, models: allowedModels, hide, status: answer.status, result: answer.body.toString('utf8') };
}));

const served = {
  expectedCostUsd: 0.0125, expectedPriceUsd: null, expectedSeconds: 3.5, successRate: 0.875, observations: 12.25, record: 'model', firstTokenMs: 350, tokensPerSecond: null, lastSuccessAt: 1790000000000, lastFailureAt: null,
  lastFailureReason: null, failing: false, coolingDown: false, stale: true, ordering: 'expected-cost', sharesTraffic: true, trafficShare: 0.5, poolSize: 2, channel: 'open', inFlight: 0, maxConcurrency: 8, routeChainPosition: null,
  reported: { requests: 10, successRate: 0.5, firstTokenMsP50: 200, tokensPerSecondP50: null }, rank: 1, of: 4, attempt: 0, pick: 'spread',
};
const ODD = [null, -1, 2, 0.5, 'x', true, [], {}, 'free', 'trust', 'none', 'r'.repeat(250), { requests: 1 }, { requests: 3, successRate: 7, other: 1 }];
const selections = [
  ...times(300, () => {
    const one = structuredClone(served);
    for (const name of some(Object.keys(one), 6)) { if (chance(30)) delete one[name]; else one[name] = pick(ODD); }
    return Buffer.from(JSON.stringify(one)).toString('base64url');
  }),
  '', '!!', Buffer.from('[]').toString('base64url'), Buffer.from('nope').toString('base64url'), Buffer.from(JSON.stringify({ ...served, pad: 'x'.repeat(2000) })).toString('base64url'),
].map((header) => { const found = selection.decodeServedSelection(header); return [header, found && JSON.stringify(found)]; });

// --- token counts ---

const count = () => pick([0, 1, 7, 120, 4096, 1e6, null, '12', -5, 3.9, true, 'x']);
const usage = () => {
  const u = {};
  for (const name of ['prompt_tokens', 'input_tokens', 'completion_tokens', 'output_tokens', 'cache_read_input_tokens', 'prompt_cache_hit_tokens', 'cache_creation_input_tokens']) maybe(u, name, 40, count);
  for (const name of ['prompt_tokens_details', 'input_tokens_details']) maybe(u, name, 25, () => pick([null, {}, 'x', { cached_tokens: count() }, { cached_tokens: count(), audio: 1 }]));
  return u;
};
const event = () => pick([
  () => ({ usage: usage() }), () => ({ response: { usage: usage() } }), () => ({ message: { usage: usage() } }), () => ({ usage: pick([null, [], 5, 'x']), response: { usage: usage() } }), () => ({ response: {}, message: { usage: usage() } }),
  () => ({ choices: [{ delta: { content: 'say "usage" {' } }], usage: null }), () => ({ type: 'ping' }), () => [usage()],
])();
const cuts = (length) => { const at = times(int(5), () => int(length + 1)).sort((a, b) => a - b); return [...at, length]; };
const streams = times(260, (i) => {
  const json = chance(40);
  const type = pick(json ? ['application/json', 'application/json; charset=utf-8', ''] : ['text/event-stream', 'text/event-stream; charset=utf-8', '']);
  const newline = pick(['\n', '\r\n']);
  let text = json ? JSON.stringify(event()) : times(1 + int(5), () => pick([`event: x${newline}`, '', ': note\n']) + `data:${pick([' ', ''])}${JSON.stringify(event())}${newline}${newline}`).join('');
  if (!json && chance(40)) text = text.trimEnd();
  if (!json && chance(20)) text += `data: [DONE]${newline}`;
  // A few answers are too long to keep, so a long run of letters is put in while testing.
  const fill = i % 20 === 0 ? 1_100_000 : 0;
  const lead = json ? '{"data":"' : 'data: {"data":"';
  const middle = json ? `","n":"\\"usage\\":{","usage" : ${JSON.stringify(usage())},"z":{"q":"}"}}` : `","usage":{"input_tokens":5}}\n${text}`;
  const before = fill ? lead : text;
  const after = fill ? middle : '';
  const whole = Buffer.from(before + 'x'.repeat(fill) + after);
  const splits = cuts(whole.length);
  const reader = new reading.ResponseUsageReader(type || undefined);
  let from = 0;
  for (const to of splits) { reader.push(whole.subarray(from, to)); from = to; }
  return { type, before, fill, after, splits, tokens: reader.result() };
});

const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'gateway', 'vectors_tests.blood');
const json = JSON.stringify({
  models, pins, lists: LISTS, policies, moments, amounts, breaches, routes, passed, sources, free, asked, forms, presets, problems, credits, visible, selections, streams,
});
if (json.includes('"##')) throw new Error('the data would end the Blood string early');
writeFileSync(out, `// Generated by tools/gateway-vectors.mjs from the official Antseed code. Do not edit.
namespace gateway.vectors

pub const JSON: str = r##"${json}"##
`);
console.log(`${out}: ${json.length} bytes`);
