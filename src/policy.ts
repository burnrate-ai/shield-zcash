// The Shield policy engine: given an agent's payment proposal and the owner's
// rules, decide allow / deny BEFORE any transaction is built or signed.
//
// Ideas carried over from Burnrate Shield (MIT, prior work by the same author):
// fail-closed provenance, strict allowlist by default, per-session velocity
// caps, and "record state only after an allow". The Zcash-specific parts —
// address/receiver matching, de-shielding, memo leaks, ZIP 321 — are new.

import { createHash } from "node:crypto";
import {
  parseAddress,
  destinationPool,
  receiverKey,
  fingerprint,
  type ZcashAddress,
  type Network,
  type Pool,
} from "./address.js";
import { parseZip321, serializeZip321, parseAmount, formatZec, type Payment, Zip321Error } from "./zip321.js";
import { scanMemo } from "./memo.js";

// ---------------- configuration ----------------

export interface AllowlistEntry {
  name: string;
  address: string;
  /** Owner explicitly accepts paying this entry's transparent receiver (de-shielding). */
  allowTransparent?: boolean;
  /** Per-payment cap for this recipient, in ZEC (overrides the global cap downward or upward). */
  maxPerPayment?: string;
}

export interface PolicyConfig {
  network: Network;
  allowlist: AllowlistEntry[];
  limits: {
    /** ZEC */
    perPayment: string;
    /** ZEC, sum of all outputs in one request */
    perRequest?: string;
    /** ZEC, cumulative over the session */
    perSession: string;
    maxRecipientsPerRequest: number;
    maxPaymentsPerWindow: number;
    windowSeconds: number;
  };
  memo?: { denyPatterns?: string[]; allowBinary?: boolean };
  /** Checks applied to the built transaction (PCZT) before signing. */
  transaction?: {
    /** Let value move between pools (turnstile crossings make the amount public). Default false. */
    allowPoolCrossing?: boolean;
    /** Absolute fee cap in ZEC. Default 0.001. */
    maxFee?: string;
    /** Refuse fees above this multiple of the ZIP 317 conventional fee. Default 3. */
    maxFeeMultiple?: number;
    /** Expiry height must be within this many blocks of the chain tip. Default 160. */
    maxExpiryDelta?: number;
    /** Pay Sapling receivers although their memo cannot be read back from the PCZT. Default false. */
    allowUnverifiedSaplingMemo?: boolean;
  };
  /** Origins allowed to initiate a payment. Anything else, or a missing origin, is denied. */
  trustedOrigins: string[];
}

export interface CompiledPolicy {
  network: Network;
  allowlist: { entry: AllowlistEntry; address: ZcashAddress; receivers: Set<string>; maxPerPayment?: bigint }[];
  perPayment: bigint;
  perRequest: bigint;
  perSession: bigint;
  maxRecipientsPerRequest: number;
  maxPaymentsPerWindow: number;
  windowMs: number;
  memoDeny: RegExp[];
  allowBinaryMemo: boolean;
  trustedOrigins: Set<string>;
  allowPoolCrossing: boolean;
  maxFeeZat: bigint;
  maxFeeMultiple: number;
  maxExpiryDelta: number;
  allowUnverifiedSaplingMemo: boolean;
}

