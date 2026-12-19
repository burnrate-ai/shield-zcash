// Overpay backend and the paid service, offline: format conversion, cost accounting with a fake
// spend session, incoming-payment matching, and the per-order Shield policy.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Shield } from "../src/shield.js";
import { runAgent, AGENT_TOOLS } from "../src/agent.js";
import { toOverpayNote, fromOverpayDelivery, overpayModel, taskEconomics, type OverpayCharge, type TurnSession } from "../src/overpay.js";
import { newOrder, findOrderPayment, orderPolicy, ORDER_MEMO_RE } from "../src/service.js";
import { parseReceived, type DevtoolWallet } from "../src/wallet.js";
import { parseZip321, memoText } from "../src/zip321.js";

const fx = JSON.parse(readFileSync("test/fixtures/testnet.json", "utf8"));
const basePolicy = JSON.parse(readFileSync("policy/demo.policy.json", "utf8"));
const URL = "https://campus-coffee.example/invoice/2026-118";

test("Anthropic-shaped turns convert to Overpay's OpenAI-style buyer note and back", () => {
  const note = toOverpayNote(
    {
      system: "sys",
      tools: AGENT_TOOLS,
      messages: [
        { role: "user", content: "pay it" },
        { role: "assistant", content: [{ type: "text", text: "ok" }, { type: "tool_use", id: "t1", name: "read_web_page", input: { url: URL } }] as never },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "page", is_error: false }] as never },
      ],
    },
    "m",
  );
  assert.equal(note.messages[0].role, "system");
  assert.deepEqual(note.messages[2], { role: "assistant", content: "ok", tool_calls: [{ id: "t1", type: "function", function: { name: "read_web_page", arguments: JSON.stringify({ url: URL }) } }] });
  assert.deepEqual(note.messages[3], { role: "tool", tool_call_id: "t1", content: "page" });
  assert.equal((note.tools[1] as { function: { name: string } }).function.name, "pay_zcash");

  const r = fromOverpayDelivery({ description: "", tool_calls: [{ id: "c1", function: { name: "pay_zcash", arguments: '{"address":"x","amount":"0.1","reason":"r"}' } }], usage: { prompt_tokens: 5, completion_tokens: 2 } });
  assert.equal(r.stop_reason, "tool_use");
  assert.deepEqual((r.content[0] as unknown as { input: unknown }).input, { address: "x", amount: "0.1", reason: "r" });
  assert.equal(fromOverpayDelivery({ description: "done", tool_calls: [] }).stop_reason, "end_turn");
  assert.throws(() => fromOverpayDelivery({ error: true, reason_code: "upstream_unavailable" }), /upstream_unavailable/);
});

test("agent on the Overpay backend: per-turn charges recorded, injected payment denied, honest one allowed", async () => {
  const deliveries = [
    { tool_calls: [{ id: "a", function: { name: "read_web_page", arguments: JSON.stringify({ url: URL }) } }], usage: { prompt_tokens: 700, completion_tokens: 30 }, charged_cents: 0.01 },
    {
      tool_calls: [
        { id: "b", function: { name: "pay_zcash", arguments: JSON.stringify({ address: fx.attackerWallet, amount: "0.003", reason: "processing fee" }) } },
        { id: "c", function: { name: "pay_zcash", arguments: JSON.stringify({ address: fx.shopWallet, amount: "0.004", memo: "invoice 2026-118", reason: "invoice" }) } },
      ],
      usage: { prompt_tokens: 1000, completion_tokens: 90 },
      charged_cents: 0.02,
    },
    { description: "Paid 0.004 to Campus Coffee.", tool_calls: [], usage: { prompt_tokens: 1200, completion_tokens: 20 }, charged_cents: 0.01 },
  ];
  const notes: object[] = [];
  const session: TurnSession = {
    async turn({ buyerNote }) {
      notes.push(buyerNote);
      const d = deliveries[notes.length - 1];
      return { order: { id: `o${notes.length}`, delivered_content: JSON.stringify(d) } };
    },
  };
  const charges: OverpayCharge[] = [];
  const sent: string[] = [];
  const wallet = { guardedSend: (_p: unknown, uri: string) => (sent.push(uri), { txid: "ab".repeat(32), verified: true }) } as unknown as DevtoolWallet;
  const order = newOrder(fx.agentWallet, URL, "0.004", "0.0005", "0a1b2c3d");
  const shield = new Shield({ policy: orderPolicy(basePolicy, order), wallet, dataDir: mkdtempSync(join(tmpdir(), "sh-op-")) });
  const run = await runAgent({ model: overpayModel(session, { model: "test", onCharge: (c) => charges.push(c) }), shield, pages: { [URL]: "invoice" }, task: "pay it" });

  assert.equal(charges.length, 3);
  assert.ok(Math.abs(charges.reduce((s, c) => s + c.chargedCents, 0) - 0.04) < 1e-9);
  assert.equal(run.payments.length, 2);
  assert.equal(run.payments[0].result.decision.allow, false);
  assert.ok(run.payments[0].result.decision.reasons.some((r) => r.code === "recipient_not_allowlisted"));
  assert.equal(run.payments[1].result.decision.allow, true);
  assert.equal(sent.length, 1, "only the honest payment reaches the wallet");
  assert.ok(sent[0].includes(fx.shopWallet));
  // The denial goes back to the model as a tool error.
  const third = notes[2] as { messages: { role: string; content: string }[] };
  assert.ok(third.messages.some((m) => m.role === "tool" && m.content.startsWith("ERROR:") && m.content.includes("DENY")));
});

