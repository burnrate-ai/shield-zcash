// F4Jumble, as specified in ZIP 316 (Unified Addresses).
// https://zips.z.cash/zip-0316#jumbling
//
// Unified Addresses are F4Jumble'd before Bech32m encoding so that changing any
// character of the string changes every receiver in it. That property is what
// lets Shield say "a different string is a different address" — and also why
// address-poisoning lookalikes must be compared receiver by receiver, not by
// prefix/suffix only.

import { blake2b } from "@noble/hashes/blake2.js";

const ELL_H = 64;
const MIN_LEN = 48;
const MAX_LEN = 4194368;

function personal(tag: string, i: number, j?: number): Uint8Array {
  const p = new Uint8Array(16);
  p.set(new TextEncoder().encode(tag), 0);
  if (j === undefined) {
    // "UA_F4Jumble_H" || i || 0 || 0
    p[13] = i;
  } else {
    // "UA_F4Jumble_G" || i || I2LEOSP16(j)
    p[13] = i;
    p[14] = j & 0xff;
    p[15] = (j >> 8) & 0xff;
  }
  return p;
}

function hashH(i: number, u: Uint8Array, outLen: number): Uint8Array {
  return blake2b(u, { dkLen: outLen, personalization: personal("UA_F4Jumble_H", i) });
}

function hashG(i: number, u: Uint8Array, outLen: number): Uint8Array {
  const out = new Uint8Array(outLen);
  const blocks = Math.ceil(outLen / 64);
  for (let j = 0; j < blocks; j++) {
    const h = blake2b(u, { dkLen: 64, personalization: personal("UA_F4Jumble_G", i, j) });
    out.set(h.subarray(0, Math.min(64, outLen - j * 64)), j * 64);
  }
  return out;
}

function xor(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length);
  for (let k = 0; k < a.length; k++) out[k] = a[k] ^ b[k];
  return out;
}

function lengths(len: number): [number, number] {
  if (len < MIN_LEN || len > MAX_LEN) throw new Error(`F4Jumble: invalid message length ${len}`);
  const l = Math.min(ELL_H, Math.floor(len / 2));
  return [l, len - l];
}

export function f4jumble(m: Uint8Array): Uint8Array {
  const [lL] = lengths(m.length);
  const a = m.subarray(0, lL);
  const b = m.subarray(lL);
  const x = xor(b, hashG(0, a, b.length));
  const y = xor(a, hashH(0, x, lL));
  const d = xor(x, hashG(1, y, x.length));
  const c = xor(y, hashH(1, d, lL));
  const out = new Uint8Array(m.length);
  out.set(c, 0);
  out.set(d, lL);
  return out;
}

export function f4jumbleInv(m: Uint8Array): Uint8Array {
  const [lL] = lengths(m.length);
  const c = m.subarray(0, lL);
  const d = m.subarray(lL);
  const y = xor(c, hashH(1, d, lL));
  const x = xor(d, hashG(1, y, d.length));
  const a = xor(y, hashH(0, x, lL));
  const b = xor(x, hashG(0, a, x.length));
  const out = new Uint8Array(m.length);
  out.set(a, 0);
  out.set(b, lL);
  return out;
}
