// The PCZT verifier that works from keys and bytes (`pczt facts`), against REAL unsigned PCZTs
// built by the testnet wallet, and against tampered versions of them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { verifyFacts, expectedMemoHex, type FactsOptions } from "../src/facts.js";
import { parseZip321, encodeMemo } from "../src/zip321.js";
import { parseAddress } from "../src/address.js";

const fx = JSON.parse(readFileSync("test/fixtures/testnet.json", "utf8"));
const load = (f: string) => JSON.parse(readFileSync(`test/fixtures/${f}`, "utf8"));
// `zcash-devtool pczt facts` for an unsigned 0.004 TAZ payment to the shop with memo "latte, table 7".
const single = () => load("pczt-facts-shop-0.004-memo.json");
// ... and for one request paying the shop (0.001 + memo) and a second wallet (0.0005).
const multi = () => load("pczt-facts-two-recipients.json");
const approved = parseZip321(`zcash:${fx.shopWallet}?amount=0.004&memo=${encodeMemo("latte, table 7")}`);
const approvedMulti = parseZip321(`zcash:?address=${fx.shopWallet}&amount=0.001&memo=${encodeMemo("two lattes")}&address.1=${fx.attackerWallet}&amount.1=0.0005`);
const opts: FactsOptions = { network: "test", maxFeeZat: 100_000n };
const problems = (f: unknown, a = approved, o = opts) => verifyFacts(f, a, o).problems;
const has = (ps: string[], re: RegExp) => assert.ok(ps.some((p) => re.test(p)), `expected ${re} in: ${ps.join(" | ") || "(no problems)"}`);
const orchardOf = (addr: string) => parseAddress(addr).receivers.find((r) => r.type === "orchard")!.data;
type Out = Record<string, any>;
const outs = (f: any): Out[] => f.ironwood.actions.map((a: any) => a.output);
const payOut = (f: any): Out => outs(f).find((o) => o.user_address)!;
const changeOut = (f: any): Out => outs(f).find((o) => o.ours === "internal")!;

test("a real single-recipient PCZT matches the approved payment", () => {
  const r = verifyFacts(single(), approved, opts);
  assert.deepEqual(r.problems, []);
  assert.equal(r.fee, 2000n);
  assert.equal(r.conventionalFee, 2000n); // ZIP 317 with the ZIP 2009 marginal fee: 2 actions x 1000
  assert.equal(r.expiryHeight - r.chainTip, 121); // target height (tip + 1) + 120 blocks (ZIP 218)
  assert.deepEqual(r.outputs.map((o) => o.kind).sort(), ["change", "payment"]);
  assert.equal(r.txid?.length, 64);
});

test("the wallet paid the Orchard receiver of the approved Unified Address (raw bytes, not the label)", () => {
  assert.equal(payOut(single()).recipient, orchardOf(fx.shopWallet));
  assert.equal(payOut(single()).recipient, orchardOf(fx.devtoolInspect.shopOrchardOnly));
});

test("a real two-recipient PCZT is verified payment by payment", () => {
  const r = verifyFacts(multi(), approvedMulti, opts);
  assert.deepEqual(r.problems, []);
  assert.equal(r.outputs.filter((o) => o.kind === "payment").length, 2);
  assert.equal(r.fee, r.conventionalFee);
});

test("an extra recipient the policy never approved is caught", () => {
  has(problems(multi(), parseZip321(`zcash:${fx.shopWallet}?amount=0.001&memo=${encodeMemo("two lattes")}`)), /unapproved ironwood action/);
});

test("label spoofing: the output is LABELLED campus-coffee but the note goes to someone else", () => {
  const f = single();
  const o = payOut(f);
  o.recipient = o.recovered.recipient = orchardOf(fx.attackerWallet); // user_address still says the shop
  const p = problems(f);
  has(p, /unapproved ironwood action/);
  has(p, /approved payment 0 is missing/);
});

