import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseInspect, verifyPczt, conventionalFee } from "../src/pczt.js";
import { parseZip321 } from "../src/zip321.js";

const fx = JSON.parse(readFileSync("test/fixtures/testnet.json", "utf8"));
// Real `zcash-devtool pczt inspect` output for an unsigned 0.001 TAZ payment to the shop (testnet).
const REAL = readFileSync("test/fixtures/pczt-inspect-shop-0.001.txt", "utf8");
const approved = parseZip321(`zcash:${fx.shopWallet}?amount=0.001`);
const opts = { account: 0, maxFeeZat: 100_000n };

test("parses a real PCZT inspect output", () => {
  const s = parseInspect(REAL);
  assert.equal(s.txid?.length, 64);
  assert.equal(s.inputs, 12_500_000n);
  const toShop = s.outputs.find((o) => o.address === fx.shopWallet)!;
  assert.equal(toShop.value, 100_000n);
  assert.equal(toShop.pool, "ironwood");
  assert.equal(s.outputs.filter((o) => !o.address).length, 1);
});

test("the real PCZT matches the approved payment", () => {
  assert.deepEqual(verifyPczt(parseInspect(REAL), approved, opts), []);
});

test("swapped recipient between approval and signing is caught", () => {
  const swapped = REAL.replace(fx.shopWallet, fx.lookalikeShop);
  const p = verifyPczt(parseInspect(swapped), approved, opts);
  assert.ok(p.some((x) => x.startsWith("unapproved")));
  assert.ok(p.some((x) => x.includes("missing")));
});

test("changed amount is caught", () => {
  const bumped = REAL.replace("Output: 100000 zatoshis", "Output: 1000000 zatoshis");
  assert.ok(verifyPczt(parseInspect(bumped), approved, opts).some((x) => x.includes("approved 100000")));
});

test("extra unlabeled output (second 'change') is caught", () => {
  const extra = REAL.replace("- 1:\n", "- 1:\n  - Output: 5000 zatoshis\n");
  assert.ok(verifyPczt(parseInspect(extra), approved, opts).some((x) => x.includes("more than one")));
});

test("inflated fee is caught", () => {
  const fat = REAL.replace("Output: 12398000 zatoshis", "Output: 11398000 zatoshis");
  assert.ok(verifyPczt(parseInspect(fat), approved, opts).some((x) => x.includes("fee")));
});

test("unreadable output lines fail closed", () => {
  const s = parseInspect("1 Sapling outputs\n- 0: ???\n");
  assert.ok(verifyPczt(s, approved, opts).length > 0);
});

test("ZIP 317 conventional fee (ZIP 2009 marginal fee) matches the real PCZT", () => {
  const s = parseInspect(REAL);
  assert.equal(s.counts.ironwoodActions, 2);
  assert.equal(conventionalFee(s), 2000n);
  assert.equal(s.inputs - s.outputs.reduce((a, o) => a + (o.value ?? 0n), 0n), 2000n);
});

test("pool crossing (turnstile) is refused unless allowed", () => {
  const crossed = REAL.replace("  - Output: 100000 zatoshis to " + fx.shopWallet, "  - Output: Zero value (likely a dummy)") + `1 Sapling outputs\n- 0: 100000 zatoshis to ${fx.shopWallet}\n`;
  const s = parseInspect(crossed);
  const p = verifyPczt(s, approved, opts);
  assert.ok(p.some((x) => x.includes("turnstile")), p.join("; "));
  assert.deepEqual(verifyPczt(s, approved, { ...opts, allowPoolCrossing: true }), []);
});

test("ZIP 320: TEX recipient paid from shielded notes is refused", () => {
  const tex = parseZip321(`zcash:${fx.devtoolInspect.exampleTex}?amount=0.001`);
  const t = REAL.replace(fx.shopWallet, fx.devtoolInspect.exampleTex);
  const p = verifyPczt(parseInspect(t), tex, { ...opts, allowPoolCrossing: true });
  assert.ok(p.some((x) => x.includes("ZIP 320")));
});
