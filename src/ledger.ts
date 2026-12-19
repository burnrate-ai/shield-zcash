// Bookkeeping export from a VIEWING key: the books of a wallet the agent manages, for the owner's
// accountant. The ledger is read from a view-only wallet (zcash-devtool `wallet init-fvk` with the
// account's Unified Full Viewing Key), which can see incoming and outgoing notes, memos and fees but
// cannot spend. This is selective disclosure: the accountant gets the viewing key or the export, never
// the seed.
//
// This is a bookkeeping export, not a tax filing and not tax advice.

import { existsSync } from "node:fs";
import { formatZec } from "./zip321.js";
import { parseAddress, receiverKey } from "./address.js";
import { DevtoolWallet } from "./wallet.js";

export interface LedgerOutput {
  valueZat: bigint;
  change: boolean;
  /** "received" by this wallet, or "sent" from it to someone else. */
  kind: "received" | "sent";
  to?: string;
  memo?: string;
}
export interface LedgerTx {
  txid: string;
  height: number | null;
  /** Block time, UTC ISO 8601 (null when unmined). */
  time: string | null;
  feeZat: bigint | null;
  outputs: LedgerOutput[];
}

const zat = (s: string): bigint => {
  const [i, f = ""] = s.trim().split(".");
  return BigInt(i) * 100_000_000n + BigInt((f + "00000000").slice(0, 8));
};