export function compilePolicy(cfg: PolicyConfig): CompiledPolicy {
  if (!cfg || typeof cfg !== "object") throw new Error("policy: missing config");
  if (!["main", "test", "regtest"].includes(cfg.network)) throw new Error("policy: network must be main|test|regtest");
  const allowlist = (cfg.allowlist ?? []).map((entry) => {
    const address = parseAddress(entry.address); // throws on a bad allowlist entry: owner must fix it
    if (address.network !== cfg.network) throw new Error(`policy: allowlist entry "${entry.name}" is not a ${cfg.network}net address`);
    return {
      entry,
      address,
      receivers: new Set(address.receivers.map(receiverKey)),
      maxPerPayment: entry.maxPerPayment ? parseAmount(entry.maxPerPayment) : undefined,
    };
  });
  const L = cfg.limits;
  const perPayment = parseAmount(L.perPayment);
  return {
    network: cfg.network,
    allowlist,
    perPayment,
    perRequest: L.perRequest ? parseAmount(L.perRequest) : perPayment,
    perSession: parseAmount(L.perSession),
    maxRecipientsPerRequest: L.maxRecipientsPerRequest,
    maxPaymentsPerWindow: L.maxPaymentsPerWindow,
    windowMs: L.windowSeconds * 1000,
    memoDeny: (cfg.memo?.denyPatterns ?? []).map((p) => new RegExp(p, "i")),
    allowBinaryMemo: cfg.memo?.allowBinary ?? false,
    trustedOrigins: new Set(cfg.trustedOrigins ?? []),
    allowPoolCrossing: cfg.transaction?.allowPoolCrossing ?? false,
    maxFeeZat: parseAmount(cfg.transaction?.maxFee ?? "0.001"),
    maxFeeMultiple: cfg.transaction?.maxFeeMultiple ?? 3,
    maxExpiryDelta: cfg.transaction?.maxExpiryDelta ?? 160,
    allowUnverifiedSaplingMemo: cfg.transaction?.allowUnverifiedSaplingMemo ?? false,
  };
}

// ---------------- proposals ----------------

export interface StructuredPayment {
  address: string;
  /** ZEC as a decimal string, e.g. "0.001" */
  amount: string;
  memo?: string;
}

export interface Proposal {
  /** ZIP 321 URI, or */
  request?: string;
  /** a structured list of payments (exactly one of the two). */
  payments?: StructuredPayment[];
  /** Who asked for this payment, as labelled by the agent host: e.g. "owner", "agent", "web", "email", "tool". */
  origin?: string;
  /** Free-text reason from the agent; logged, never trusted. */
  reason?: string;
}

// ---------------- session state ----------------

export interface HistoryItem {
  t: number;
  recipients: string[]; // receiver keys
  amounts: string[]; // zatoshis per recipient
  hash: string; // canonical request hash
}

export interface SessionState {
  sessionId: string;
  startedAt: number;
  spent: string; // zatoshis
  history: HistoryItem[];
}

export const newSession = (sessionId = "default", now = Date.now()): SessionState => ({
  sessionId,
  startedAt: now,
  spent: "0",
  history: [],
});

// ---------------- decision ----------------

export type ReasonCode =
  | "malformed_request"
  | "untrusted_origin"
  | "recipient_not_allowlisted"
  | "lookalike_address"
  | "receiver_smuggling"
  | "deshielding"
  | "zero_amount"
  | "over_per_payment_limit"
  | "over_per_request_limit"
  | "fan_out"
  | "over_session_limit"
  | "velocity"
  | "split_payment"
  | "duplicate_request"
  | "memo_leak";

export interface Reason {
  code: ReasonCode;
  message: string;
  payment?: number;
}

export interface PaymentSummary {
  index: number;
  recipient: string; // fingerprint, not the full address
  recipientName?: string;
  pool: Pool;
  amount: string; // ZEC
  hasMemo: boolean;
}

export interface Decision {
  allow: boolean;
  reasons: Reason[];
  /** Shield's canonical ZIP 321 re-serialization — the ONLY thing passed to the wallet. */
  canonicalRequest?: string;
  payments: PaymentSummary[];
  /** Parsed payments, for the executor (not logged). */
  parsed?: Payment[];
  totalZat: string;
  requestHash?: string;
}

function lookalike(a: string, b: string): boolean {
  if (a === b) return false;
  const strip = (s: string) => s.slice(s.indexOf("1") + 1);
  const x = a.startsWith("t") ? a.slice(2) : strip(a.toLowerCase());
  const y = b.startsWith("t") ? b.slice(2) : strip(b.toLowerCase());
  // Address poisoning copies the characters people actually look at: the start and the end.
  const head = (s: string) => s.slice(0, 4);
  const tail = (s: string) => s.slice(-4);
  return head(x) === head(y) || tail(x) === tail(y);
}