test("change that does not belong to the wallet's own viewing key is refused", () => {
  const f = single();
  changeOut(f).ours = null; // e.g. a lookalike of our own address
  has(problems(f), /not an approved payment and not this wallet's change/);
  const g = single();
  changeOut(g).ours = "external"; // our public address is not where change goes
  has(problems(g), /not an approved payment/);
});

test("amount split across two outputs to the approved recipient is refused", () => {
  const f = single();
  const a = structuredClone(f.ironwood.actions.find((x: any) => x.output.user_address));
  payOut(f).value = payOut(f).recovered.value = 200000;
  a.output.value = a.output.recovered.value = 200000;
  a.spend.value = 0;
  f.ironwood.actions.push(a);
  const p = problems(f);
  has(p, /approved 400000 zatoshis for payment 0 but the PCZT pays 200000/);
  has(p, /unapproved ironwood action 2/);
});

test("a memo the recipient would decrypt that differs from the approved memo is refused (seed leak by the wallet)", () => {
  const f = single();
  payOut(f).recovered.memo = expectedMemoHex(new TextEncoder().encode("abandon ".repeat(11) + "about"));
  has(problems(f), /encrypted memo is not the memo Shield approved/);
  // and a memo where none was approved
  has(problems(single(), parseZip321(`zcash:${fx.shopWallet}?amount=0.004`)), /encrypted memo/);
});

test("an output Shield cannot open with the wallet's outgoing viewing key is refused", () => {
  const f = single();
  payOut(f).recovered = null;
  has(problems(f), /cannot be opened with the wallet's outgoing viewing key/);
  const g = single();
  g.ironwood.actions[0].output.recovered.recipient = orchardOf(fx.attackerWallet);
  has(problems(g), /encrypted note does not match/);
});

test("note or value commitment that does not match the stated note is refused", () => {
  const f = single();
  payOut(f).cmx_ok = false;
  has(problems(f), /note commitment or value commitment/);
  const g = single();
  changeOut(g).cv_net_ok = false;
  has(problems(g), /note commitment or value commitment/);
});

test("a zero-value 'dummy' that carries a readable memo is refused", () => {
  const f = single();
  f.ironwood.actions.push({ spend: { value: 0 }, output: { value: 0, recipient: orchardOf(fx.attackerWallet), user_address: null, ours: null, cmx_ok: true, cv_net_ok: true, recovered: { ovk_scope: "external", recipient: orchardOf(fx.attackerWallet), value: 0, memo: expectedMemoHex(new TextEncoder().encode("secret")) } } });
  has(problems(f), /zero-value note carries a readable memo/);
});

test("expiry height: none, already expired, too far ahead, or unknown chain tip are refused", () => {
  const set = (k: string, v: unknown, w?: unknown) => {
    const f = single();
    f.global[k] = v;
    if (w !== undefined) f.wallet.chain_tip = w;
    return problems(f);
  };
  has(set("expiry_height", 0), /never expires/);
  has(set("expiry_height", single().wallet.chain_tip), /already expired/);
  has(set("expiry_height", single().wallet.chain_tip + 5000), /blocks ahead of the chain tip/);
  has(set("expiry_height", 4762571, null), /does not know the chain tip/);
  assert.deepEqual(verifyFacts(single(), approved, { ...opts, maxExpiryDelta: 100 }).problems.length, 1);
});

test("lock time, ZIP 233 burn and unknown transaction versions are refused", () => {
  const f = single();
  f.global.fallback_lock_time = 5_000_000;
  has(problems(f), /lock time/);
  const g = single();
  g.global.zip233_amount = 1000;
  has(problems(g), /removes 1000 zatoshis from circulation/);
  const h = single();
  h.global.tx_version = 7;
  has(problems(h), /transaction version 7/);
});

test("fail closed: any field or bundle Shield does not know is refused", () => {
  const f = single();
  f.tachyon = { actions: [] };
  has(problems(f), /cannot interpret: "tachyon"/);
  const g = single();
  payOut(g).asset_id = "ff";
  has(problems(g), /cannot interpret: "asset_id"/);
  const h = single();
  h.format = "shield-pczt-facts/2";
  has(problems(h), /unknown facts format/);
  has(problems(null), /missing or not an object/);
  const i = single();
  delete i.sapling;
  has(problems(i), /sapling bundle is missing/);
});

test("hidden values are refused", () => {
  const f = single();
  changeOut(f).value = null;
  has(problems(f), /value is hidden or malformed/);
  const g = single();
  g.ironwood.actions[0].spend.value = null;
  has(problems(g), /value is hidden or malformed/);
});

test("transparent change, or paying the transparent receiver of a shielded address, is refused", () => {
  const f = single();
  f.transparent.outputs.push({ value: 5000, address: fx.zip321TransparentExample, user_address: null, consistent: true });
  has(problems(f), /unapproved transparent output 0/);
  // The wallet downgrades: pays the shop's transparent receiver although Shield approved the Orchard one.
  const g = single();
  Object.assign(payOut(g), { value: 0, user_address: null, recovered: null });
  g.transparent.outputs.push({ value: 400000, address: fx.devtoolInspect.shopTransparent, user_address: fx.shopWallet, consistent: true });
  has(problems(g), /approved payment 0 via its orchard receiver, but the wallet used the transparent receiver/);
  const h = single();
  h.transparent.outputs.push({ value: 1, address: null, user_address: null, consistent: false });
  has(problems(h), /non-standard script/);
});

test("Sapling outputs: change by key is accepted, payments need an explicit opt-in because the memo cannot be read back", () => {
  const sap = parseZip321(`zcash:${fx.devtoolInspect.shopSapling}?amount=0.004`);
  const f = single();
  Object.assign(payOut(f), { value: 0, user_address: null, recovered: null }); // the Ironwood output becomes padding
  f.sapling.outputs.push({ value: 400000, recipient: parseAddress(fx.devtoolInspect.shopSapling).receivers[0].data, user_address: null, ours: null, cmu_ok: true, cv_ok: true });
  has(problems(f, sap, { ...opts, allowPoolCrossing: true }), /memo of a Sapling output cannot be read back/);
  assert.deepEqual(problems(f, sap, { ...opts, allowPoolCrossing: true, allowUnverifiedSaplingMemo: true }), []);
  has(problems(f, sap, { ...opts, allowUnverifiedSaplingMemo: true }), /turnstile/);
});

test("inflated fee is caught (absolute cap and ZIP 317 multiple)", () => {
  const f = single();
  changeOut(f).value -= 50_000;
  has(problems(f), /more than 3x the ZIP 317 conventional fee/);
  has(problems(f, approved, { ...opts, maxFeeZat: 10_000n }), /exceeds the 10000 zatoshi cap/);
});

test("ZIP 320: a TEX recipient paid from shielded notes is refused", () => {
  const tex = parseZip321(`zcash:${fx.devtoolInspect.exampleTex}?amount=0.004`);
  has(problems(single(), tex, { ...opts, allowPoolCrossing: true }), /ZIP 320/);
});
