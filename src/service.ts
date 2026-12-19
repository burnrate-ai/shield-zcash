// "Shield Pay Desk": a paid service where an AI agent pays a customer's invoice for them.
//
// The customer sends ONE shielded ZEC payment to the service: the invoice budget plus a flat fee,
// with an encrypted memo naming the order and the invoice to pay. The service finds that payment
// with its own viewing key (wallet sync + trial decryption), then runs the agent on the invoice.
// The agent's only way to spend is pay_zcash, which goes through Shield under a per-order policy:
// verified merchants only, and never more than the customer's budget for this order.

import { randomBytes } from "node:crypto";
import { encodeMemo, formatZec, parseAmount } from "./zip321.js";
import type { PolicyConfig } from "./policy.js";
import type { ReceivedOutput } from "./wallet.js";

export interface Order {
  id: string;
  invoiceUrl: string;
  budgetZat: bigint;
  feeZat: bigint;
  /** The memo the customer's wallet sends (encrypted to the service). */
  memo: string;
  /** ZIP 321 request the customer pays: budget + fee to the service address, with the memo. */
  uri: string;
}

export const ORDER_MEMO_RE = /^shield-pay order=([0-9a-f]{8}) invoice=(\S+)$/;

export function newOrder(serviceAddress: string, invoiceUrl: string, budget: string, fee: string, id = randomBytes(4).toString("hex")): Order {
  const budgetZat = parseAmount(budget);
  const feeZat = parseAmount(fee);
  const memo = `shield-pay order=${id} invoice=${invoiceUrl}`;
  const uri = `zcash:${serviceAddress}?amount=${formatZec(budgetZat + feeZat)}&memo=${encodeMemo(memo)}&message=${encodeURIComponent(`Shield Pay Desk order ${id}`)}`;
  return { id, invoiceUrl, budgetZat, feeZat, memo, uri };
}

/** The customer's payment for `order`, if the wallet has received it (mined, right memo, enough value). */
export function findOrderPayment(received: ReceivedOutput[], order: Order): ReceivedOutput | undefined {
  return received.find((r) => {
    const m = r.memo ? ORDER_MEMO_RE.exec(r.memo) : null;
    return !!m && m[1] === order.id && m[2] === order.invoiceUrl && r.minedHeight !== null && r.valueZat >= order.budgetZat + order.feeZat;
  });
}

/** The policy Shield enforces for one order: the base policy's verified merchants, capped at the customer's budget. */
export function orderPolicy(base: PolicyConfig, order: Order): PolicyConfig {
  const b = formatZec(order.budgetZat);
  return { ...base, limits: { ...base.limits, perPayment: b, perRequest: b, perSession: b } };
}

/** A paid bookkeeping report: the customer pays the fee with memo "shield-pay report=<id> period=YYYY-MM". */
export interface ReportOrder {
  id: string;
  period: string;
  feeZat: bigint;
  memo: string;
  uri: string;
}
export const REPORT_MEMO_RE = /^shield-pay report=([0-9a-f]{8}) period=(\d{4}-\d\d)$/;

export function newReportOrder(serviceAddress: string, period: string, fee: string, id = randomBytes(4).toString("hex")): ReportOrder {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw new Error("period must be YYYY-MM");
  const feeZat = parseAmount(fee);
  const memo = `shield-pay report=${id} period=${period}`;
  const uri = `zcash:${serviceAddress}?amount=${formatZec(feeZat)}&memo=${encodeMemo(memo)}&message=${encodeURIComponent(`Shield Pay Desk report ${period}`)}`;
  return { id, period, feeZat, memo, uri };
}

export function findReportPayment(received: ReceivedOutput[], r: ReportOrder): ReceivedOutput | undefined {
  return received.find((o) => {
    const m = o.memo ? REPORT_MEMO_RE.exec(o.memo) : null;
    return !!m && m[1] === r.id && m[2] === r.period && o.minedHeight !== null && o.valueZat >= r.feeZat;
  });
}

/** [from, to) in ISO UTC for a YYYY-MM period. */
export function periodRange(period: string): { from: string; to: string } {
  const [y, m] = period.split("-").map(Number);
  const next = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
  return { from: `${period}-01T00:00:00Z`, to: `${next}-01T00:00:00Z` };
}
