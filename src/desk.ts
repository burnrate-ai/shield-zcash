// Shield Pay Desk, hands-off: the parts of the service loop that decide WHICH incoming payments
// become tasks, make sure each one is served at most once, and keep the desk's own profit and loss.
//
// Intake is by memo alone. Anyone can send the desk one shielded payment with the memo
//   shield-pay order=<8 hex> invoice=<https url>
// and the desk works out the rest: fee = the desk's flat fee, budget = deposit - fee.
//
// Three rules protect the desk and its customers here (Shield protects the payout itself):
//   1. one note, one task: a payment is claimed in an append-only journal BEFORE any work starts, keyed
//      by txid + output index, so a restart or a second scan can never serve it twice;
//   2. one order id, one task: a second payment with an order id the desk has already seen is not
//      served (a wallet that retried must not get the invoice paid twice); it is held for refund;
//   3. the memo is customer-controlled text that ends up in the agent's prompt, so it must match a
//      strict pattern (no spaces, https only, a host from the desk's merchant directory).
//
// A task that was claimed but never finished (crash, power cut) is NOT retried automatically: the
// payout may or may not have been broadcast, and paying twice is worse than asking the owner.

import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { formatZec } from "./zip321.js";
import type { ReceivedOutput } from "./wallet.js";
import type { PolicyConfig } from "./policy.js";
import { checkPageUrl } from "./webpage.js";

/** Stricter than the quote-based ORDER_MEMO_RE: the URL charset is fixed so a memo cannot smuggle prose into the prompt. */
export const INTAKE_MEMO_RE = /^shield-pay order=([0-9a-f]{8}) invoice=(https:\/\/[A-Za-z0-9.-]{1,100}(?:\/[A-Za-z0-9._~/-]{0,150})?)$/;
export const INTAKE_PREFIX = "shield-pay order=";

export interface DeskConfig {
  feeZat: bigint;
  /** Largest budget the desk accepts for one order; anything above it is held, not spent. */
  maxBudgetZat: bigint;
  /** Hosts the desk reads invoices from (its merchant directory). */
  allowedHosts: string[];
  /** Blocks a deposit must be buried under before it is served (1 = mined). Raise it on mainnet. */
  minConfirmations?: number;
  /** The height the desk opened at: deposits mined before it belong to earlier books and are ignored. */
  fromHeight?: number;
}

export interface Intake {
  /** txid:outputIndex — the note this task was paid with. */
  key: string;
  txid: string;
  orderId: string;
  invoiceUrl: string;
  depositZat: bigint;
  feeZat: bigint;
  budgetZat: bigint;
  /** Part of the deposit above fee + maxBudget: never spent, held for refund. */
  excessZat: bigint;
  minedHeight: number;
}
export interface Rejection {
  key: string;
  txid: string;
  orderId?: string;
  depositZat: bigint;
  reason: "bad_memo" | "unknown_invoice_host" | "underpaid" | "duplicate_order_id";
  detail: string;
}

export const noteKey = (r: ReceivedOutput) => `${r.txid}:${r.index ?? 0}`;

/**
 * Sort the wallet's received outputs into new tasks, refusals and not-yet-confirmed payments.
 * `seenKeys` / `seenOrderIds` come from the journal; nothing already in them is returned again.
 */