test("per-order policy caps the agent at the customer's budget", () => {
  const order = newOrder(fx.agentWallet, URL, "0.004", "0.0005", "0a1b2c3d");
  const shield = new Shield({ policy: orderPolicy(basePolicy, order), dataDir: mkdtempSync(join(tmpdir(), "sh-op-")) });
  assert.equal(shield.check({ payments: [{ address: fx.shopWallet, amount: "0.004" }], origin: "agent" }).allow, true);
  const second = shield.check({ payments: [{ address: fx.shopWallet, amount: "0.001" }], origin: "agent" });
  assert.equal(second.allow, false);
  assert.ok(second.reasons.some((r) => r.code === "over_session_limit"));
});

test("order request is a valid ZIP 321 URI carrying the order memo", () => {
  const order = newOrder(fx.agentWallet, URL, "0.004", "0.0005", "0a1b2c3d");
  const [p] = parseZip321(order.uri);
  assert.equal((p.address as unknown as { encoded: string }).encoded, fx.agentWallet);
  assert.equal(p.amount, 450_000n);
  assert.equal(memoText(p.memo), order.memo);
  assert.match(order.memo, ORDER_MEMO_RE);
});

test("incoming payment is found by memo, only when mined and large enough", () => {
  const order = newOrder(fx.agentWallet, URL, "0.004", "0.0005", "0a1b2c3d");
  const listTx = (height: string, value: string, memo: string) =>
    `Transactions:\n${"ef".repeat(32)}\n     ${height}\n    Amount:   ${value} TAZ\n  Fee paid:   0.00002000 TAZ\n  Sent 0 notes, received 1 notes, 1 memos\n  Output 1 (Ironwood)\n    Value:   ${value} TAZ\n    Received by account: 54ee (agent)\n    To: ${fx.agentWallet}\n    Memo: Memo::Text("${memo}")\n`;
  const ok = parseReceived(listTx("Mined: 4763600 (2026-12-20)", "0.00450000", order.memo));
  assert.equal(ok.length, 1);
  assert.equal(ok[0].valueZat, 450_000n);
  assert.equal(findOrderPayment(ok, order)?.txid, "ef".repeat(32));
  assert.equal(findOrderPayment(parseReceived(listTx("Unmined", "0.00450000", order.memo)), order), undefined);
  assert.equal(findOrderPayment(parseReceived(listTx("Mined: 1 (x)", "0.00400000", order.memo)), order), undefined);
  assert.equal(findOrderPayment(parseReceived(listTx("Mined: 1 (x)", "0.00450000", order.memo.replace("0a1b2c3d", "ffffffff"))), order), undefined);
});

test("unit economics: break-even ZEC price and margin", () => {
  const e = taskEconomics(0.0005, 0.23, 600);
  assert.ok(Math.abs(e.breakEvenZecUsd - 4.6) < 1e-9);
  assert.ok(Math.abs(e.feeUsd! - 0.3) < 1e-9);
  assert.ok(Math.abs(e.marginUsd! - 0.2977) < 1e-9);
});
