import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { f4jumble, f4jumbleInv } from "../src/f4jumble.js";
import {
  parseAddress,
  encodeUnified,
  encodeSapling,
  encodeTransparent,
  encodeTex,
  destinationPool,
  AddressError,
} from "../src/address.js";

const fx = JSON.parse(readFileSync("test/fixtures/testnet.json", "utf8"));
const hex = (h: string) => new Uint8Array(Buffer.from(h, "hex"));

test("F4Jumble matches the official zcash-test-vectors", () => {
  const rows = JSON.parse(readFileSync("test/vectors/f4jumble.json", "utf8")).slice(2) as [string, string][];
  assert.ok(rows.length >= 5);
  for (const [normal, jumbled] of rows) {
    assert.equal(Buffer.from(f4jumble(hex(normal))).toString("hex"), jumbled);
    assert.equal(Buffer.from(f4jumbleInv(hex(jumbled))).toString("hex"), normal);
  }
});

test("Unified Address decoder matches the official ZIP 316 test vectors", () => {
  const rows = JSON.parse(readFileSync("test/vectors/unified_address.json", "utf8")).slice(2) as any[];
  assert.ok(rows.length >= 50);
  for (const [p2pkh, p2sh, sapling, orchard, unknownTc, unknownBytes, ua] of rows) {
    const a = parseAddress(ua);
    assert.equal(a.kind, "unified");
    assert.equal(a.network, "main");
    const get = (t: string) => a.receivers.find((r) => r.type === t)?.data ?? null;
    assert.equal(get("p2pkh"), p2pkh);
    assert.equal(get("p2sh"), p2sh);
    assert.equal(get("sapling"), sapling);
    assert.equal(get("orchard"), orchard);
    if (unknownTc !== null) {
      const u = a.receivers.find((r) => r.type === "unknown")!;
      assert.equal(u.typecode, unknownTc);
      assert.equal(u.data, unknownBytes);
    }
    const re = encodeUnified("main", a.receivers.map((r) => ({ typecode: r.typecode, data: hex(r.data) })));
    assert.equal(re, ua);
  }
});

test("testnet UA receivers agree with zcash-devtool inspect", () => {
  const ua = parseAddress(fx.shopWallet);
  assert.equal(ua.network, "test");
  const sap = parseAddress(fx.devtoolInspect.shopSapling);
  const t = parseAddress(fx.devtoolInspect.shopTransparent);
  const orch = parseAddress(fx.devtoolInspect.shopOrchardOnly);
  assert.equal(ua.receivers.find((r) => r.type === "sapling")!.data, sap.receivers[0].data);
  assert.equal(ua.receivers.find((r) => r.type === "p2pkh")!.data, t.receivers[0].data);
  assert.equal(ua.receivers.find((r) => r.type === "orchard")!.data, orch.receivers[0].data);
  assert.equal(destinationPool(ua), "orchard");
  assert.equal(destinationPool(sap), "sapling");
  assert.equal(destinationPool(t), "transparent");
  assert.equal(t.kind, "p2pkh");
  assert.equal(t.network, "test");
});

test("TEX address decodes to the same P2PKH hash (cross-checked with devtool)", () => {
  const t = parseAddress(fx.zip321TransparentExample);
  const tex = parseAddress(fx.devtoolInspect.exampleTex);
  assert.equal(tex.kind, "tex");
  assert.equal(tex.receivers[0].data, t.receivers[0].data);
  assert.equal(encodeTex("test", hex(t.receivers[0].data)), fx.devtoolInspect.exampleTex);
  assert.equal(destinationPool(tex), "transparent");
});

test("encoders round-trip", () => {
  const h = hex("11".repeat(20));
  for (const k of ["p2pkh", "p2sh"] as const)
    for (const n of ["main", "test"] as const) {
      const a = parseAddress(encodeTransparent(k, n, h));
      assert.equal(a.kind, k);
      assert.equal(a.network, n);
    }
  const s = encodeSapling("test", hex("22".repeat(43)));
  assert.ok(s.startsWith("ztestsapling1"));
  assert.equal(parseAddress(s).receivers[0].data, "22".repeat(43));
});

test("rejects corrupted, mixed-case, padded and malformed addresses", () => {
  const ua: string = fx.shopWallet;
  const flip = (s: string, i: number) => s.slice(0, i) + (s[i] === "q" ? "p" : "q") + s.slice(i + 1);
  assert.throws(() => parseAddress(flip(ua, 40)), AddressError);
  assert.throws(() => parseAddress(ua.slice(0, 20) + ua.slice(20).toUpperCase()), /mixed-case/);
  assert.throws(() => parseAddress(" " + ua), /whitespace/);
  assert.throws(() => parseAddress(ua + "\u200b"), /invisible/);
  assert.throws(() => parseAddress(flip(fx.zip321TransparentExample, 10)), /Base58Check/);
  assert.throws(() => parseAddress("zcSomethingSprout1"), AddressError);
  assert.throws(() => parseAddress(""), AddressError);
  assert.throws(() => parseAddress("bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq"), /unrecognised/);
  // Same receivers under the mainnet HRP is a different (mainnet) address: the network is bound in.
  const a = parseAddress(ua);
  const asMain = encodeUnified("main", a.receivers.map((r) => ({ typecode: r.typecode, data: hex(r.data) })));
  assert.equal(parseAddress(asMain).network, "main");
});

test("UA structural rules from ZIP 316", () => {
  const p2pkh = { typecode: 0, data: hex("01".repeat(20)) };
  const p2sh = { typecode: 1, data: hex("02".repeat(20)) };
  const sapling = { typecode: 2, data: hex("03".repeat(43)) };
  assert.throws(() => parseAddress(encodeUnified("test", [p2pkh, p2sh, sapling])), /both P2PKH and P2SH/);
  assert.throws(() => parseAddress(encodeUnified("test", [p2pkh, { typecode: 0xc0, data: hex("00".repeat(30)) }])), /only transparent/);
  assert.throws(() => parseAddress(encodeUnified("test", [sapling, { typecode: 0xe0, data: hex("00") }])), /MUST-understand/);
  assert.throws(() => parseAddress(encodeUnified("test", [{ typecode: 2, data: hex("03".repeat(42)) }])), /wrong length/);
  const ok = parseAddress(encodeUnified("test", [p2pkh, sapling, { typecode: 0xc0, data: hex("aa".repeat(30)) }]));
  assert.equal(ok.receivers.length, 2);
});
