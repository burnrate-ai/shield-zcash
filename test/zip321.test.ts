import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseZip321, serializeZip321, parseAmount, formatZec, memoText, Zip321Error } from "../src/zip321.js";

const fx = JSON.parse(readFileSync("test/fixtures/testnet.json", "utf8"));
const SAP = fx.zip321SaplingExample;
const T = fx.zip321TransparentExample;

test("ZIP 321 valid examples from the spec", () => {
  const one = parseZip321(
    `zcash:${SAP}?amount=1&memo=VGhpcyBpcyBhIHNpbXBsZSBtZW1vLg&message=Thank%20you%20for%20your%20purchase`,
  );
  assert.equal(one.length, 1);
  assert.equal(one[0].amount, 100_000_000n);
  assert.equal(memoText(one[0].memo), "This is a simple memo.");
  assert.equal(one[0].message, "Thank you for your purchase");

  const two = parseZip321(
    `zcash:?address=${T}&amount=123.456&address.1=${SAP}&amount.1=0.789&memo.1=VGhpcyBpcyBhIHVuaWNvZGUgbWVtbyDinKjwn6aE8J-PhvCfjok`,
  );
  assert.equal(two.length, 2);
  assert.equal(two[0].amount, 12_345_600_000n);
  assert.equal(two[1].amount, 78_900_000n);
  assert.equal(memoText(two[1].memo), "This is a unicode memo ✨🦄🏆🎉");
});

test("ZIP 321 invalid examples from the spec are rejected", () => {
  const bad = [
    `zcash:?amount=3491405.05201255&address.1=${SAP}&amount.1=5740296.87793245`,
    `zcash:?address=${T}&amount=1&amount.1=2&address.2=${SAP}`,
    `zcash:?address.0=${SAP}&amount.0=2`,
    `zcash:?amount=1.234&amount=2.345&address=${T}`,
    `zcash:?amount.1=1.234&amount.1=2.345&address.1=${T}`,
    `zcash:${T}?amount=1%30`,
    `zcash:${T}?%61mount=1`,
    `zcash:%74mEZhbWHTpdKMw5it8YDspUXSMGQyFwovpU?amount=1`,
    `zcash://${T}?amount=1`,
    `zcash:?address=${SAP}&amount=5&req-asset=not@valid!chars`,
  ];
  for (const u of bad) assert.throws(() => parseZip321(u), Zip321Error, u);
});

test("Shield's stricter rules (fail closed)", () => {
  const cases: [string, RegExp][] = [
    [`zcash:${SAP}`, /no amount/],
    [`zcash:${T}?amount=1&memo=aGk`, /memo is not allowed for a transparent/],
    [`zcash:${SAP}?amount=1&memo=aGk=`, /base64url/],
    [`zcash:${SAP}?amount=1&memo=a+k`, /base64url/],
    [`zcash:${SAP}?amount=1.123456789`, /invalid amount/],
    [`zcash:${SAP}?amount=-1`, /invalid amount/],
    [`zcash:${SAP}?amount=21000000.00000001`, /MAX_MONEY/],
    [`zcash:${SAP}?amount=1&&label=x`, /empty parameter/],
    [`zcash:${SAP}?amount=1 `, /whitespace/],
    [`zcash:${SAP}?amount=1&address=${T}`, /duplicate/],
    [`zcash:?address=${SAP}&amount=1&address.1=${SAP}&amount.1=1`, /appears twice/],
    [`zcash:${SAP}?amount=1&req-future=1`, /unsupported required/],
    [`bitcoin:${SAP}?amount=1`, /not a "zcash:"/],
    [`zcash:${SAP}?amount=1&memo=${"A".repeat(700)}`, /512/],
    [`zcash:${SAP}?amount=1&label=<script>`, /not allowed/],
  ];
  for (const [u, re] of cases) assert.throws(() => parseZip321(u), re, u);
  assert.throws(() => parseZip321(`zcash:${SAP}?amount=1`, { network: "main" }), /expected mainnet/);
  const many = Array.from({ length: 11 }, (_, i) => `address.${i + 1}=${SAP}&amount.${i + 1}=1`).join("&");
  assert.throws(() => parseZip321(`zcash:?${many}`), /too many payments/);
  // unknown optional params are ignored, as the spec requires
  assert.equal(parseZip321(`zcash:${SAP}?amount=1&foo=bar&baz`).length, 1);
});

test("canonical serialization round-trips", () => {
  const src = `zcash:?address=${SAP}&amount=0.5&memo=aGVsbG8&address.3=${T}&amount.3=0.00000001&label.3=x`;
  const p = parseZip321(src);
  const canon = serializeZip321(p);
  assert.equal(canon, `zcash:?address=${SAP}&amount=0.5&memo=aGVsbG8&address.1=${T}&amount.1=0.00000001`);
  const again = parseZip321(canon);
  assert.deepEqual(again.map((x) => [x.address.encoded, x.amount]), p.map((x) => [x.address.encoded, x.amount]));
  assert.equal(serializeZip321([p[0]]), `zcash:${SAP}?amount=0.5&memo=aGVsbG8`);
});

test("amount helpers", () => {
  assert.equal(parseAmount("0.00000001"), 1n);
  assert.equal(formatZec(100_000_000n), "1");
  assert.equal(formatZec(150_000n), "0.0015");
});
