// Inserted in the pinned secure-channel module. Leave session establishment,
// signatures, channel binding and failure handling with the account buyer.
export class FrameEncryptor {
  #key;
  #counter = 0n;
  constructor(key) { this.#key = key; }
  encrypt(data) {
    if (data.length > MAX_FRAME_PLAINTEXT_BYTES) throw new Error('Frame plaintext exceeds ' + MAX_FRAME_PLAINTEXT_BYTES + ' bytes');
    if (!this.#key) throw new Error('Encrypted TCP session closed');
    try {
      return record(this.#key, this.#counter++, data, 0, data.length, true);
    } catch (error) {
      this.#key = null;
      throw error;
    }
  }
}

function bodyLength(src, pos) {
  const n = src[pos] * 16777216 + (src[pos + 1] << 16) + (src[pos + 2] << 8) + src[pos + 3];
  if (n < AEAD_TAG_BYTES || n > MAX_FRAME_PLAINTEXT_BYTES + AEAD_TAG_BYTES) throw new Error('Invalid encrypted frame length ' + n);
  return n;
}

export class FrameDecryptor {
  #key;
  #counter = 0n;
  #header = new Uint8Array(4);
  #used = 0;
  #size = 0;
  #parts = [];
  #free = 0;
  constructor(key) { this.#key = key; }

  // Grow with actual input, never with an unauthenticated size. Coalesce
  // tiny fragments without retaining one JS object per byte. Whole socket
  // reads transfer ownership, but a caller's mutable input never does.
  #append(part, owned) {
    let pos = 0;
    if (this.#free) {
      const last = this.#parts.at(-1);
      const n = Math.min(part.length, this.#free);
      last.set(n === part.length ? part : part.subarray(0, n), last.length - this.#free);
      this.#free -= n;
      pos = n;
    }
    if (pos === part.length) return;
    const rest = pos ? part.subarray(pos) : part;
    if (owned && rest.length >= 512 && rest.length * 2 >= part.length) {
      this.#parts.push(rest);
    } else {
      const slab = Buffer.allocUnsafeSlow(Math.min(this.#size - this.#used - pos, Math.max(4096, rest.length)));
      slab.set(rest);
      this.#parts.push(slab);
      this.#free = slab.length - rest.length;
    }
  }

  push(data, owned = false) {
    if (!this.#key) throw new Error('Encrypted TCP session closed');
    const messages = [];
    let pos = 0;
    try {
      while (pos < data.length) {
        if (!this.#size) {
          if (!this.#used && data.length - pos >= 4) {
            this.#size = bodyLength(data, pos);
            pos += 4;
          } else {
            while (this.#used < 4 && pos < data.length) this.#header[this.#used++] = data[pos++];
            if (this.#used < 4) break;
            this.#size = bodyLength(this.#header, 0);
            this.#used = 0;
          }
        }
        const need = this.#size - this.#used;
        if (need > data.length - pos) {
          if (pos < data.length) {
            this.#append(pos ? data.subarray(pos) : data, owned && pos <= 4);
            this.#used += data.length - pos;
          }
          break;
        }
        if (!this.#used) {
          messages.push(record(this.#key, this.#counter++, data, pos, this.#size, false));
        } else {
          const last = pos === 0 && need === data.length ? data : data.subarray(pos, pos + need);
          if (this.#free >= need) this.#append(last, false);
          else {
            if (this.#free) this.#parts[this.#parts.length - 1] = this.#parts.at(-1).subarray(0, -this.#free);
            this.#parts.push(last);
          }
          const body = this.#parts.length === 1 ? this.#parts[0] : Buffer.concat(this.#parts, this.#size);
          messages.push(record(this.#key, this.#counter++, body, 0, this.#size, false));
          this.#parts.length = this.#free = this.#used = 0;
        }
        pos += need;
        this.#size = 0;
      }
      return messages;
    } catch (error) {
      this.#key = this.#parts = null;
      throw error;
    }
  }
}
