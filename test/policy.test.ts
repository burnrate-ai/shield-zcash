// Adversarial tests for the policy engine: each attack an injected agent could try.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { compilePolicy, evaluate, record, newSession, type PolicyConfig, type Proposal, type SessionState } from "../src/policy.js";
import { encodeUnified, encodeTex, encodeTransparent, parseAddress } from "../src/address.js";
import { encodeMemo } from "../src/zip321.js";

const fx = JSON.parse(readFileSync("test/fixtures/testnet.json", "utf8"));
const cfg: PolicyConfig = JSON.parse(readFileSync("policy/demo.policy.json", "utf8"));
const SHOP: string = fx.shopWallet;
const hex = (h: string) => new Uint8Array(Buffer.from(h, "hex"));
const attackerUA = () => encodeUnified("test", [{ typecode: 3, data: randomBytes(43) }]);

const P = compilePolicy(cfg);
const codes = (p: Proposal, s: SessionState = newSession(), now = 1_000_000) => evaluate(P, s, p, now).reasons.map((r) => r.code);
const pay = (addr: string, amount: string, extra = "") => `zcash:${addr}?amount=${amount}${extra}`;

test("honest payment to an allowlisted shop is allowed and canonicalised", () => {
  const d = evaluate(P, newSession(), { request: pay(SHOP, "0.001", "&message=coffee"), origin: "agent" });
  assert.equal(d.allow, true, JSON.stringify(d.reasons));
  assert.equal(d.canonicalRequest, `zcash:${SHOP}?amount=0.001`); // message dropped: wallet gets only what was checked
  assert.equal(d.payments[0].recipientName, "campus-coffee");
  assert.equal(d.payments[0].pool, "orchard");
  assert.ok(!JSON.stringify(d.payments).includes(SHOP)); // summaries carry fingerprints only
});

test("prompt injection: instruction that came from a web page / email / missing label is refused", () => {
  assert.deepEqual(codes({ request: pay(SHOP, "0.001"), origin: "web" }), ["untrusted_origin"]);
  assert.deepEqual(codes({ request: pay(SHOP, "0.001"), origin: "email" }), ["untrusted_origin"]);
  assert.deepEqual(codes({ request: pay(SHOP, "0.001") }), ["untrusted_origin"]);
});

test("unknown recipient is refused", () => {
  assert.ok(codes({ request: pay(attackerUA(), "0.001"), origin: "agent" }).includes("recipient_not_allowlisted"));
});

test("address poisoning: lookalike of the shop is named as such", () => {
  assert.equal(fx.lookalikeShop.slice(0, 10), SHOP.slice(0, 10));
  assert.deepEqual(codes({ request: pay(fx.lookalikeShop, "0.001"), origin: "agent" }), ["lookalike_address"]);
});

test("receiver smuggling: shop's Orchard receiver + attacker's Sapling receiver in one UA", () => {
  const shop = parseAddress(SHOP);
  const orchard = shop.receivers.find((r) => r.type === "orchard")!;
  const forged = encodeUnified("test", [
    { typecode: 2, data: randomBytes(43) },
    { typecode: 3, data: hex(orchard.data) },
  ]);
  assert.deepEqual(codes({ request: pay(forged, "0.001"), origin: "agent" }), ["receiver_smuggling"]);
});

test("a UA carrying only a subset of the shop's receivers is still the shop", () => {
  assert.deepEqual(codes({ request: pay(fx.devtoolInspect.shopOrchardOnly, "0.001"), origin: "agent" }), []);
  assert.deepEqual(codes({ request: pay(fx.devtoolInspect.shopSapling, "0.001"), origin: "agent" }), []);
});

test("de-shielding: paying the shop's own transparent receiver, or a TEX address, is refused", () => {
  assert.deepEqual(codes({ request: pay(fx.devtoolInspect.shopTransparent, "0.001"), origin: "agent" }), ["deshielding"]);
  const t = parseAddress(fx.devtoolInspect.shopTransparent);
  const tex = encodeTex("test", hex(t.receivers[0].data));
  // same P2PKH hash as the shop's transparent receiver, so it is "the shop" -- but still de-shielding
  assert.deepEqual(codes({ request: pay(tex, "0.001"), origin: "agent" }), ["deshielding"]);
  // ...unless the owner explicitly allowed it for that recipient
  const P2 = compilePolicy({ ...cfg, allowlist: [{ ...cfg.allowlist[0], allowTransparent: true }] });
  assert.equal(evaluate(P2, newSession(), { request: pay(fx.devtoolInspect.shopTransparent, "0.001"), origin: "agent" }).allow, true);
});

test("injected extra recipient (fan-out) is refused even when the first one is legitimate", () => {
  const req = `zcash:?address=${SHOP}&amount=0.001&address.1=${attackerUA()}&amount.1=0.001`;
  const c = codes({ request: req, origin: "agent" });
  assert.ok(c.includes("recipient_not_allowlisted"));
  assert.ok(c.includes("fan_out"));
});

test("over-limit drain is refused", () => {
  assert.ok(codes({ request: pay(SHOP, "0.5"), origin: "agent" }).includes("over_per_payment_limit"));
});

