// Zcash address parsing and validation, written for Shield from the specs:
//   - Transparent P2PKH / P2SH: Base58Check with 2-byte prefixes (Zcash protocol spec §5.6.1.1)
//   - Sapling payment address: Bech32, HRP "zs" / "ztestsapling" (spec §5.6.3.1)
//   - TEX address: Bech32m, HRP "tex" / "textest" (ZIP 320)
//   - Unified Address: F4Jumble + Bech32m, HRP "u" / "utest" (ZIP 316)
//
// Everything is fail-closed: anything we cannot fully decode and validate is an
// error, never a "probably fine".

import { base58check as mkBase58check, bech32, bech32m } from "@scure/base";
import { sha256 } from "@noble/hashes/sha2.js";
import { f4jumble, f4jumbleInv } from "./f4jumble.js";

const base58check = mkBase58check(sha256);

export type Network = "main" | "test" | "regtest";
export type ReceiverType = "p2pkh" | "p2sh" | "sapling" | "orchard" | "unknown";

export interface Receiver {
  type: ReceiverType;
  typecode: number;
  /** hex of the raw receiver bytes */
  data: string;
}

export type AddressKind = "p2pkh" | "p2sh" | "tex" | "sapling" | "unified";

export interface ZcashAddress {
  encoded: string;
  kind: AddressKind;
  network: Network;
  receivers: Receiver[];
}

export class AddressError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AddressError";
  }
}

const T_PREFIX: Record<string, { network: Network; kind: "p2pkh" | "p2sh" }> = {
  "1cb8": { network: "main", kind: "p2pkh" }, // t1
  "1cbd": { network: "main", kind: "p2sh" }, // t3
  "1d25": { network: "test", kind: "p2pkh" }, // tm
  "1cba": { network: "test", kind: "p2sh" }, // t2
};

const SAPLING_HRP: Record<string, Network> = { zs: "main", ztestsapling: "test", zregtestsapling: "regtest" };
const TEX_HRP: Record<string, Network> = { tex: "main", textest: "test", texregtest: "regtest" };
const UA_HRP: Record<string, Network> = { u: "main", utest: "test", uregtest: "regtest" };

const RECEIVER_TYPES: Record<number, { type: ReceiverType; len: number }> = {
  0x00: { type: "p2pkh", len: 20 },
  0x01: { type: "p2sh", len: 20 },
  0x02: { type: "sapling", len: 43 },
  0x03: { type: "orchard", len: 43 },
};

const toHex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const fromHex = (h: string) => new Uint8Array(Buffer.from(h, "hex"));

// ---- CompactSize (Bitcoin-style varint, as used by ZIP 316) ----
function readCompactSize(buf: Uint8Array, pos: number): [number, number] {
  if (pos >= buf.length) throw new AddressError("truncated unified address");
  const first = buf[pos];
  if (first < 0xfd) return [first, pos + 1];
  if (first === 0xfd) {
    if (pos + 3 > buf.length) throw new AddressError("truncated unified address");
    const v = buf[pos + 1] | (buf[pos + 2] << 8);
    if (v < 0xfd) throw new AddressError("non-canonical CompactSize");
    return [v, pos + 3];
  }
  if (first === 0xfe) {
    if (pos + 5 > buf.length) throw new AddressError("truncated unified address");
    const v = (buf[pos + 1] | (buf[pos + 2] << 8) | (buf[pos + 3] << 16)) + buf[pos + 4] * 0x1000000;
    if (v <= 0xffff) throw new AddressError("non-canonical CompactSize");
    return [v, pos + 5];
  }
  throw new AddressError("CompactSize too large");
}

function writeCompactSize(n: number): number[] {
  if (n < 0xfd) return [n];
  if (n <= 0xffff) return [0xfd, n & 0xff, (n >> 8) & 0xff];
  return [0xfe, n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff];
}

function uaPadding(hrp: string): Uint8Array {
  const p = new Uint8Array(16);
  p.set(new TextEncoder().encode(hrp), 0);
  return p;
}

// ---- decoding ----

