import { accumulators } from './buyer/buffer-tests.mjs';
import { reports } from './buyer/report-tests.mjs';
import { intake } from './buyer/intake-tests.mjs';
import { quality } from './buyer/quality-tests.mjs';
import { models } from './buyer/catalog-tests.mjs';
import { wire } from './buyer/wire-tests.mjs';
import { records } from './buyer/record-tests.mjs';
import { answers, conversions, history as checkHistory } from './buyer/conversions.mjs';
// Differential tests against a built Antseed checkout. Use BENCH=1 for times.
import assert from 'node:assert/strict';
import { policies, ranking } from './buyer/ranking-tests.mjs';
import { streams } from './buyer/streams.mjs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const upstream = resolve(process.argv[2] ?? '../antseed-upstream');
const stock = resolve(upstream, 'apps/cli/dist/proxy');
const buyer = resolve('build/buyer-cli/dist/proxy');
const load = (base, file) => import(pathToFileURL(resolve(base, file)));
const native = await load(buyer, 'blood.mjs');
const json = obj => new TextEncoder().encode(JSON.stringify(obj));
const timings = [];
await accumulators(upstream, buyer, compare);
function compare(name, original, migrated, iterations = 1) {
  assert.deepEqual(migrated(), original(), name);
  if (!process.env.BENCH) return;
  const groups = [[], []];
  const functions = [original, migrated];
  for (let i = -25; i < 101; i++) {
    for (const j of i % 2 ? [0, 1] : [1, 0]) {
      const fn = functions[j];
      const start = performance.now();
      for (let k = 0; k < iterations; k++) fn();
      if (i >= 0) groups[j].push((performance.now() - start) * 1000 / iterations);
    }
  }
  const [a, b] = groups.map(group => group.sort((a, b) => a - b));
  timings.push([name, a[50], b[50], a[95], b[95], a[50] / b[50]].map(n => typeof n === 'number' ? n.toFixed(3) : n).join('\t'));
}

