// The bookkeeping report a customer pays for: ledger CSV + a 1-3 page PDF, built from a view-only
// wallet (viewing key only), with illustrative fiat values and a plain-language summary written by a
// model through Overpay. Rendered locally: HTML -> PDF with a local headless Chrome/Edge, no upload.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { REPORT_DISCLAIMER, type LedgerRow, type Totals } from "./ledger.js";
import { explorerUrl } from "./wallet.js";

export interface ReportData {
  walletLabel: string;
  period: string;
  generatedAt: string;
  network: "test" | "main";
  rows: LedgerRow[];
  totals: Totals;
  /** Overpay AI Inference spend in the period (USD cents) and how many orders. */
  inference: { cents: number; orders: number };
  /** Fiat note, e.g. "illustrative: testnet coins have no value; mainnet ZEC daily price used". */
  priceNote: string;
  summary: string;
  summaryCost: { cents: number; model: string };
  viewOnlyProof: string;
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const zec = (n: number) => n.toFixed(8).replace(/0+$/, "").replace(/\.$/, "");
const money = (n: number | undefined, sym: string) => (n === undefined ? "–" : `${sym}${n !== 0 && Math.abs(n) < 1 ? n.toFixed(4) : n.toFixed(2)}`);

export function reportHtml(d: ReportData): string {
  const t = d.totals;
  const unit = d.network === "test" ? "TAZ (testnet ZEC)" : "ZEC";
  const eur = (r: LedgerRow[]) => r.reduce((s, x) => s + (x.eur ?? 0), 0);
  const inRows = d.rows.filter((r) => r.direction === "in");
  const outRows = d.rows.filter((r) => r.direction === "out");
  const rows = d.rows
    .map(
      (r) => `<tr class="${r.direction}">
  <td>${esc(r.time.replace("T", " ").replace("Z", ""))}</td>
  <td class="mono"><a href="${d.network === "test" ? explorerUrl(r.txid) : `https://mainnet.zcashexplorer.app/transactions/${r.txid}`}">${r.txid.slice(0, 10)}…</a></td>
  <td>${r.direction === "in" ? "in" : "out"}</td>
  <td class="num">${r.amountZec === "0" ? "0" : (r.direction === "in" ? "+" : "−") + esc(r.amountZec)}</td>
  <td class="num">${r.feeZec === "0" ? "" : esc(r.feeZec)}</td>
  <td class="num">${money(r.usd, "$")}<br><span class="dim">${money(r.eur, "€")}</span></td>
  <td>${esc(r.category)}${r.memo ? `<br><span class="dim">memo: ${esc(r.memo.length > 70 ? r.memo.slice(0, 70) + "…" : r.memo)}</span>` : ""}<br><span class="dim">${esc(r.counterparty)}</span></td>
</tr>`,
    )
    .join("\n");
  const appendix = [...new Map(d.rows.map((r) => [r.txid, r])).values()].map((r) => `<div class="mono small">${esc(r.time.slice(0, 10))} ${r.txid}</div>`).join("\n");
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Bookkeeping report ${esc(d.period)}</title>
<style>
@page { size: A4; margin: 14mm 12mm; }
body { font-family: "Segoe UI", Arial, sans-serif; color: #1b1f24; font-size: 10.5pt; }
h1 { font-size: 19pt; margin: 0 0 2px; } h2 { font-size: 12.5pt; margin: 16px 0 6px; border-bottom: 1px solid #d0d5db; padding-bottom: 3px; }
.meta { color: #57606a; font-size: 9.5pt; } .badge { display: inline-block; background: #e8f5ec; color: #1a7f37; border: 1px solid #a6dbb4; border-radius: 4px; padding: 1px 6px; font-size: 9pt; }
.warn { background: #fff8e1; border: 1px solid #f0d58c; border-radius: 6px; padding: 6px 9px; font-size: 9pt; margin-top: 8px; }
table { border-collapse: collapse; width: 100%; } th, td { text-align: left; padding: 4px 5px; border-bottom: 1px solid #eaeef2; vertical-align: top; font-size: 9pt; }
th { background: #f3f5f7; font-weight: 600; } .num { text-align: right; white-space: nowrap; } .mono { font-family: Consolas, monospace; } .small { font-size: 7.5pt; color: #57606a; }
.dim { color: #6e7781; font-size: 8pt; } tr.in td:nth-child(4) { color: #1a7f37; } tr.out td:nth-child(4) { color: #b42318; }
.sum td { font-size: 10pt; } .summary { background: #f6f8fa; border-left: 3px solid #f4b728; padding: 8px 10px; white-space: pre-wrap; }
a { color: #0969da; text-decoration: none; } .disc { margin-top: 14px; font-size: 8.5pt; color: #57606a; border-top: 1px solid #d0d5db; padding-top: 6px; }
</style></head><body>
<h1>Bookkeeping report · ${esc(d.period)}</h1>
<div class="meta">Wallet: <b>${esc(d.walletLabel)}</b> · Network: Zcash ${d.network === "test" ? "testnet" : "mainnet"} · Generated ${esc(d.generatedAt)} UTC</div>
<div style="margin-top:6px"><span class="badge">Read with the wallet's viewing key only · no spending key used</span> <span class="dim">${esc(d.viewOnlyProof)}</span></div>
${d.network === "test" ? `<div class="warn"><b>Illustrative fiat values.</b> ${esc(d.priceNote)}</div>` : ""}
<h2>Summary</h2>
<table class="sum">
<tr><th></th><th class="num">${unit}</th><th class="num">USD</th><th class="num">EUR</th></tr>
<tr><td>Income (${inRows.length} incoming payments)</td><td class="num">${zec(t.inZec)}</td><td class="num">${money(t.inUsd, "$")}</td><td class="num">${money(eur(inRows), "€")}</td></tr>
<tr><td>Spending (${outRows.length} outgoing payments)</td><td class="num">${zec(t.outZec)}</td><td class="num">${money(t.outUsd, "$")}</td><td class="num">${money(eur(outRows), "€")}</td></tr>
<tr><td>Network fees (ZIP 317)</td><td class="num">${zec(t.feesZec)}</td><td class="num" colspan="2"><span class="dim">included in the fiat value of outgoing rows</span></td></tr>
<tr><td>AI inference paid via Overpay (${d.inference.orders} orders, off-chain, USD credits)</td><td class="num">–</td><td class="num">${money(d.inference.cents / 100, "$")}</td><td class="num">–</td></tr>
<tr><td><b>Net on-chain</b> (income − spending − fees)</td><td class="num"><b>${zec(t.netZec)}</b></td><td class="num" colspan="2"></td></tr>
</table>
<h2>In plain language</h2>
<div class="summary">${esc(d.summary)}</div>
<div class="dim" style="margin-top:4px">Written by ${esc(d.summaryCost.model)} through Overpay from the totals above (not from raw addresses); generating it cost $${(d.summaryCost.cents / 100).toFixed(4)}.</div>
<h2>Ledger (${d.rows.length} rows, block time UTC)</h2>
<table><tr><th>Date (UTC)</th><th>Tx</th><th>Dir</th><th class="num">Amount</th><th class="num">Fee</th><th class="num">Fiat</th><th>Category · memo · counterparty</th></tr>
${rows}
</table>
<h2>Appendix: full transaction ids</h2>
${appendix}
<div class="disc">${esc(REPORT_DISCLAIMER)} Counterparties of incoming shielded payments are not visible on chain; outgoing ones are labelled only when the address is known to the wallet owner. Fiat columns use the CoinGecko daily ZEC price for the UTC day of the block.</div>
</body></html>`;
}

/** Local headless Chrome/Edge (SHIELD_PDF_BROWSER overrides). */
export function findBrowser(): string | undefined {
  const c = [
    process.env.SHIELD_PDF_BROWSER,
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ];
  return c.find((p) => p && existsSync(p));
}

export function htmlToPdf(htmlPath: string, pdfPath: string): boolean {
  const browser = findBrowser();
  if (!browser) return false;
  mkdirSync(dirname(resolve(pdfPath)), { recursive: true });
  const r = spawnSync(browser, ["--headless", "--disable-gpu", "--no-pdf-header-footer", `--print-to-pdf=${resolve(pdfPath)}`, `file:///${resolve(htmlPath).replace(/\\/g, "/")}`], { timeout: 60_000, encoding: "utf8" });
  return r.status === 0 && existsSync(pdfPath);
}

export function writeReport(dir: string, base: string, csv: string, html: string): { csv: string; html: string; pdf?: string } {
  mkdirSync(dir, { recursive: true });
  const c = resolve(dir, `${base}.csv`);
  const h = resolve(dir, `${base}.html`);
  const p = resolve(dir, `${base}.pdf`);
  writeFileSync(c, csv);
  writeFileSync(h, html);
  return { csv: c, html: h, pdf: htmlToPdf(h, p) ? p : undefined };
}