export function parseAddress(input: string): ZcashAddress {
  if (typeof input !== "string") throw new AddressError("address must be a string");
  const s = input;
  if (s.length === 0) throw new AddressError("empty address");
  if (s !== s.trim()) throw new AddressError("address has leading/trailing whitespace");
  if (/[^\x21-\x7e]/.test(s)) throw new AddressError("address contains non-ASCII or invisible characters");

  // Transparent (Base58Check). t-addresses are case-sensitive and start with 't'.
  if (/^t[1-9A-HJ-NP-Za-km-z]+$/.test(s) && s.length < 40) {
    let raw: Uint8Array;
    try {
      raw = base58check.decode(s);
    } catch {
      throw new AddressError("bad Base58Check transparent address (checksum or encoding)");
    }
    if (raw.length !== 22) throw new AddressError("transparent address has wrong length");
    const meta = T_PREFIX[toHex(raw.subarray(0, 2))];
    if (!meta) throw new AddressError("unknown transparent address prefix");
    return {
      encoded: s,
      kind: meta.kind,
      network: meta.network,
      receivers: [{ type: meta.kind, typecode: meta.kind === "p2pkh" ? 0 : 1, data: toHex(raw.subarray(2)) }],
    };
  }

  // Bech32 / Bech32m families are case-insensitive but MUST NOT be mixed case.
  if (s !== s.toLowerCase() && s !== s.toUpperCase()) throw new AddressError("mixed-case Bech32 string");
  const lower = s.toLowerCase();
  const sep = lower.lastIndexOf("1");
  if (sep < 1) throw new AddressError("unrecognised address format");
  const hrp = lower.slice(0, sep);

  if (hrp in SAPLING_HRP) {
    let words: number[];
    try {
      ({ words } = bech32.decode(lower as `${string}1${string}`, 1000));
    } catch {
      throw new AddressError("bad Bech32 Sapling address (checksum or encoding)");
    }
    const data = bech32.fromWords(words);
    if (data.length !== 43) throw new AddressError("Sapling address has wrong length");
    return {
      encoded: s,
      kind: "sapling",
      network: SAPLING_HRP[hrp],
      receivers: [{ type: "sapling", typecode: 2, data: toHex(data) }],
    };
  }

  if (hrp in TEX_HRP) {
    let words: number[];
    try {
      ({ words } = bech32m.decode(lower as `${string}1${string}`, 1000));
    } catch {
      throw new AddressError("bad Bech32m TEX address (checksum or encoding)");
    }
    const data = bech32m.fromWords(words);
    if (data.length !== 20) throw new AddressError("TEX address has wrong length");
    return {
      encoded: s,
      kind: "tex",
      network: TEX_HRP[hrp],
      receivers: [{ type: "p2pkh", typecode: 0, data: toHex(data) }],
    };
  }

  if (hrp in UA_HRP) return parseUnified(s, lower, hrp);

  if (/^(zc|zt)/.test(lower)) throw new AddressError("Sprout addresses are not supported");
  throw new AddressError(`unrecognised address prefix "${hrp}"`);
}

