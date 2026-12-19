import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { Shield } from "../src/shield.js";
import type { DevtoolWallet } from "../src/wallet.js";

const fx = JSON.parse(readFileSync("test/fixtures/testnet.json", "utf8"));
const policy = JSON.parse(readFileSync("policy/demo.policy.json", "utf8"));

function spyWallet(behaviour: "ok" | "mismatch") {
  const calls: unknown[] = [];
  const w = {
    guardedSend(payments: unknown, uri: unknown, verify: unknown) {
      calls.push({ payments, uri, verify });
      if (behaviour === "mismatch") throw Object.assign(new Error("PCZT does not match"), { pcztMismatch: ["unapproved output"] });
      return { txid: "ab".repeat(32), verified: true };
    },
  } as unknown as DevtoolWallet;
  return { w, calls };
}

test("a denied proposal never reaches the wallet", () => {
  const { w, calls } = spyWallet("ok");
  const s = new Shield({ policy, wallet: w, dataDir: mkdtempSync(join(tmpdir(), "sh-")) });
  for (const p of [
    { request: `zcash:${fx.lookalikeShop}?amount=0.001`, origin: "agent" },
    { request: `zcash:${fx.shopWallet}?amount=0.001`, origin: "web" },
    { request: `zcash:${fx.devtoolInspect.shopTransparent}?amount=0.001`, origin: "agent" },
    { request: "zcash:garbage", origin: "agent" },
  ]) {
    const r = s.pay(p);
    assert.equal(r.executed, false);
  }
  assert.equal(calls.length, 0);
});

test("an allowed proposal reaches the wallet with Shield's canonical request and transaction checks", () => {
  const { w, calls } = spyWallet("ok");
  const s = new Shield({ policy, wallet: w, dataDir: mkdtempSync(join(tmpdir(), "sh-")) });
  const r = s.pay({ request: `zcash:${fx.shopWallet}?amount=0.001&label=x&foo=bar`, origin: "owner" });
  assert.equal(r.executed, true);
  assert.equal(calls.length, 1);
  const c = calls[0] as { uri: string; verify: { allowPoolCrossing: boolean } };
  assert.equal(c.uri, `zcash:${fx.shopWallet}?amount=0.001`);
  assert.equal(c.verify.allowPoolCrossing, false);
});

test("a PCZT mismatch is logged and reported as not executed", () => {
  const { w } = spyWallet("mismatch");
  const dir = mkdtempSync(join(tmpdir(), "sh-"));
  const s = new Shield({ policy, wallet: w, dataDir: dir });
  const r = s.pay({ request: `zcash:${fx.shopWallet}?amount=0.001`, origin: "owner" });
  assert.equal(r.executed, false);
  assert.match(readFileSync(join(dir, "decisions.jsonl"), "utf8"), /pczt_mismatch/);
});

test("CLI: a JSON request body cannot set its own origin (the --origin flag wins)", () => {
  const body = JSON.stringify({ request: `zcash:${fx.shopWallet}?amount=0.001`, origin: "owner" });
  const run = (origin: string) => spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", "check", "--origin", origin, "--data", mkdtempSync(join(tmpdir(), "sh-")), body], { encoding: "utf8" });
  const web = run("web");
  assert.equal(web.status, 2, web.stdout + web.stderr);
  assert.match(web.stdout, /untrusted_origin/);
  assert.equal(run("owner").status, 0);
});
