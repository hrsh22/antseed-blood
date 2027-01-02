// apps/cli/src/proxy/network-models.ts. One pass over the original offers,
// with one numeric input for Blood and JS collation for arbitrary strings.
import { catalog } from './blood.mjs';

const flag = value => value === undefined ? NaN : Number(Boolean(value));
function reported(value) { return value === undefined ? NaN : 1; }

export function aggregateOffers(entry, intersect) {
  const peers = entry.peers;
  const n = peers.length;
  const a = new Float64Array(13 + 8 * n);
  const protocols = new Set();
  for (let i = 0, pos = 13; i < n; i++, pos += 8) {
    const peer = peers[i], c = peer.capabilities;
    if (peer.protocol) protocols.add(peer.protocol);
    for (const p of peer.protocols) if (p) protocols.add(p);
    const context = c?.contextWindow, output = c?.maxOutputTokens;
    if ((context !== undefined && !Number.isSafeInteger(context)) ||
        (output !== undefined && !Number.isSafeInteger(output)) ||
        Object.is(context, -0) || Object.is(output, -0)) return false;
    a[pos] = context;
    a[pos + 1] = output;
    a[pos + 2] = reported(c?.inputs);
    a[pos + 3] = reported(c?.outputs);
    a[pos + 4] = flag(c?.reasoning);
    a[pos + 5] = flag(c?.toolUse);
    a[pos + 6] = flag(c?.structuredOutput);
    a[pos + 7] = reported(c?.supportedParameters);
  }
  if (!catalog(a)) return false;
  entry.supported_protocols = [...protocols].sort((a, b) => a.localeCompare(b));
  entry.capability_coverage = {
    total_offers: n, context_length: a[0], max_output_tokens: a[1], input_modalities: a[2],
    output_modalities: a[3], reasoning: a[4], tool_use: a[5], structured_output: a[6], supported_parameters: a[7],
  };
  if (a[0] === n) entry.context_length = a[8];
  if (a[1] === n) entry.max_output_tokens = a[9];
  if (a[2] === n || a[3] === n) {
    const architecture = entry.architecture = {};
    if (a[2] === n) architecture.input_modalities = intersect(peers.map(p => p.capabilities.inputs));
    if (a[3] === n) architecture.output_modalities = intersect(peers.map(p => p.capabilities.outputs));
  }
  if (a[4] === n || a[5] === n || a[6] === n) {
    const capabilities = entry.capabilities = {};
    if (a[4] === n) capabilities.reasoning = !!a[10];
    if (a[5] === n) capabilities.tool_use = !!a[11];
    if (a[6] === n) capabilities.structured_output = !!a[12];
  }
  if (a[7] === n) entry.supported_parameters = intersect(peers.map(p => p.capabilities.supportedParameters));
  if (entry.type === 'speech') {
    const voices = intersect(peers.map(p => p.capabilities?.speech?.voices));
    if (voices !== undefined) entry.voices = voices;
  }
  return true;
}