function parseUnified(original: string, lower: string, hrp: string): ZcashAddress {
  let words: number[];
  try {
    ({ words } = bech32m.decode(lower as `${string}1${string}`, 10_000));
  } catch {
    throw new AddressError("bad Bech32m unified address (checksum or encoding)");
  }
  const jumbled = bech32m.fromWords(words);
  if (jumbled.length < 48) throw new AddressError("unified address too short");
  const raw = f4jumbleInv(jumbled);
  const pad = raw.subarray(raw.length - 16);
  const expected = uaPadding(hrp);
  for (let i = 0; i < 16; i++) {
    if (pad[i] !== expected[i]) throw new AddressError("unified address padding does not match its network (HRP)");
  }
  const body = raw.subarray(0, raw.length - 16);
  const receivers: Receiver[] = [];
  let pos = 0;
  let lastTypecode = -1;
  while (pos < body.length) {
    let typecode: number, len: number;
    [typecode, pos] = readCompactSize(body, pos);
    [len, pos] = readCompactSize(body, pos);
    if (pos + len > body.length) throw new AddressError("truncated unified address item");
    const data = body.subarray(pos, pos + len);
    pos += len;
    if (typecode <= lastTypecode) throw new AddressError("unified address items are not in strictly ascending typecode order");
    lastTypecode = typecode;
    if (typecode >= 0xe0 && typecode <= 0xfc) {
      throw new AddressError(`unified address has a MUST-understand metadata item (typecode 0x${typecode.toString(16)})`);
    }
    if (typecode >= 0xc0 && typecode <= 0xfc) continue; // optional metadata: ignored
    const known = RECEIVER_TYPES[typecode];
    if (known) {
      if (data.length !== known.len) throw new AddressError(`${known.type} receiver has wrong length`);
      receivers.push({ type: known.type, typecode, data: toHex(data) });
    } else {
      receivers.push({ type: "unknown", typecode, data: toHex(data) });
    }
  }
  if (receivers.length === 0) throw new AddressError("unified address has no receivers");
  const has = (t: ReceiverType) => receivers.some((r) => r.type === t);
  if (has("p2pkh") && has("p2sh")) throw new AddressError("unified address has both P2PKH and P2SH receivers");
  if (receivers.every((r) => r.type === "p2pkh" || r.type === "p2sh")) {
    throw new AddressError("unified address has only transparent receivers");
  }
  return { encoded: original, kind: "unified", network: UA_HRP[hrp], receivers };
}

// ---- helpers used by the policy ----

export type Pool = "orchard" | "sapling" | "transparent";

/**
 * The pool a standard wallet will pay into: it picks the most preferred
 * receiver it understands (Orchard > Sapling > transparent). Unknown receivers
 * are ignored because current wallets cannot use them.
 */
export function destinationPool(a: ZcashAddress): Pool {
  if (a.receivers.some((r) => r.type === "orchard")) return "orchard";
  if (a.receivers.some((r) => r.type === "sapling")) return "sapling";
  return "transparent";
}

export const isShielded = (a: ZcashAddress) => destinationPool(a) !== "transparent";

export const receiverKey = (r: Receiver) => `${r.type}:${r.typecode}:${r.data}`;

/** Short, non-reversible fingerprint used in logs instead of the full address. */
export function fingerprint(a: ZcashAddress | string): string {
  const s = typeof a === "string" ? a : a.encoded;
  const h = toHex(sha256(new TextEncoder().encode(s))).slice(0, 12);
  return `${s.slice(0, 8)}…${s.slice(-6)}#${h}`;
}

// ---- encoding (used by tests and by the demo to build realistic lookalikes) ----

export function encodeTransparent(kind: "p2pkh" | "p2sh", network: "main" | "test", hash: Uint8Array): string {
  const prefix = Object.entries(T_PREFIX).find(([, v]) => v.network === network && v.kind === kind)![0];
  const raw = new Uint8Array(22);
  raw.set(fromHex(prefix), 0);
  raw.set(hash, 2);
  return base58check.encode(raw);
}

export function encodeSapling(network: Network, data: Uint8Array): string {
  const hrp = Object.entries(SAPLING_HRP).find(([, n]) => n === network)![0];
  return bech32.encode(hrp, bech32.toWords(data), 1000);
}

export function encodeTex(network: Network, hash: Uint8Array): string {
  const hrp = Object.entries(TEX_HRP).find(([, n]) => n === network)![0];
  return bech32m.encode(hrp, bech32m.toWords(hash), 1000);
}

export function encodeUnified(network: Network, receivers: { typecode: number; data: Uint8Array }[]): string {
  const hrp = Object.entries(UA_HRP).find(([, n]) => n === network)![0];
  const sorted = [...receivers].sort((a, b) => a.typecode - b.typecode);
  const bytes: number[] = [];
  for (const r of sorted) {
    bytes.push(...writeCompactSize(r.typecode), ...writeCompactSize(r.data.length), ...r.data);
  }
  bytes.push(...uaPadding(hrp));
  const jumbled = f4jumble(new Uint8Array(bytes));
  return bech32m.encode(hrp, bech32m.toWords(jumbled), 10_000);
}
