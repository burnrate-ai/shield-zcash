import { test } from "node:test";
import assert from "node:assert/strict";
import { scanMemo, longestMnemonicRun } from "../src/memo.js";

const enc = (s: string) => new TextEncoder().encode(s);
const codes = (s: string | Uint8Array) => scanMemo(typeof s === "string" ? enc(s) : s).map((f) => f.code);
const BECH = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const fakeKey = (hrp: string, n = 120) => hrp + "1" + Array.from({ length: n }, (_, i) => BECH[(i * 7) % 32]).join("");

// BIP-39 public test mnemonic (all-zero entropy). Not anyone's wallet.
const TEST_MNEMONIC = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

test("ordinary memos pass", () => {
  assert.deepEqual(codes("Order #1042: 2x flat white. Thanks!"), []);
  assert.deepEqual(codes("Спасибо за кофе ☕"), []);
  assert.deepEqual(codes(""), []);
  assert.ok(longestMnemonicRun("I will order a coffee and a cake at the shop") < 12);
});

test("seed phrases are caught, including when split by punctuation or invisible chars", () => {
  assert.ok(codes(TEST_MNEMONIC).includes("seed_phrase"));
  assert.ok(codes("backup: " + TEST_MNEMONIC.split(" ").join(", ")).includes("seed_phrase"));
  const sneaky = TEST_MNEMONIC.split(" ").join("\u200b ");
  const c = codes(sneaky);
  assert.ok(c.includes("seed_phrase") && c.includes("hidden_chars"));
});

test("keys and tokens are caught", () => {
  assert.ok(codes(fakeKey("uviewtest")).includes("viewing_key"));
  assert.ok(codes(fakeKey("uivktest")).includes("viewing_key"));
  assert.ok(codes(fakeKey("zxviewtestsapling")).includes("viewing_key"));
  assert.ok(codes(fakeKey("secret-extended-key-test")).includes("spending_key"));
  assert.ok(codes("key=" + "ab".repeat(32)).includes("private_key"));
  assert.ok(codes("-----BEGIN EC PRIVATE KEY-----").includes("private_key"));
  assert.ok(codes("sk-ant-" + "x".repeat(40)).includes("api_key"));
  assert.ok(codes("AKIA" + "ABCDEFGHIJKLMNOP").includes("api_key"));
  assert.ok(codes("ghp_" + "a".repeat(36)).includes("api_key"));
});

test("binary memos cannot be inspected and are flagged; the empty-memo marker is fine", () => {
  assert.deepEqual(codes(new Uint8Array([0xff, 1, 2, 3])), ["binary_memo"]);
  assert.deepEqual(codes(new Uint8Array([0xf6, 0, 0])), []);
  assert.deepEqual(codes(new Uint8Array([0xc3, 0x28])), ["binary_memo"]); // invalid UTF-8
});

test("owner deny patterns", () => {
  const f = scanMemo(enc("my home address is 12 Abay ave"), [/home address/i]);
  assert.equal(f[0].code, "owner_pattern");
});

test("a fragment of a seed phrase, an encoded seed phrase and control characters are caught", () => {
  const enc = (t: string) => new TextEncoder().encode(t);
  const seed = "abandon ".repeat(11) + "about";
  const codesOf = (t: string) => scanMemo(enc(t)).map((f) => f.code);
  assert.ok(codesOf("ref: legal winner thank year wave sausage").includes("seed_phrase")); // 6 of 12 words
  assert.ok(codesOf(`ref ${Buffer.from(seed).toString("base64")}`).includes("seed_phrase"));
  assert.ok(codesOf(`ref ${Buffer.from(seed).toString("base64url")}`).includes("seed_phrase"));
  assert.ok(codesOf(`ref ${Buffer.from(seed).toString("hex")}`).includes("seed_phrase"));
  assert.ok(codesOf(`latte\u0000${seed}`).includes("hidden_chars"));
  assert.deepEqual(codesOf("latte, table 7"), []);
  assert.deepEqual(codesOf("Thanks for the coffee and the cake, see you on Monday at about nine"), []);
});