export function intake(received: ReceivedOutput[], cfg: DeskConfig, seen: { keys: Set<string>; orderIds: Set<string> }, tip?: number): { orders: Intake[]; rejected: Rejection[]; pending: number } {
  const orders: Intake[] = [];
  const rejected: Rejection[] = [];
  let pending = 0;
  const idsThisPass = new Set<string>();
  const minConf = cfg.minConfirmations ?? 1;
  // Oldest first, so of two payments with the same order id the earlier one is the task.
  const sorted = [...received].sort((a, b) => (a.minedHeight ?? Infinity) - (b.minedHeight ?? Infinity));
  for (const r of sorted) {
    if (!r.memo || !r.memo.startsWith(INTAKE_PREFIX)) continue; // not an order: ordinary transfer, report fee, etc.
    const key = noteKey(r);
    if (seen.keys.has(key)) continue;
    if (cfg.fromHeight !== undefined && r.minedHeight !== null && r.minedHeight < cfg.fromHeight) continue;
    if (r.minedHeight === null || (tip !== undefined && tip - r.minedHeight + 1 < minConf)) {
      pending++;
      continue;
    }
    const base = { key, txid: r.txid, depositZat: r.valueZat };
    const m = INTAKE_MEMO_RE.exec(r.memo);
    if (!m) {
      rejected.push({ ...base, reason: "bad_memo", detail: "memo is not `shield-pay order=<8 hex> invoice=<https url>`" });
      continue;
    }
    const [, orderId, invoiceUrl] = m;
    const url = checkPageUrl(invoiceUrl, cfg.allowedHosts);
    if (!url.ok) {
      rejected.push({ ...base, orderId, reason: "unknown_invoice_host", detail: url.reason });
      continue;
    }
    if (seen.orderIds.has(orderId) || idsThisPass.has(orderId)) {
      rejected.push({ ...base, orderId, reason: "duplicate_order_id", detail: `order ${orderId} was already paid for by another note; this one is held for refund, not served again` });
      continue;
    }
    if (r.valueZat <= cfg.feeZat) {
      rejected.push({ ...base, orderId, reason: "underpaid", detail: `deposit ${formatZec(r.valueZat)} does not exceed the ${formatZec(cfg.feeZat)} fee, so there is no budget to pay an invoice with` });
      continue;
    }
    idsThisPass.add(orderId);
    const afterFee = r.valueZat - cfg.feeZat;
    const budgetZat = afterFee > cfg.maxBudgetZat ? cfg.maxBudgetZat : afterFee;
    orders.push({ key, txid: r.txid, orderId, invoiceUrl, depositZat: r.valueZat, feeZat: cfg.feeZat, budgetZat, excessZat: afterFee - budgetZat, minedHeight: r.minedHeight });
  }
  return { orders, rejected, pending };
}

/** The policy Shield enforces for one task: the owner's verified merchants, capped at this customer's budget. */
export function taskPolicy(base: PolicyConfig, budgetZat: bigint): PolicyConfig {
  const b = formatZec(budgetZat);
  return { ...base, limits: { ...base.limits, perPayment: b, perRequest: b, perSession: b } };
}

export type DeskStatus = "claimed" | "paid" | "failed" | "rejected";

/** One journal line. Amounts are zatoshi strings; no addresses and no memo text are stored. */
export interface DeskRecord {
  t: string;
  key: string;
  txid: string;
  status: DeskStatus;
  orderId?: string;
  depositZat: string;
  feeZat?: string;
  budgetZat?: string;
  invoiceHost?: string;
  payoutTxid?: string;
  payoutZat?: string;
  networkFeeZat?: string;
  /** USD cents Overpay charged for this task's inference. */
  inferenceCents?: number;
  overpayOrders?: string[];
  model?: string;
  /** Reason codes of payments Shield denied while the agent worked on this task. */
  denied?: string[];
  /** false when Shield allowed a payment during a failed attempt: such a task is never re-opened. */
  retryable?: boolean;
  note?: string;
}

/** Append-only journal of the desk's tasks. The latest line for a key is that task's state. */
export class DeskJournal {
  constructor(readonly path: string) {
    mkdirSync(dirname(path), { recursive: true });
  }