await wire(upstream, buyer, native, compare);
await records(upstream, native, compare);
reports(await load(stock, 'telemetry.js'), await load(buyer, 'telemetry.js'), compare);
quality(await load(stock, 'response-quality.js'), await load(buyer, 'response-quality.js'), compare);
const [original, migrated] = await Promise.all([stock, buyer].map(async dir => ({
  ...await load(dir, 'request-utils.js'), ...await load(dir, 'conversation-identity.js'),
})));
intake(original, migrated, native, compare);
const target = 'a'.repeat(40) + '@model-a';
const headers = { 'content-type': 'application/json', originator: 'fixture' };
function request(body) {
  return { method: 'POST', path: '/v1/chat/completions', headers: { ...headers, 'content-length': String(body.length) }, body };
}
function route(api, raw, plan = {}) {
  const req = request(raw);
  const options = api.takeRoutingOptions(req, plan);
  const { body, headers } = options.request ?? req;
  const alias = api.substituteRoutedModelAlias(body, headers, target, plan);
  const pinned = api.rewritePeerPinnedServiceInBody(alias.body, alias.headers, plan);
  return [options, alias, pinned, api.extractRequestedService({ ...req, ...pinned }, plan)];
}
function checkBody(raw) {
  const read = api => [
    api.extractRequestedService(request(raw)), route(api, raw), api.rewriteRoutedServiceInBody(raw, headers, 'new\n"😀'),
    api.overrideRoutedModelInBody(raw, headers, 'pinned'),
    api.extractConversationIdentity(headers, JSON.parse(new TextDecoder().decode(raw)), raw),
  ];
  assert.deepEqual(read(migrated), read(original));
}
assert.equal(native.noRouting(json({ messages: [{ routing: 'nested' }] })), true);
assert.equal(native.noRouting(json({ routing: null })), false);
assert.equal(native.noRouting(Buffer.from('{"rout\\u0069ng":1}')), false);
assert.equal(native.noRouting(Buffer.from('{"x":1} {}')), false);
for (const fields of [
  { service: 'antseed' }, { model: 'antseed' }, { model: target, service: target },
  { service: target, model: 'antseed' }, { service: '🐜', model: target }, { model: 'antseed', service: 'other' }, {},
]) for (const routing of [{ k: '🐜' }, null, 'bad', { unknown: [] }]) {
  const rest = { messages: [{ role: 'user', content: 'a'.repeat(5000) }], stream: true };
  for (const body of [{ routing, ...rest, ...fields }, { ...fields, routing, ...rest }, { ...rest, ...fields, routing }]) {
    const input = json(body);
    const plan = {};
    const actual = route(migrated, input, plan);
    assert.deepEqual(actual, route(original, input));
    assert.equal(plan.body, actual[2].body);
    for (const part of [actual[0].request, actual[1], actual[2]]) {
      if (part?.body && part.body !== input) {
        const view = part.body;
        assert.equal(view.byteOffset, 0);
        assert.equal(new Uint8Array(view.buffer, view.byteLength).every(value => value === 0), true);
      }
    }
    assert.equal(Object.hasOwn(JSON.parse(new TextDecoder().decode(plan.body)), 'routing'), false);
    const other = json({ model: target, ...rest });
    assert.deepEqual(migrated.rewritePeerPinnedServiceInBody(other, headers, plan), original.rewritePeerPinnedServiceInBody(other, headers));
  }
}
const first = { role: 'user', content: 'How does this work?\n"😀\\ok' };
for (const field of ['messages', 'input']) {
  const messages = [{ role: 'system', content: 'text' }, first, { role: 'assistant', content: 'more' }];
  const obj = { service: 'antseed', [field]: messages, routing: { invalid: true }, stream: false };
  const raw = json(obj);
  assert.equal(native.session(raw, field === 'input', 1), createHash('sha256').update(json(messages.slice(0, 2))).digest('hex').slice(0, 32));
  const { routing, ...rest } = obj;
  assert.deepEqual(native.rewrite(raw, rest, true), json(rest));
  checkBody(raw);
}
for (const model of [{ model: 'antseed' }, { service: target }, { model: target, service: target }, { model: target, service: 'keep' }]) {
  for (const extra of [null, [1, true, -7], 'Ω', { count: 42 }, { '__a': '\u0000' }, 0.5, 'x'.repeat(5000)]) {
    checkBody(json({ ...model, messages: [first], extra }));
  }
}
// Offsets are relative to the exact bytes that JSON.stringify emits, even
// when the original input has tabs, spaces and escaped quotes in strings.
for (const t of [0.000001, -0.25, 0.35, 12.123, 12345678901234.5, 0.123456789012345]) {
  for (const space of ['\t', 0, 2]) {
    const doc = { temperature: t, model: 'antseed', messages: [first],
      metadata: { user_id: 'a\\u b \\" c\\/' }, prompt_cache_key: 'a b', routing: { mode: 'smart' } };
    const bytes = new TextEncoder().encode(' \n' + JSON.stringify(doc, null, space) + '\r\n');
    const plan = {};
    assert.ok(native.openRoute(plan, bytes));
    assert.deepEqual(plan.packed, json(doc));
    assert.deepEqual(native.identityFields(plan, bytes, () => assert.fail()), { metadata: doc.metadata, prompt_cache_key: doc.prompt_cache_key });
    assert.equal(native.firstTurn(plan, bytes), native.session(json(doc), false, 0));
    assert.deepEqual(route(migrated, bytes, plan), route(original, bytes));
  }
}
for (const space of [0, 2]) {
  const bytes = new TextEncoder().encode(JSON.stringify({ model: 'antseed', routing: { k: 'a' }, temperature: 0.35,
    messages: [{role: 'user', content: 'abcde '.repeat(16666)}] }, null, space));
  compare('route decimal 100 KB indent ' + space, () => route(original, bytes), () => route(migrated, bytes));
}
// Try every byte lane and the transition to the scalar tail. A literal
// backslash before a slash or a 'u' must not hide a following real escape.
for (let at = 0; at < 24; at++) for (const c of ['u0061', '/']) for (const run of [1, 2, 3, 4]) {
  const value = '\\\\user/' + 'x'.repeat(at) + '\\'.repeat(run) + c;
  const body = Buffer.from('{"model":"antseed","messages":[{"role":"user","content":"' + value + '"}]}');
  const plan = {};
  assert.ok(native.openRoute(plan, body));
  assert.equal(Buffer.from(plan.packed).toString(), JSON.stringify(JSON.parse(body)));
  if (run % 2 === 0) assert.equal(plan.packed, body);
  checkBody(body);
}
// Non-ASCII strings and escaped keys must be canonical before computing
// offsets. Reject duplicates after decoding, including inside a message.
for (const spaces of ['', '  ']) {
  for (const value of ['\\ud83c\\udf0f', '\\u4f60\\u597D', '\\u005c\\u0022', '\\u002F', 'literal\\\\u4567\\u0022',
    ...Array.from({ length: 32 }, (_, i) => '\\u' + i.toString(16).padStart(4, '0'))]) {
    const text = JSON.stringify({ model: 'antseed', routing: { k: true }, metadata: { user_id: 'abc' },
      messages: [{ role: 'user', content: 'user-text' }] }, null, spaces)
      .replace('routing', 'rout\\u0069ng').replace('user-text', 'start ' + value + ' end');
    const raw = Buffer.from(text);
    const plan = {};
    assert.ok(native.openRoute(plan, raw), value);
    const canonical = json(JSON.parse(text));
    assert.deepEqual(plan.packed, canonical);
    assert.equal(native.firstTurn(plan, raw), native.session(canonical, false, 0));
    assert.equal(new Uint8Array(plan.packed.buffer, plan.packed.byteLength).every(c => c === 0), true);
    checkBody(raw);
  }
}
for (const source of ['{"model":"a","mod\\u0065l":"b"}','{"messages":[{"role":"a","r\\u006fle":"b"}]}',
  '{"model":"\\uD800"}', '{"a":"\\udc00"}', '{"b":"\\u12Z4"}', '{"\\u0061":0 1}', '{"\\u0061":true,}',
  '{"\\u0061":"invalid\nstring"}', '{"\\u0061":1}\\u0020', '{"a":"\\u0022" "missing": 1}']) {
  assert.equal(native.openRoute({}, Buffer.from(source)), null, source);
}
for (const [label, content] of [['CJK', '\\u4f60\\u597d'.repeat(8192)], ['emoji', '\\ud83c\\udf0f'.repeat(8192)],
  ['sparse', ('x'.repeat(984) + '\\u2713').repeat(100)]]) {
  const raw = Buffer.from('{"model":"antseed","routing":{"k":"value"},"messages":[{"role":"user","content":"' + content + '"}]}');
  assert.ok(native.openRoute({}, raw));
  compare('route escaped ' + label, () => route(original, raw), () => route(migrated, raw));
}
for (const extra of ['0.0000001', '-0.0', '1.25e2', '1.12345678901234567', '1.00', '-0', '1e2', '9007199254740993', '{"x":1,"x":2}', '{"z":0,"2":true}', '"\\u0061"', '"\\ud800"', '"\\/"', '[1, 2]']) {
  const raw = Buffer.from(`{"model":"antseed","messages":[{"role":"user","content":"hello","extra":${extra}}]}`);
  assert.equal(native.rewrite(raw, { model: target }, false), null, extra);
  assert.equal(native.session(raw, false, 0), null, extra);
  checkBody(raw);
}
for (const input of ['{"model":"a","model":"antseed"}', '{"rout\\u0069ng":true,"model":"antseed"}', '{"__proto__":5,"model":"antseed"}']) checkBody(Buffer.from(input));
for (const raw of [Buffer.from('{'), Buffer.from('null'), Buffer.from('[]')]) assert.deepEqual(route(migrated, raw), route(original, raw));
for (const raw of ['{"model":"fallback","service":null}', '{"model":"a","service":""}', '{"service":"first","service":"second"}',
  '{"model":"ignored","service":1}', '{"model":"x","serv\\u0069ce":"ok"}', '{"model":"x","service":"\\u00e9"}']) checkBody(Buffer.from(raw));
