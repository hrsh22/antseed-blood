// Exercise Antseed's video sender up to the HTTP writer, with a finished
// loopback fixture and no transport latency, network access or wallet.
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const sources = [resolve(process.argv[2] ?? '../antseed-upstream', 'apps/cli'), resolve('build/buyer-cli')];
const versions = await Promise.all(sources.map(base => import(pathToFileURL(resolve(base, 'dist/proxy/video-download.js')))));
const data = new Uint8Array(64 * 1024 * 1024);
for (let i = 0; i < data.length; i += 4096) data[i] = (i / 4096) & 255;
const chunks = [];
for (let i = 0; i < data.length; i += 65536) chunks.push(data.subarray(i, i + 65536));
const request = { requestId: 'download', method: 'POST', path: '/api/v1/video/retrieve', headers: {}, body: new Uint8Array() };
const start = { requestId: 'download', statusCode: 200, headers: { 'content-type': 'video/mp4', 'content-length': String(data.length) }, body: new Uint8Array() };
const send = async (_, callbacks) => {
  callbacks.onResponseStart(start, { streaming: true });
  for (const chunk of chunks) await callbacks.onResponseChunk({ requestId: 'download', data: chunk, done: false });
  return { ...start, headers: { ...start.headers, 'x-antseed-video-delivered': '1' } };
};
const times = [[], []];
for (let round = -5; round < 31; round++) for (const i of round % 2 ? [0, 1] : [1, 0]) {
  let n = 0, copied = 0, complete = false;
  const sink = {
    writeHead(status) { assert.equal(status, 200); this.headersSent = true; },
    write(chunk) {
      if (chunk.buffer !== data.buffer) copied += chunk.length;
      if (round === -5) assert.equal(Buffer.compare(chunks[n], chunk), 0);
      n++;
      return true;
    },
    end() { complete = true; },
  };
  const { downloadVideo, VideoDownloadSlots } = versions[i];
  const before = performance.now();
  await downloadVideo(request, sink, send, new AbortController().signal, new VideoDownloadSlots(1));
  if (round >= 0) times[i].push(performance.now() - before);
  assert.ok(complete);
  assert.equal(n, chunks.length);
  if (round === -5) console.log(i ? 'migrated' : 'stock', copied, 'bytes copied at writer');
}
console.log('64 MiB, 31 runs, median ms, stock then migrated', times.map(t => t.sort((a, b) => a - b)[15]));