  lines(): DeskRecord[] {
    if (!existsSync(this.path)) return [];
    return readFileSync(this.path, "utf8")
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as DeskRecord);
  }

  /** Current state of every task, in the order they were first seen. */
  tasks(): DeskRecord[] {
    const byKey = new Map<string, DeskRecord>();
    for (const r of this.lines()) {
      // A later line replaces the task's state; only what identifies the order is inherited.
      const prev = byKey.get(r.key);
      const base = prev ? { orderId: prev.orderId, feeZat: prev.feeZat, budgetZat: prev.budgetZat, invoiceHost: prev.invoiceHost } : {};
      byKey.set(r.key, { ...base, ...r });
    }
    return [...byKey.values()];
  }

  seen(): { keys: Set<string>; orderIds: Set<string> } {
    const t = this.tasks();
    // A refused note does not burn its order id: only a note that became a task does.
    return { keys: new Set(t.map((r) => r.key)), orderIds: new Set(t.filter((r) => r.status !== "rejected" && r.orderId).map((r) => r.orderId!)) };
  }

  append(r: Omit<DeskRecord, "t">, now = new Date()): DeskRecord {
    const rec = { t: now.toISOString(), ...r };
    appendFileSync(this.path, JSON.stringify(rec) + "\n");
    return rec;
  }

  /** Claim a note for a task. Throws if it is already in the journal (the caller must not start work). */
  claim(o: Intake): DeskRecord {
    if (this.seen().keys.has(o.key)) throw new Error(`note ${o.key} is already claimed`);
    return this.append({ key: o.key, txid: o.txid, status: "claimed", orderId: o.orderId, depositZat: o.depositZat.toString(), feeZat: o.feeZat.toString(), budgetZat: o.budgetZat.toString(), invoiceHost: new URL(o.invoiceUrl).hostname });
  }

  /**
   * Owner action: put a failed task back in the queue. Refused unless the failed attempt provably sent
   * nothing, because a second payout is worse than a refund. `shieldAllowedNothing` is the caller's
   * evidence from Shield itself (no session state exists for the task: Shield never allowed a payment).
   */
  reopen(orderId: string, shieldAllowedNothing: boolean): DeskRecord {
    const t = this.tasks().find((r) => r.orderId === orderId && r.status !== "rejected");
    if (!t) throw new Error(`no task with order id ${orderId}`);
    if (t.status !== "failed") throw new Error(`order ${orderId} is ${t.status}: it cannot be re-opened`);
    if (t.retryable === false || !shieldAllowedNothing) throw new Error(`order ${orderId}: a payment was allowed in the failed attempt, so it cannot be re-opened (check the wallet, refund by hand)`);
    return this.append({ key: t.key, txid: t.txid, status: "claimed", depositZat: t.depositZat, retryable: false, note: "re-opened by the owner after a failed attempt that sent nothing" });
  }

  reject(r: Rejection): DeskRecord {
    return this.append({ key: r.key, txid: r.txid, status: "rejected", orderId: r.orderId, depositZat: r.depositZat.toString(), note: `${r.reason}: ${r.detail}` });
  }
}

/** One desk process per journal: two loops on one wallet could both claim before either writes. */
export function acquireLock(path: string): () => void {
  mkdirSync(dirname(path), { recursive: true });
  if (existsSync(path)) {
    const pid = Number(readFileSync(path, "utf8").trim());
    let alive = false;
    try {
      if (pid > 0) {
        process.kill(pid, 0);
        alive = true;
      }
    } catch {
      /* stale lock from a dead process */
    }
    if (alive) throw new Error(`another desk is running (pid ${pid}, lock ${path})`);
    rmSync(path);
  }
  const fd = openSync(path, "wx");
  closeSync(fd);
  writeFileSync(path, String(process.pid));
  return () => {
    if (existsSync(path)) rmSync(path);
  };
}

export interface DeskPnl {
  tasks: number;
  paid: number;
  failed: number;
  rejected: number;
  /** Claimed but never finished: needs the owner, never retried automatically. */
  unresolved: number;
  /** Fees of tasks that were completed (the invoice was paid). */
  feesZat: bigint;
  /** Network fees the desk paid for the payouts. */
  networkFeesZat: bigint;
  netFeesZat: bigint;
  payoutsZat: bigint;
  /** Customer money the desk owes back: deposits of failed/refused/unresolved tasks, and unspent budget. */
  heldForRefundZat: bigint;
  /** Inference for ALL tasks, including the ones that failed (the desk still paid for the thinking). */
  inferenceCents: number;
  overpayOrders: number;
  /** ZEC price above which the net fees earned cover all inference so far. */
  breakEvenZecUsd?: number;
  netFeesUsd?: number;
  /** netFeesUsd / inferenceUsd: how many times over the fees pay for the inference. */
  coverage?: number;
}

