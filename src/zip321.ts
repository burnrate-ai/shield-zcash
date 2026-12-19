// ZIP 321 payment request URIs: strict parser and canonical serializer.
// https://zips.z.cash/zip-0321
//
// Strictness is the point: an agent (or a page it read) hands Shield a URI.
// If two parsers can read the same string differently, an attacker hides a
// recipient in the gap. So Shield rejects anything ambiguous and, when it
// allows a payment, hands the wallet its OWN canonical re-serialization rather
// than the agent's original string.

import { base64urlnopad } from "@scure/base";
import { parseAddress, type ZcashAddress, isShielded, AddressError } from "./address.js";

export interface Payment {
  index: number;
  address: ZcashAddress;
  /** zatoshis */
  amount: bigint;
  /** raw memo bytes (≤ 512) */
  memo?: Uint8Array;
  label?: string;
  message?: string;
}

export class Zip321Error extends Error {
  constructor(message: string) {
    super(message);
    this.name = "Zip321Error";
  }
}

const MAX_MONEY = 21_000_000n * 100_000_000n;
const QCHARS = /^(?:[A-Za-z0-9\-._~!$'()*+,;:@]|%[0-9A-Fa-f]{2})*$/;
const PARAM_RE =/^([a-zA-Z][a-zA-Z0-9+-]*)(?:\.([1-9][0-9]{0,3}))?$/;

export function parseAmount(s: string): bigint {
  const m = /^([0-9]+)(?:\.([0-9]{1,8}))?$/.exec(s);
  if (!m) throw new Zip321Error(`invalid amount "${s}"`);
  const whole = BigInt(m[1]);
  const frac = BigInt((m[2] ?? "").padEnd(8, "0"));
  const z = whole * 100_000_000n + frac;
  if (z > MAX_MONEY) throw new Zip321Error("amount exceeds MAX_MONEY");
  return z;
}

export function formatZec(z: bigint): string {
  const whole = z / 100_000_000n;
  const frac = (z % 100_000_000n).toString().padStart(8, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}

function pctDecode(s: string, what: string): string {
  // qchar per RFC 3986; reject malformed escapes instead of guessing.
  try {
    return decodeURIComponent(s);
  } catch {
    throw new Zip321Error(`malformed percent-encoding in ${what}`);
  }
}

export interface ParseOptions {
  /** When set, every address must be on this network. */
  network?: "main" | "test" | "regtest";
  /** Hard cap on payments per URI (default 10). */
  maxPayments?: number;
}

export function parseZip321(uri: string, opts: ParseOptions = {}): Payment[] {
  if (typeof uri !== "string") throw new Zip321Error("payment request must be a string");
  if (uri.length > 8192) throw new Zip321Error("payment request is too long");
  if (/[\s\x00-\x1f\x7f]/.test(uri)) throw new Zip321Error("payment request contains whitespace or control characters");
  const m = /^zcash:([^?]*)(?:\?(.*))?$/i.exec(uri);
  if (!m) throw new Zip321Error('not a "zcash:" URI');
  const pathAddr = m[1];
  const query = m[2];

  type Draft = { address?: string; amount?: string; memo?: string; label?: string; message?: string };
  const drafts = new Map<number, Draft>();
  const draft = (i: number) => {
    let d = drafts.get(i);
    if (!d) drafts.set(i, (d = {}));
    return d;
  };

  if (pathAddr !== "") draft(0).address = pathAddr;

  if (query !== undefined) {
    if (query === "") throw new Zip321Error("empty query string");
    for (const part of query.split("&")) {
      // Stricter than the grammar: empty parameters ("&&") are refused rather than skipped.
      if (part === "") throw new Zip321Error("empty parameter");
      const eq = part.indexOf("=");
      const key = eq < 0 ? part : part.slice(0, eq);
      const value = eq < 0 ? undefined : part.slice(eq + 1);
      const pm = PARAM_RE.exec(key);
      if (!pm) throw new Zip321Error(`malformed parameter name "${key}"`);
      const name = pm[1].toLowerCase();
      const index = pm[2] ? Number(pm[2]) : 0;
      if (name.startsWith("req-")) throw new Zip321Error(`unsupported required parameter "${name}"`);
      if (!["address", "amount", "memo", "label", "message"].includes(name)) continue; // ignorable unknown param
      if (value === undefined) throw new Zip321Error(`parameter "${key}" has no value`);
      if ((name === "label" || name === "message") && !QCHARS.test(value)) {
        throw new Zip321Error(`parameter "${key}" contains characters not allowed by ZIP 321`);
      }
      const d = draft(index);
      const field = name as keyof Draft;
      if (d[field] !== undefined) throw new Zip321Error(`duplicate parameter "${key}"`);
      d[field] = value;
    }
  }

  if (drafts.size === 0) throw new Zip321Error("no payments in request");
  const max = opts.maxPayments ?? 10;
  if (drafts.size > max) throw new Zip321Error(`too many payments in one request (${drafts.size} > ${max})`);

  const payments: Payment[] = [];
  for (const [index, d] of [...drafts.entries()].sort((a, b) => a[0] - b[0])) {
    if (d.address === undefined) throw new Zip321Error(`payment ${index} has no address`);
    let address: ZcashAddress;
    try {
      address = parseAddress(d.address);
    } catch (e) {
      throw new Zip321Error(`payment ${index}: ${(e as AddressError).message}`);
    }
    if (opts.network && address.network !== opts.network) {
      throw new Zip321Error(`payment ${index}: address is for ${address.network}net, expected ${opts.network}net`);
    }
    // An agent must state what it is paying. A wallet would ask a human; we refuse.
    if (d.amount === undefined) throw new Zip321Error(`payment ${index} has no amount`);
    const amount = parseAmount(d.amount);
    let memo: Uint8Array | undefined;
    if (d.memo !== undefined) {
      if (!isShielded(address)) throw new Zip321Error(`payment ${index}: memo is not allowed for a transparent recipient`);
      try {
        if (!/^[A-Za-z0-9_-]*$/.test(d.memo)) throw new Error("alphabet");
        memo = base64urlnopad.decode(d.memo);
      } catch {
        throw new Zip321Error(`payment ${index}: memo is not valid base64url (no padding)`);
      }
      if (memo.length > 512) throw new Zip321Error(`payment ${index}: memo longer than 512 bytes`);
    }
    payments.push({
      index,
      address,
      amount,
      memo,
      label: d.label !== undefined ? pctDecode(d.label, "label") : undefined,
      message: d.message !== undefined ? pctDecode(d.message, "message") : undefined,
    });
  }
  // Two payments to the same address in one request hide the real total per recipient.
  const seen = new Set<string>();
  for (const p of payments) {
    if (seen.has(p.address.encoded)) throw new Zip321Error("the same address appears twice in one request");
    seen.add(p.address.encoded);
  }
  return payments;
}

/** Canonical ZIP 321 serialization of already-validated payments. */
export function serializeZip321(payments: Payment[]): string {
  const memoParam = (p: Payment) => (p.memo ? base64urlnopad.encode(p.memo) : undefined);
  if (payments.length === 1) {
    const p = payments[0];
    const q = [`amount=${formatZec(p.amount)}`];
    const memo = memoParam(p);
    if (memo) q.push(`memo=${memo}`);
    return `zcash:${p.address.encoded}?${q.join("&")}`;
  }
  const q: string[] = [];
  payments.forEach((p, i) => {
    const sfx = i === 0 ? "" : `.${i}`;
    q.push(`address${sfx}=${p.address.encoded}`, `amount${sfx}=${formatZec(p.amount)}`);
    const memo = memoParam(p);
    if (memo) q.push(`memo${sfx}=${memo}`);
  });
  return `zcash:?${q.join("&")}`;
}

export function memoText(memo: Uint8Array | undefined): string {
  if (!memo) return "";
  return new TextDecoder("utf-8", { fatal: false }).decode(memo).replace(/\0+$/, "");
}

export function encodeMemo(text: string): string {
  return base64urlnopad.encode(new TextEncoder().encode(text));
}
