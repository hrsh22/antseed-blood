import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export async function accumulators(upstream, buyer, compare) {
  const { BoundedChunkBuffer: Reference } = await import(pathToFileURL(join(upstream, 'packages/buyer-core/dist/stream-buffer.js')));
  const { BoundedChunkBuffer: Migrated } = await import(pathToFileURL(join(buyer, 'blood-buffer.js')));
  for (const max of [undefined, -0, 0.1, 3.8, 4096, 8181, 128_000, 1_000_000]) {
    const a = new Reference(max), b = new Migrated(max);
    for (const prefix of [undefined, Uint8Array.of(5, 4, 3)]) {
      for (const n of [0, 1, 2, 4093, 7, 8191, 23, 99_000, 1, 400_000, 13]) {
        const chunk = Buffer.alloc(n + 2, (n + 23) % 256).subarray(1, n + 1);
        assert.equal(b.tryAppend(chunk), a.tryAppend(chunk));
        chunk.fill(0);
        for (const key of ['byteLength', 'slabCount', 'allocatedBytes']) assert.equal(b[key], a[key]);
      }
      const body = b.takeUint8Array(prefix);
      assert.deepEqual(body, a.takeUint8Array(prefix));
      assert.equal(body.byteLength, body.buffer.byteLength);
      assert.equal(b.byteLength, 0);
      assert.equal(b.allocatedBytes, 0);
    }
  }
  for (const first of [0, 1, 4095]) for (const count of [1, 2, 128]) {
    const a = new Reference(), b = new Migrated();
    const chunk = Buffer.alloc(65540, 42).subarray(2, 65538);
    if (first) { a.tryAppend(chunk.subarray(0, first)); b.tryAppend(chunk.subarray(0, first)); }
    for (let i = 0; i < count; i++) {
      chunk.fill(i);
      assert.equal(b.tryAppend(chunk), a.tryAppend(chunk));
    }
    chunk.fill(255);
    const bytes = b.takeUint8Array();
    assert.deepEqual(bytes, a.takeUint8Array());
    assert.equal(bytes.byteLength, bytes.buffer.byteLength);
  }
  for (const [n, size] of [[100000, 1], [1000, 104], [1000, 4096], [128, 65536]]) {
    const chunk = new Uint8Array(size).fill(17);
    const run = C => () => {
      const buf = new C();
      for (let i = 0; i < n; i++) buf.tryAppend(chunk);
      return buf.takeUint8Array();
    };
    compare('stream buffer ' + n + ' x ' + size, run(Reference), run(Migrated));
  }
}