const big = (s: string | undefined) => BigInt(s ?? "0");

/** The desk's own books: only what it earned and spent itself; customers' budgets are pass-through. */
export function deskPnl(tasks: DeskRecord[], zecUsd?: number): DeskPnl {
  const p: DeskPnl = { tasks: tasks.length, paid: 0, failed: 0, rejected: 0, unresolved: 0, feesZat: 0n, networkFeesZat: 0n, netFeesZat: 0n, payoutsZat: 0n, heldForRefundZat: 0n, inferenceCents: 0, overpayOrders: 0 };
  for (const t of tasks) {
    p.inferenceCents += t.inferenceCents ?? 0;
    p.overpayOrders += t.overpayOrders?.length ?? 0;
    p.networkFeesZat += big(t.networkFeeZat);
    if (t.status === "paid") {
      p.paid++;
      p.feesZat += big(t.feeZat);
      p.payoutsZat += big(t.payoutZat);
      p.heldForRefundZat += big(t.depositZat) - big(t.feeZat) - big(t.payoutZat);
    } else {
      if (t.status === "failed") p.failed++;
      else if (t.status === "rejected") p.rejected++;
      else p.unresolved++;
      p.heldForRefundZat += big(t.depositZat);
    }
  }
  p.netFeesZat = p.feesZat - p.networkFeesZat;
  const netZec = Number(p.netFeesZat) / 1e8;
  const inferenceUsd = p.inferenceCents / 100;
  if (netZec > 0 && inferenceUsd > 0) p.breakEvenZecUsd = inferenceUsd / netZec;
  if (zecUsd !== undefined) {
    p.netFeesUsd = netZec * zecUsd;
    if (inferenceUsd > 0) p.coverage = p.netFeesUsd / inferenceUsd;
  }
  return p;
}

export interface ReloadPlan {
  needed: boolean;
  /** Why nothing is sent even though a reload is needed. */
  blocked?: string;
  usd?: number;
  amountZec?: string;
  /** ZIP 321 request to Overpay's allowance address for this account. */
  uri?: string;
}

/**
 * When to buy more Overpay credits, and with how much ZEC. The desk only ever reloads out of the fees
 * it has earned (net of network fees): customers' budgets and refunds are never touched.
 * Overpay credits are bought with MAINNET ZEC (the allowance address is a `u1…` address), so on any
 * other network the plan is computed and reported, and nothing is sent.
 */
export function reloadPlan(o: { creditsCents: number; reloadBelowCents: number; targetCents: number; zecUsd?: number; earnedNetZat: bigint; network: string; allowanceAddress?: string }): ReloadPlan {
  if (o.creditsCents >= o.reloadBelowCents) return { needed: false };
  if (!o.zecUsd || o.zecUsd <= 0) return { needed: true, blocked: "no ZEC price available" };
  const usd = Math.max(0, (o.targetCents - o.creditsCents) / 100);
  let zat = BigInt(Math.ceil((usd / o.zecUsd) * 1e8));
  if (o.earnedNetZat <= 0n) return { needed: true, usd, blocked: "no earned fees to reload from (customer money is never used)" };
  if (zat > o.earnedNetZat) zat = o.earnedNetZat;
  const amountZec = formatZec(zat);
  const uri = o.allowanceAddress ? `zcash:${o.allowanceAddress}?amount=${amountZec}` : undefined;
  const plan: ReloadPlan = { needed: true, usd: (Number(zat) / 1e8) * o.zecUsd, amountZec, uri };
  if (o.network !== "main") plan.blocked = `Overpay credits are bought with mainnet ZEC; this desk runs on ${o.network}net, so nothing is sent`;
  else if (!o.allowanceAddress) plan.blocked = "Overpay allowance address not available";
  return plan;
}