assert.equal(native.serviceName(json({ model: 'x', service: 'y' })), 'y');
const broken = Buffer.from('{"model":"antseed","messages":[{"role":"user","content":"x"}]}');
broken[broken.indexOf('x')] = 255;
checkBody(broken);
const marker = 'You are a helper that generates concise session titles for a session picker';
for (const content of ['  ', '### AGENTS.md instructions', 'claude.md2', '## Gemini.md!', '# claude.md', 'Write a short title for this',
  '  Generate a brief title', '<user_query>question</user_query>', '<system-reminder>x', ' OS   version: mac shell: sh',
  'Here is a list of plugins that are available but not installed', '你好', '\uFEFF\t\u3000', '\u0085', '##\u2002claude.md', '\u2028generate a title 😀', 'genuine', '\u00a0claude.md', marker]) {
  for (const field of ['messages', 'input']) {
    const body = { [field]: [{ role: 'user', content }, { role: 'user', content: 'next' }] };
    assert.deepEqual(migrated.extractConversationIdentity(headers, body, json(body)), original.extractConversationIdentity(headers, body));
    const spaced = new TextEncoder().encode(JSON.stringify(body, null, 2));
    const plan = {};
    assert.ok(native.openRoute(plan, spaced));
    assert.deepEqual(migrated.extractConversationIdentity(headers, () => body, spaced, plan), original.extractConversationIdentity(headers, body));
    for (const instructions of [content, marker.replaceAll(' ', '\n\t '), 'text ' + marker.toUpperCase(), 'prefix ' + content]) {
      const obj = { ...body, instructions };
      assert.equal(migrated.isTitleGenerationRequest(obj), original.isTitleGenerationRequest(obj));
    }
  }
}
for (const key of ['input', 'messages']) for (const firstText of ['Hello', 'hi\\nthere', 'a\nb', '🔍', '<user_query>hello</user_query>']) {
  for (const routing of [undefined, { bias: 'model' }]) {
    const obj = { routing, model: 'antseed', [key]: [
      { role: 'system', content: 'rules' }, { role: 'user', content: '### AGENTS.md instructions' },
      { content: [{ type: 'image_url', image_url: { url: 'https://example.invalid' } },
        { text: firstText, type: 'input_text' }], role: 'user' },
      { role: 'assistant', content: 'ok' }, { role: 'user', content: 'next' },
    ] };
    const plan = {};
    const raw = json(obj);
    const bytes = migrated.takeRoutingOptions(request(raw), plan).request?.body ?? raw;
    if (firstText === 'Hello') assert.ok(native.firstTurn(plan, bytes));
    for (const h of [headers, { ...headers, 'x-session-id': 'explicit' }]) {
      const body = JSON.parse(new TextDecoder().decode(bytes));
      assert.deepEqual(migrated.extractConversationIdentity(h, body, bytes, plan), original.extractConversationIdentity(h, body));
    }
    assert.equal(native.firstTurn(plan, raw.slice()), null);
  }
}
for (const fields of [{}, { prompt_cache_key: '  thread ' }, { metadata: { user_id: '{"session_id":"inner"}' } },
  { metadata: { user_id: 'account' }, prompt_cache_key: 'first' }]) {
  const obj = { messages: [{ role: 'user', content: 'escaped\\path\nrequest' }], ...fields };
  const raw = json({ routing: { enabled: true }, ...obj });
  const plan = {};
  const req = migrated.takeRoutingOptions(request(raw), plan).request;
  const unused = () => assert.fail('materialized the prompt for a supported identity');
  assert.deepEqual(migrated.extractConversationIdentity(headers, unused, req.body, plan), original.extractConversationIdentity(headers, obj));
  assert.deepEqual(migrated.extractConversationIdentity(headers, () => obj, req.body.slice(), plan), original.extractConversationIdentity(headers, obj));
}
const title = { instructions: 'project context '.repeat(6000) + marker, messages: [first] };
compare('history title', () => original.isTitleGenerationRequest(title), () => migrated.isTitleGenerationRequest(title));
const history = { model: 'antseed', messages: Array.from({ length: 1000 }, (_, i) => ({
  role: i % 2 ? 'assistant' : 'user', content: 'abc '.repeat(20),
})) };
const long = json(history);
compare('route stages history', () => route(migrated, long, null), () => route(migrated, long));
compare('route history', () => route(original, long), () => route(migrated, long));
compare('identify history', () => original.extractConversationIdentity(headers, history), () => migrated.extractConversationIdentity(headers, history, long), 50);
for (const n of [32, 100000, 1000000]) {
  const obj = { model: 'antseed', messages: [{ role: 'user', content: 'a'.repeat(n) }], stream: true };
  const raw = json(obj);
  const runs = n < 100 ? 100 : 1;
  const lookup = request(raw.slice());
  compare('service ' + n, () => original.extractRequestedService(lookup), () => migrated.extractRequestedService(lookup), runs);
  compare('route stages ' + n, () => route(migrated, raw, null), () => route(migrated, raw), runs);
  compare('route ' + n, () => route(original, raw), () => route(migrated, raw), runs);
  const plan = {};
  migrated.takeRoutingOptions(request(raw), plan);
  assert.ok(native.firstTurn(plan, raw));
  compare('raw identity ' + n, () => migrated.extractConversationIdentity(headers, obj, raw), () => migrated.extractConversationIdentity(headers, obj, raw, plan), runs);
  compare('identify routed ' + n, () => original.extractConversationIdentity(headers, obj), () => migrated.extractConversationIdentity(headers, obj, raw, plan), runs);
  compare('identify ' + n, () => original.extractConversationIdentity(headers, obj), () => migrated.extractConversationIdentity(headers, obj, raw), runs);
}
console.log('ok   request transformations and conversation identities');
const adapters = await Promise.all([stock, buyer].map(dir => load(dir, 'service-api-adapter.js')));
const { now } = Date;
const { random } = Math;
try {
  Date.now = () => 1700000000000;
  Math.random = () => 0.125;
  conversions(...adapters, native, compare);
  answers(...adapters, compare);
  checkHistory(...adapters, native, compare);
  streams(adapters[0].createStreamingAdapter, adapters[1].createStreamingAdapter, native, compare);
} finally {
  Date.now = now;
  Math.random = random;
}
ranking(await load(upstream, 'packages/node/dist/routing/model-route-ranking.js'),
  await load(buyer, 'blood-ranking.mjs'), compare);
policies(await load(stock, 'route-policy.js'), await load(buyer, 'blood-ranking.mjs'), compare);
models(await load(stock, 'network-models.js'), await load(buyer, 'network-models.js'), compare);
if (timings.length) console.log(['µs/op\tJS p50\tBlood p50\tJS p95\tBlood p95\tspeedup', ...timings].join('\n'));