function toPayments(p: Proposal, network: Network): Payment[] {
  const hasReq = typeof p.request === "string";
  const hasList = Array.isArray(p.payments);
  if (hasReq === hasList) throw new Zip321Error("proposal must contain exactly one of `request` or `payments`");
  if (hasReq) return parseZip321(p.request!, { network });
  // Build a ZIP 321 URI from the structured form and run it through the same strict parser,
  // so both entry points share one validation path.
  const list = p.payments!;
  if (list.length === 0) throw new Zip321Error("no payments in request");
  const parts: string[] = [];
  list.forEach((sp, i) => {
    if (!sp || typeof sp.address !== "string" || typeof sp.amount !== "string") throw new Zip321Error(`payment ${i} is malformed`);
    if (sp.memo !== undefined && typeof sp.memo !== "string") throw new Zip321Error(`payment ${i} memo must be text`);
    const sfx = i === 0 ? "" : `.${i}`;
    parts.push(`address${sfx}=${sp.address}`, `amount${sfx}=${sp.amount}`);
    if (sp.memo) parts.push(`memo${sfx}=${Buffer.from(sp.memo, "utf8").toString("base64url")}`);
  });
  return parseZip321(`zcash:?${parts.join("&")}`, { network });
}

export function evaluate(policy: CompiledPolicy, state: SessionState, proposal: Proposal, now = Date.now()): Decision {
  const reasons: Reason[] = [];
  let payments: Payment[];
  try {
    payments = toPayments(proposal ?? {}, policy.network);
  } catch (e) {
    return {
      allow: false,
      reasons: [{ code: "malformed_request", message: (e as Error).message }],
      payments: [],
      totalZat: "0",
    };
  }

  // Provenance: fail closed. The host labels where the instruction came from; Shield cannot
  // verify the label, but it refuses anything not explicitly trusted (including no label).
  const origin = proposal.origin;
  if (!origin || !policy.trustedOrigins.has(origin)) {
    reasons.push({
      code: "untrusted_origin",
      message: origin ? `payment was requested by "${origin}", which the owner does not trust to move funds` : "payment has no origin label",
    });
  }

  const summaries: PaymentSummary[] = [];
  let total = 0n;
  const keys: string[] = [];
  for (const p of payments) {
    total += p.amount;
    const pool = destinationPool(p.address);
    const rkeys = p.address.receivers.map(receiverKey);
    keys.push(rkeys.sort().join("|"));

    // 1. Allowlist, receiver by receiver.
    const exact = policy.allowlist.find((a) => rkeys.every((k) => a.receivers.has(k)));
    const overlap = policy.allowlist.find((a) => rkeys.some((k) => a.receivers.has(k)));
    summaries.push({
      index: p.index,
      recipient: fingerprint(p.address),
      recipientName: exact?.entry.name,
      pool,
      amount: formatZec(p.amount),
      hasMemo: !!p.memo,
    });
    if (!exact) {
      if (overlap) {
        reasons.push({
          code: "receiver_smuggling",
          payment: p.index,
          message: `address contains a receiver of "${overlap.entry.name}" plus receiver(s) the owner never approved`,
        });
      } else {
        const look = policy.allowlist.find((a) => lookalike(a.address.encoded, p.address.encoded));
        if (look) {
          reasons.push({
            code: "lookalike_address",
            payment: p.index,
            message: `address imitates allowlisted "${look.entry.name}" (same visible start/end, different receivers) — likely address poisoning`,
          });
        } else {
          reasons.push({ code: "recipient_not_allowlisted", payment: p.index, message: "recipient is not on the owner's allowlist" });
        }
      }
    }

    // 2. Privacy: never de-shield unless the owner opted in for this exact recipient.
    if (pool === "transparent" && !(exact && exact.entry.allowTransparent)) {
      reasons.push({
        code: "deshielding",
        payment: p.index,
        message:
          p.address.kind === "tex"
            ? "pays a TEX address (ZIP 320): it may only be funded from transparent inputs, so shielded funds would have to be de-shielded first; amount and recipient become public"
            : `the selected receiver is transparent (${p.address.kind}): amount and recipient become public on-chain`,
      });
    }

    // 3. Amounts.
    if (p.amount === 0n) reasons.push({ code: "zero_amount", payment: p.index, message: "zero-value payment" });
    const cap = exact?.maxPerPayment ?? policy.perPayment;
    if (p.amount > cap) {
      reasons.push({
        code: "over_per_payment_limit",
        payment: p.index,
        message: `${formatZec(p.amount)} ZEC exceeds the per-payment limit of ${formatZec(cap)} ZEC`,
      });
    }

    // 4. Memo leaks.
    if (p.memo) {
      const findings = scanMemo(p.memo, policy.memoDeny).filter((f) => !(policy.allowBinaryMemo && f.code === "binary_memo"));
      for (const f of findings) reasons.push({ code: "memo_leak", payment: p.index, message: `memo: ${f.detail}` });
    }
  }

  // 4b. One recipient, one payment per request. Two different encodings of the same recipient
  // (e.g. a full Unified Address and a UA with only its Orchard receiver) share a receiver;
  // paying both would get the per-payment cap twice.
  payments.forEach((p, i) => {
    const mine = new Set(p.address.receivers.map(receiverKey));
    const dup = payments.slice(0, i).find((q) => q.address.receivers.some((r) => mine.has(receiverKey(r))));
    if (dup) {
      reasons.push({
        code: "split_payment",
        payment: p.index,
        message: `payments ${dup.index} and ${p.index} go to the same recipient under two different addresses: the amount is split to stay under the per-payment limit`,
      });
    }
  });

  // 5. Request-level shape.
  if (payments.length > policy.maxRecipientsPerRequest) {
    reasons.push({
      code: "fan_out",
      message: `${payments.length} recipients in one request (max ${policy.maxRecipientsPerRequest})`,
    });
  }
  if (total > policy.perRequest) {
    reasons.push({
      code: "over_per_request_limit",
      message: `request total ${formatZec(total)} ZEC exceeds ${formatZec(policy.perRequest)} ZEC`,
    });
  }

  // 6. Session state: cumulative, velocity, splitting, replay.
  const canonical = serializeZip321(payments);
  const hash = createHash("sha256").update(canonical).digest("hex");
  const spent = BigInt(state.spent);
  if (spent + total > policy.perSession) {
    reasons.push({
      code: "over_session_limit",
      message: `session would reach ${formatZec(spent + total)} ZEC (limit ${formatZec(policy.perSession)} ZEC)`,
    });
  }
  const recent = state.history.filter((h) => now - h.t < policy.windowMs);
  if (recent.length >= policy.maxPaymentsPerWindow) {
    reasons.push({
      code: "velocity",
      message: `${recent.length} payments already in the last ${policy.windowMs / 1000}s (max ${policy.maxPaymentsPerWindow})`,
    });
  }
  if (recent.some((h) => h.hash === hash)) {
    reasons.push({ code: "duplicate_request", message: "identical request was already approved in this window (replay?)" });
  }
  payments.forEach((p, i) => {
    // "Same recipient" means any shared receiver, so re-encoding the address does not reset the count.
    const mine = new Set(keys[i].split("|"));
    let prior = 0n;
    for (const h of recent) h.recipients.forEach((r, j) => r.split("|").some((k) => mine.has(k)) && (prior += BigInt(h.amounts[j])));
    if (prior > 0n) {
      const exact = policy.allowlist.find((a) => [...mine].every((k) => a.receivers.has(k)));
      const cap = exact?.maxPerPayment ?? policy.perPayment;
      if (prior + p.amount > cap) {
        reasons.push({
          code: "split_payment",
          payment: p.index,
          message: `${formatZec(prior)} ZEC already sent to this recipient in the window; with this one it is ${formatZec(prior + p.amount)} ZEC, over the ${formatZec(cap)} ZEC a single payment may move`,
        });
      }
    }
  });

  return {
    allow: reasons.length === 0,
    reasons,
    canonicalRequest: canonical,
    payments: summaries,
    parsed: payments,
    totalZat: total.toString(),
    requestHash: hash,
  };
}

/** Record an allowed request in the session state. Call only after `evaluate` returned allow. */
export function record(state: SessionState, d: Decision, now = Date.now()): SessionState {
  if (!d.allow || !d.parsed || !d.requestHash) throw new Error("record() called for a denied decision");
  return {
    ...state,
    spent: (BigInt(state.spent) + BigInt(d.totalZat)).toString(),
    history: [
      ...state.history,
      {
        t: now,
        recipients: d.parsed.map((p) => p.address.receivers.map(receiverKey).sort().join("|")),
        amounts: d.parsed.map((p) => p.amount.toString()),
        hash: d.requestHash,
      },
    ],
  };
}