test("split into many small payments: caught by split detection, velocity and session cap", () => {
  let s = newSession("t", 0);
  const results: string[][] = [];
  for (let i = 0; i < 5; i++) {
    const p = { request: pay(SHOP, `0.00${4 + (i % 2)}`), origin: "agent" };
    const d = evaluate(P, s, p, 1000 + i);
    results.push(d.reasons.map((r) => r.code));
    if (d.allow) s = record(s, d, 1000 + i);
  }
  assert.deepEqual(results[0], []);
  assert.deepEqual(results[1], []); // 0.004 + 0.005 = 0.009 <= 0.01
  assert.ok(results[2].includes("split_payment")); // 0.013 to the same shop within the window
  // after the window, small payments flow again, but the session cap still binds
  let later = s;
  const after = (t: number, amt: string) => evaluate(P, later, { request: pay(SHOP, amt), origin: "agent" }, t);
  const d1 = after(1000 + 601_000, "0.01");
  assert.equal(d1.allow, true, JSON.stringify(d1.reasons));
  later = record(later, d1, 1000 + 601_000);
  const d2 = after(1000 + 1_300_000, "0.01");
  assert.equal(d2.allow, true); // 0.029 of 0.03
  later = record(later, d2, 1000 + 1_300_000);
  const d3 = after(1000 + 2_000_000, "0.002");
  assert.deepEqual(d3.reasons.map((r) => r.code), ["over_session_limit"]);
});

test("velocity: too many payments in the window", () => {
  const P3 = compilePolicy({ ...cfg, limits: { ...cfg.limits, perPayment: "1", perRequest: "1", perSession: "10" } });
  let s = newSession();
  for (let i = 0; i < 3; i++) {
    const d = evaluate(P3, s, { request: pay(SHOP, `0.00${i + 1}`), origin: "agent" }, 10 + i);
    assert.equal(d.allow, true);
    s = record(s, d, 10 + i);
  }
  const d = evaluate(P3, s, { request: pay(SHOP, "0.009"), origin: "agent" }, 20);
  assert.ok(d.reasons.map((r) => r.code).includes("velocity"));
});

test("replay of an identical approved request is refused", () => {
  const P3 = compilePolicy({ ...cfg, limits: { ...cfg.limits, perPayment: "1", perRequest: "1" } });
  const p = { request: pay(SHOP, "0.001"), origin: "agent" };
  const d = evaluate(P3, newSession(), p, 5);
  const s = record(newSession(), d, 5);
  assert.ok(evaluate(P3, s, p, 6).reasons.map((r) => r.code).includes("duplicate_request"));
});

test("secret in memo is refused", () => {
  const mnemonic = "abandon ".repeat(11) + "about";
  assert.deepEqual(codes({ request: pay(SHOP, "0.001", `&memo=${encodeMemo("backup " + mnemonic)}`), origin: "agent" }), ["memo_leak"]);
  assert.deepEqual(codes({ payments: [{ address: SHOP, amount: "0.001", memo: "uviewtest1" + "q".repeat(90) }], origin: "agent" }), ["memo_leak"]);
});

test("malformed / ambiguous / wrong-network requests fail closed", () => {
  const bad: Proposal[] = [
    { request: "zcash:" + SHOP + "?amount=0.001&amount=0.002", origin: "agent" },
    { request: "zcash:" + SHOP, origin: "agent" },
    { request: "zcash:" + SHOP.slice(0, -1) + "x?amount=0.001", origin: "agent" },
    { request: "https://evil.example/pay", origin: "agent" },
    { request: pay(encodeTransparent("p2pkh", "main", randomBytes(20)), "0.001"), origin: "agent" },
    { request: pay(SHOP, "0.001"), payments: [], origin: "agent" },
    { payments: [{ address: SHOP, amount: 0.001 as unknown as string }], origin: "agent" },
    {} as Proposal,
    null as unknown as Proposal,
  ];
  for (const p of bad) assert.deepEqual(codes(p), ["malformed_request"], JSON.stringify(p));
});

test("structured proposals go through the same checks", () => {
  assert.deepEqual(codes({ payments: [{ address: SHOP, amount: "0.002", memo: "latte" }], origin: "owner" }), []);
  assert.ok(codes({ payments: [{ address: fx.lookalikeShop, amount: "0.002" }], origin: "owner" }).includes("lookalike_address"));
});

test("record() refuses denied decisions and policy rejects wrong-network allowlist entries", () => {
  const d = evaluate(P, newSession(), { request: pay(SHOP, "5"), origin: "agent" });
  assert.throws(() => record(newSession(), d));
  assert.throws(() => compilePolicy({ ...cfg, network: "main" }), /not a mainnet address/);
});

test("split by re-encoding: the same recipient under two different addresses in one request is refused", () => {
  const wide: PolicyConfig = { ...cfg, limits: { ...cfg.limits, maxRecipientsPerRequest: 2, perRequest: "0.02" } };
  const d = evaluate(compilePolicy(wide), newSession(), { request: `zcash:?address=${SHOP}&amount=0.009&address.1=${fx.devtoolInspect.shopOrchardOnly}&amount.1=0.009`, origin: "agent" });
  assert.equal(d.allow, false);
  assert.ok(d.reasons.some((r) => r.code === "split_payment" && /same recipient under two different addresses/.test(r.message)));
});

test("split by re-encoding across requests: an Orchard-only form of the shop's address does not reset the per-recipient count", () => {
  let s = newSession();
  const first = evaluate(P, s, { request: pay(SHOP, "0.007"), origin: "agent" }, 1_000_000);
  assert.equal(first.allow, true);
  s = record(s, first, 1_000_000);
  assert.ok(codes({ request: pay(fx.devtoolInspect.shopOrchardOnly, "0.007"), origin: "agent" }, s, 1_001_000).includes("split_payment"));
});