/** Parse every transaction (both directions) from `zcash-devtool wallet list-tx` text output. */
export function parseLedger(out: string): LedgerTx[] {
  const txs: LedgerTx[] = [];
  let tx: LedgerTx | undefined;
  let o: Partial<LedgerOutput> | undefined;
  const flush = () => {
    if (tx && o && o.valueZat !== undefined && (o.kind || o.change)) tx.outputs.push({ valueZat: o.valueZat, change: !!o.change, kind: o.kind ?? "received", to: o.to, memo: o.memo });
    o = undefined;
  };
  for (const line of out.split(/\r?\n/)) {
    const t = line.trim();
    if (/^[0-9a-f]{64}$/.test(t)) {
      flush();
      tx = { txid: t, height: null, time: null, feeZat: null, outputs: [] };
      txs.push(tx);
      continue;
    }
    if (!tx) continue;
    let m: RegExpExecArray | null;
    if ((m = /^Mined: (\d+) \((\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)/.exec(t))) {
      tx.height = Number(m[1]);
      tx.time = `${m[2]}T${m[3]}Z`;
    } else if ((m = /^Fee paid:\s+([0-9.]+)/.exec(t))) tx.feeZat = zat(m[1]);
    else if (/^Output \d+/.test(t)) {
      flush();
      o = {};
    } else if (o && (m = /^Value:\s+([0-9.]+) \S+( \(Change\))?/.exec(t))) {
      o.valueZat = zat(m[1]);
      if (m[2]) o.change = true;
    } else if (o && /^Received by account:/.test(t)) o.kind = "received";
    else if (o && /^Sent from account:/.test(t)) o.kind = "sent";
    else if (o && (m = /^To: (\S+)/.exec(t))) o.to = m[1];
    else if (o && (m = /^Memo: Memo::Text\("(.*)"\)$/.exec(t))) o.memo = m[1].replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  flush();
  return txs;
}

export interface LedgerRow {
  time: string;
  txid: string;
  direction: "in" | "out";
  amountZec: string;
  feeZec: string;
  counterparty: string;
  memo: string;
  category: string;
  usd?: number;
  eur?: number;
}

/** Category from the memo the service itself defined (order / report fees, invoice payouts). */
export function categorize(direction: "in" | "out", memo: string | undefined): string {
  if (direction === "in" && memo?.startsWith("shield-pay order=")) return "customer deposit (invoice budget + service fee)";
  if (direction === "in" && memo?.startsWith("shield-pay report=")) return "service fee (report)";
  if (direction === "out" && memo && /invoice/i.test(memo)) return "invoice paid on customer's behalf";
  if (direction === "in") return "incoming transfer";
  return "outgoing transfer";
}

/** Label lookup by receiver, not by string: a wallet may show a payee as a different encoding (e.g. Orchard-only UA). */
export function labeler(labels: Record<string, string>): (addr: string | undefined) => string | undefined {
  const byReceiver = new Map<string, string>();
  for (const [a, l] of Object.entries(labels)) {
    try {
      for (const r of parseAddress(a).receivers) if (r.type !== "p2pkh" && r.type !== "p2sh") byReceiver.set(receiverKey(r), l);
    } catch {
      /* ignore unparsable label addresses */
    }
  }
  return (addr) => {
    if (!addr) return undefined;
    if (labels[addr]) return labels[addr];
    try {
      for (const r of parseAddress(addr).receivers) {
        const l = byReceiver.get(receiverKey(r));
        if (l) return l;
      }
    } catch {
      /* unknown format */
    }
    return undefined;
  };
}

/** Ledger rows: one per received output and per sent non-change output; the network fee sits on the first outgoing row of its tx. */
export function ledgerRows(txs: LedgerTx[], labels: Record<string, string> = {}, period?: { from: string; to: string }): LedgerRow[] {
  const rows: LedgerRow[] = [];
  const label = labeler(labels);
  for (const tx of txs) {
    if (!tx.time) continue; // unmined: not in the books yet
    if (period && (tx.time < period.from || tx.time >= period.to)) continue;
    let feeDone = false;
    for (const o of tx.outputs) {
      if (o.change) continue;
      const direction = o.kind === "received" ? "in" : "out";
      const fee = direction === "out" && !feeDone && tx.feeZat !== null ? tx.feeZat : 0n;
      if (direction === "out") feeDone = true;
      rows.push({
        time: tx.time,
        txid: tx.txid,
        direction,
        amountZec: formatZec(o.valueZat),
        feeZec: formatZec(fee),
        counterparty: direction === "in" ? "shielded sender (not visible on chain)" : label(o.to) ?? "unlabelled shielded recipient",
        memo: o.memo ?? "",
        category: categorize(direction, o.memo),
      });
    }
    // A self-send or consolidation with only change still paid a fee.
    if (!feeDone && tx.feeZat && tx.outputs.every((o) => o.change || o.kind === "sent") && tx.outputs.length && !tx.outputs.some((o) => o.kind === "received" && !o.change)) {
      rows.push({ time: tx.time, txid: tx.txid, direction: "out", amountZec: "0", feeZec: formatZec(tx.feeZat), counterparty: "self", memo: "", category: "network fee (self-transfer)" });
    }
  }
  return rows.sort((a, b) => a.time.localeCompare(b.time));
}

export type DailyPrices = Record<string, { usd: number; eur: number }>;

/** Historical daily ZEC price (CoinGecko /coins/zcash/history, UTC day). The optional key is sent as a header, never logged. */
export async function fetchDailyPrices(days: string[], apiKey?: string): Promise<DailyPrices> {
  const out: DailyPrices = {};
  for (const day of [...new Set(days)]) {
    const [y, m, d] = day.split("-");
    const url = `https://api.coingecko.com/api/v3/coins/zcash/history?date=${d}-${m}-${y}&localization=false`;
    const headers: Record<string, string> = apiKey ? { "x-cg-demo-api-key": apiKey } : {};
    let r = await fetch(url, { headers, signal: AbortSignal.timeout(10_000) });
    if (!r.ok && apiKey) r = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    if (!r.ok) continue;
    const j = (await r.json()) as { market_data?: { current_price?: { usd?: number; eur?: number } } };
    const p = j.market_data?.current_price;
    if (p?.usd && p?.eur) out[day] = { usd: p.usd, eur: p.eur };
  }
  return out;
}

export function addFiat(rows: LedgerRow[], prices: DailyPrices): LedgerRow[] {
  return rows.map((r) => {
    const p = prices[r.time.slice(0, 10)];
    if (!p) return r;
    const z = Number(r.amountZec) + Number(r.feeZec) * (r.direction === "out" ? 1 : 0);
    return { ...r, usd: +(z * p.usd).toFixed(4), eur: +(z * p.eur).toFixed(4) };
  });
}

export const LEDGER_COLUMNS = ["date_utc", "txid", "direction", "amount_zec", "fee_zec", "counterparty", "memo", "category", "value_usd", "value_eur", "price_note"];

const csvCell = (v: string | number | undefined) => {
  const s = v === undefined ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function toCsv(rows: LedgerRow[], priceNote: string): string {
  const lines = [LEDGER_COLUMNS.join(",")];
  for (const r of rows) lines.push([r.time, r.txid, r.direction, r.amountZec, r.feeZec, r.counterparty, r.memo, r.category, r.usd, r.eur, r.usd === undefined ? "no price for this day" : priceNote].map(csvCell).join(","));
  return lines.join("\n") + "\n";
}

export interface Totals {
  inZec: number;
  outZec: number;
  feesZec: number;
  netZec: number;
  inUsd: number;
  outUsd: number;
  byCategory: Record<string, { count: number; zec: number }>;
}
export function totals(rows: LedgerRow[]): Totals {
  const t: Totals = { inZec: 0, outZec: 0, feesZec: 0, netZec: 0, inUsd: 0, outUsd: 0, byCategory: {} };
  for (const r of rows) {
    const a = Number(r.amountZec);
    if (r.direction === "in") (t.inZec += a), (t.inUsd += r.usd ?? 0);
    else (t.outZec += a), (t.outUsd += r.usd ?? 0);
    t.feesZec += Number(r.feeZec);
    const c = (t.byCategory[r.category] ??= { count: 0, zec: 0 });
    c.count++;
    c.zec += a;
  }
  t.netZec = t.inZec - t.outZec - t.feesZec;
  return t;
}

export const REPORT_DISCLAIMER =
  "Bookkeeping export for your accountant, generated from the wallet's viewing key. It is not a tax return, not a tax calculation and not tax advice; it makes no claim of compliance with any tax regime.";

/** A view-only copy of a wallet: created from the account's UFVK, so it can read the books but never spend. */
export class ViewOnlyBooks {
  constructor(readonly source: DevtoolWallet, readonly viewName: string) {}

  private viewWallet(): DevtoolWallet {
    return new DevtoolWallet({ ...this.source.cfg, wallet: this.viewName });
  }

  /** Create the view-only wallet from the source account's UFVK if it does not exist. The UFVK is passed to the tool, never printed. */
  ensure(): { created: boolean; birthday: number } {
    const out = this.source.run(["wallet", "-w", this.dir(this.source.cfg.wallet), "list-accounts"]);
    const ufvk = /UFVK: (\S+)/.exec(out.stdout)?.[1];
    const birthday = Number(/birthday height (\d+)/.exec(out.stdout)?.[1] ?? 0);
    if (!ufvk || !birthday) throw new Error("could not read the account's viewing key");
    const root = this.source.cfg.walletRoot;
    if (existsSync(`${root}/${this.viewName}`)) return { created: false, birthday };
    const r = this.source.run(["wallet", "-w", this.dir(this.viewName), "init-fvk", "--name", `${this.viewName}`, "--fvk", ufvk, "--birthday", String(birthday), ...(this.source.cfg.server ? ["-s", this.source.cfg.server] : [])]);
    if (r.code !== 0) throw new Error(`init-fvk failed (exit ${r.code})`);
    return { created: true, birthday };
  }

  /** Sync the view-only wallet, fetch full transactions (memos), and return its ledger. */
  read(): LedgerTx[] {
    const w = this.viewWallet();
    w.sync();
    const e = w.run(["wallet", "-w", this.dir(this.viewName), "enhance", ...(w.cfg.server ? ["-s", w.cfg.server] : [])]);
    if (e.code !== 0) throw new Error(`enhance failed (exit ${e.code})`);
    const r = w.run(["wallet", "-w", this.dir(this.viewName), "list-tx"]);
    if (r.code !== 0) throw new Error(`list-tx failed (exit ${r.code})`);
    return parseLedger(r.stdout);
  }

  /** True when the view-only wallet holds no spending key (devtool keeps the seed only for `init`). */
  hasNoSeed(): boolean {
    const r = this.viewWallet().run(["wallet", "-w", this.dir(this.viewName), "list-accounts"]);
    return r.code === 0 && /Purpose: view-only/.test(r.stdout) && !/Source: derived/.test(r.stdout);
  }

  private dir(name: string): string {
    return this.source.cfg.mode === "native" ? `${this.source.cfg.walletRoot}/${name}` : `/wallet/${name}`;
  }
}

