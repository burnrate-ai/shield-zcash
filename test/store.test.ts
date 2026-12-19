import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendLog, verifyLog, loadState, saveState } from "../src/store.js";
import { Shield } from "../src/shield.js";

const fx = JSON.parse(readFileSync("test/fixtures/testnet.json", "utf8"));
const policy = JSON.parse(readFileSync("policy/demo.policy.json", "utf8"));

test("decision log is hash-chained and tamper-evident", () => {
  const dir = mkdtempSync(join(tmpdir(), "shield-"));
  const log = join(dir, "d.jsonl");
  appendLog(log, { event: "decision", allow: false, codes: ["velocity"] });
  appendLog(log, { event: "decision", allow: true });
  appendLog(log, { event: "executed", txid: "ab".repeat(32) });
  assert.deepEqual(verifyLog(log), { ok: true, entries: 3 });
  const lines = readFileSync(log, "utf8").trim().split("\n");
  writeFileSync(log, [lines[0], lines[1].replace('"allow":true', '"allow":false'), lines[2]].join("\n") + "\n");
  assert.equal(verifyLog(log).ok, false);
  writeFileSync(log, [lines[0], lines[2]].join("\n") + "\n"); // deleting a line breaks the chain
  assert.match(verifyLog(log).error!, /chain broken/);
});

test("Shield.check persists state across instances and never logs full addresses or memos", () => {
  const dir = mkdtempSync(join(tmpdir(), "shield-"));
  const mk = () => new Shield({ policy, dataDir: dir, sessionId: "s1" });
  const memo = Buffer.from("table 7").toString("base64url");
  assert.equal(mk().check({ request: `zcash:${fx.shopWallet}?amount=0.006&memo=${memo}`, origin: "agent" }).allow, true);
  const d = mk().check({ request: `zcash:${fx.shopWallet}?amount=0.006`, origin: "agent" });
  assert.ok(d.reasons.some((r) => r.code === "split_payment"));
  const raw = readFileSync(join(dir, "decisions.jsonl"), "utf8");
  assert.ok(!raw.includes(fx.shopWallet));
  assert.ok(!raw.includes("table 7") && !raw.includes(memo));
  assert.equal(verifyLog(join(dir, "decisions.jsonl")).ok, true);
  assert.equal(loadState(join(dir, "state-s1.json"), "s1").spent, "600000");
  // a different session id starts fresh
  saveState(join(dir, "state-s1.json"), loadState(join(dir, "state-s1.json"), "s1"));
  assert.equal(loadState(join(dir, "state-s1.json"), "other").spent, "0");
});
