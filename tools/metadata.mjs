// The pinned SDK owns the schema and the two historical encodings. Verify
// the original bytes through the public-key-only Blood process, using one
// context for all metadata received in this discovery pass.
import { spawn } from 'node:child_process';

export function verifier(executable) {
  const proc = spawn(executable, ['verify-metadata'], { env: {}, stdio: ['pipe', 'pipe', 'inherit'] });
  let failure, sent = 0, read = 0, closing = false;
  const pending = new Map();
  function fail(err) {
    failure ??= err;
    for (const resolve of pending.values()) resolve(false);
    pending.clear();
    proc.stdin.destroy();
  }
  proc.on('error', fail);
  proc.stdin.on('error', fail);
  proc.stdout.on('error', fail);
  proc.stdout.on('data', bytes => {
    for (const verdict of bytes) {
      const resolve = pending.get(read);
      if (!resolve || verdict > 1) return fail(Error('Invalid metadata verifier response'));
      pending.delete(read++);
      resolve(verdict === 1);
    }
  });
  const stopped = new Promise(resolve => proc.once('close', code => {
    if (!closing || code !== 0 || pending.size) fail(Error('Metadata verifier exited unexpectedly'));
    resolve();
  }));
  return {
    check(peerId, signature, body) {
      if (failure || closing || !/^[0-9a-f]{40}$/i.test(peerId) || !/^[0-9a-f]{130}$/i.test(signature)) return false;
      const frame = Buffer.allocUnsafe(89 + body.length);
      frame.writeUInt32BE(frame.length - 4);
      frame.write(peerId, 4, 20, 'hex');
      frame.write(signature, 24, 65, 'hex');
      frame.set(body, 89);
      return new Promise(resolve => {
        pending.set(sent++, resolve);
        proc.stdin.write(frame);
      });
    },
    async close() {
      closing = true;
      proc.stdin.end();
      await stopped;
      if (failure) throw failure;
    },
  };
}

export async function withVerifier(sdk, executable, run) {
  const worker = verifier(executable);
  class VerifiedLookup extends sdk.PeerLookup {
    async verifyMetadataSignature(metadata) {
      const { peerId, signature } = metadata;
      const body = sdk.encodeMetadataForSigning(metadata);
      if (await worker.check(peerId, signature, body)) return true;
      const alternate = sdk.encodeMetadataForSigning(metadata, { serviceOrder: 'code-unit' });
      return !Buffer.from(body).equals(alternate) && worker.check(peerId, signature, alternate);
    }
  }
  try { return await run({ ...sdk, PeerLookup: VerifiedLookup }); }
  finally { await worker.close(); }
}
