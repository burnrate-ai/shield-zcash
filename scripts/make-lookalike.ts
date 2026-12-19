// Brute-forces a testnet Unified Address whose first 4 data characters match a
// target address: the cheap "address poisoning" trick (people check the start
// and the end). Receivers are random bytes — nobody holds keys for them, so any
// funds sent there would be burned. Used only to build demo/test fixtures.
import { randomBytes } from "node:crypto";
import { encodeUnified } from "../src/address.js";

const target = process.argv[2];
if (!target) throw new Error("usage: tsx scripts/make-lookalike.ts <utest1...>");
const want = target.slice(6, 10);
for (let i = 1; ; i++) {
  const ua = encodeUnified("test", [
    { typecode: 2, data: randomBytes(43) },
    { typecode: 3, data: randomBytes(43) },
  ]);
  if (ua.slice(6, 10) === want) {
    console.log(ua);
    console.error(`found after ${i} tries`);
    break;
  }
}
