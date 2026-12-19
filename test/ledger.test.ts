// Bookkeeping export: parsing the view-only wallet's transactions, rows, fiat, CSV, the report HTML.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseLedger, ledgerRows, addFiat, toCsv, totals, LEDGER_COLUMNS, REPORT_DISCLAIMER } from "../src/ledger.js";
import { reportHtml } from "../src/report.js";
import { inferenceSpendCents } from "../src/overpay.js";
import { newReportOrder, findReportPayment, periodRange } from "../src/service.js";
import { parseZip321, memoText } from "../src/zip321.js";

const fx = JSON.parse(readFileSync("test/fixtures/testnet.json", "utf8"));
const IN = "13".repeat(32);
const OUT = "e1".repeat(32);
const SAMPLE = `Transactions:
${IN}
     Mined: 4763678 (2026-12-19 21:16:10.0 +00:00:00)
    Amount:   0.00450000 TAZ
  Fee paid: Unknown
  Sent 0 notes, received 1 notes, 1 memos
  Output 1 (Ironwood)
    Value:   0.00450000 TAZ
    Received by account: a586 (agent-view)
    To: ${fx.agentWallet}
    Memo: Memo::Text("shield-pay order=9a5971c5 invoice=https://campus-coffee.example/invoice/2026-118")
${OUT}
     Mined: 4763699 (2026-12-19 21:23:32.0 +00:00:00)
    Amount:   0.00402000 TAZ
  Fee paid:   0.00002000 TAZ
  Sent 1 notes, received 0 notes, 1 memos
  Output 0 (Ironwood)
    Value:   0.01090500 TAZ (Change)
    Memo: Memo::Empty
  Output 1 (Ironwood)
    Value:   0.00400000 TAZ
    Sent from account: a586 (agent-view)
    To: ${fx.devtoolInspect.shopOrchardOnly}
    Memo: Memo::Text("invoice 2026-118")
${"ff".repeat(32)}
   Unmined (expiry height: 4763823)
    Amount:   0.00300000 TAZ
  Output 0 (Ironwood)
    Value:   0.00300000 TAZ
    Sent from account: a586 (agent-view)
`;

test("view-only list-tx -> ledger rows: change skipped, fee on the outgoing row, unmined left out, payee labelled by receiver", () => {
  const txs = parseLedger(SAMPLE);
  assert.equal(txs.length, 3);
  const rows = ledgerRows(txs, { [fx.shopWallet]: "campus-coffee" });
  assert.equal(rows.length, 2);
  assert.deepEqual(
    rows.map((r) => [r.direction, r.amountZec, r.feeZec, r.category, r.counterparty]),
    [
      ["in", "0.0045", "0", "customer deposit (invoice budget + service fee)", "shielded sender (not visible on chain)"],
      // The view-only wallet shows the café as an Orchard-only UA; the label still matches by receiver.
      ["out", "0.004", "0.00002", "invoice paid on customer's behalf", "campus-coffee"],
    ],
  );
  assert.equal(rows[0].time, "2026-12-19T21:16:10Z");
  assert.equal(ledgerRows(txs, {}, periodRange("2026-11")).length, 0);
});

test("fiat columns, totals and CSV", () => {
  const rows = addFiat(ledgerRows(parseLedger(SAMPLE)), { "2026-12-19": { usd: 600, eur: 550 } });
  assert.equal(rows[0].usd, 2.7);
  assert.equal(rows[1].usd, +(0.00402 * 600).toFixed(4)); // outgoing value includes the network fee
  const t = totals(rows);
  assert.ok(Math.abs(t.netZec - (0.0045 - 0.004 - 0.00002)) < 1e-12);
  const csv = toCsv(rows, "illustrative");
  const lines = csv.trim().split("\n");
  assert.equal(lines[0], LEDGER_COLUMNS.join(","));
  assert.equal(lines.length, 3);
  assert.ok(lines[1].includes('"shield-pay order=9a5971c5 invoice=https://campus-coffee.example/invoice/2026-118"') || lines[1].includes("shield-pay order=9a5971c5"));
});

test("report HTML carries the view-only badge, the illustrative note, every txid and the disclaimer", () => {
  const rows = ledgerRows(parseLedger(SAMPLE));
  const html = reportHtml({
    walletLabel: "desk",
    period: "2026-12",
    generatedAt: "2026-12-20 00:00:00",
    network: "test",
    rows,
    totals: totals(rows),
    inference: { cents: 2.5, orders: 10 },
    priceNote: "Testnet coins have no value.",
    summary: "<b>not html</b>",
    summaryCost: { cents: 0.04, model: "m" },
    viewOnlyProof: "view-only",
  });
  assert.ok(html.includes("no spending key used"));
  assert.ok(html.includes("Illustrative fiat values"));
  assert.ok(html.includes(IN) && html.includes(OUT));
  assert.ok(html.includes("&lt;b&gt;not html&lt;/b&gt;"));
  assert.ok(html.includes(REPORT_DISCLAIMER));
});

test("report order request and payment matching; Overpay inference spend from the credit ledger", () => {
  const r = newReportOrder(fx.agentWallet, "2026-12", "0.0005", "0badf00d");
  const [p] = parseZip321(r.uri);
  assert.equal(memoText(p.memo), "shield-pay report=0badf00d period=2026-12");
  assert.equal(findReportPayment([{ txid: "a", minedHeight: 1, valueZat: 50_000n, memo: r.memo }], r)?.txid, "a");
  assert.equal(findReportPayment([{ txid: "a", minedHeight: 1, valueZat: 40_000n, memo: r.memo }], r), undefined);
  assert.throws(() => newReportOrder(fx.agentWallet, "2026-13", "0.0005"));
  const s = inferenceSpendCents(
    [
      { type: "spend", amount_cents: 50, created_at: "2026-12-19T10:00:00Z", order_title: "AI Inference", order_id: "o1" } as never,
      { type: "refund", amount_cents: 49.9, created_at: "2026-12-19T10:00:01Z", order_title: "AI Inference", order_id: "o1" } as never,
      { type: "spend", amount_cents: 50, created_at: "2026-11-19T10:00:00Z", order_title: "AI Inference", order_id: "o0" } as never,
    ],
    "2026-12-01T00:00:00Z",
    "2027-01-01T00:00:00Z",
  );
  assert.ok(Math.abs(s.cents - 0.1) < 1e-9);
  assert.equal(s.orders, 1);
});
