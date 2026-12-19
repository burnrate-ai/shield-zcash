// Live testnet integration test. Skipped unless SHIELD_LIVE=1 and a funded wallet exists in .wallet/
// (see README "Running"). It sends one real 0.0001 TAZ payment to the demo shop and checks that a
// denied proposal never reaches the wallet.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Shield } from "../../src/shield.js";
import { walletFromEnv } from "../../src/cli.js";

const live = process.env.SHIELD_LIVE === "1" && existsSync(join(process.env.SHIELD_WALLET_ROOT ?? ".wallet", process.env.SHIELD_WALLET ?? "agent"));
const fx = JSON.parse(readFileSync("test/fixtures/testnet.json", "utf8"));
const policy = JSON.parse(readFileSync("policy/demo.policy.json", "utf8"));

test("testnet: allowed payment is built, PCZT-verified, signed and broadcast; denied one never is", { skip: !live && "set SHIELD_LIVE=1 with a funded .wallet/agent to run" }, () => {
  const wallet = walletFromEnv();
  wallet.sync();
  const shield = new Shield({ policy, wallet, dataDir: mkdtempSync(join(tmpdir(), "shield-live-")) });
  const denied = shield.pay({ request: `zcash:${fx.lookalikeShop}?amount=0.0001`, origin: "agent" });
  assert.equal(denied.executed, false);
  assert.equal(denied.decision.allow, false);
  const ok = shield.pay({ request: `zcash:${fx.shopWallet}?amount=0.0001`, origin: "owner" });
  assert.equal(ok.executed, true, ok.error);
  assert.match(ok.txid!, /^[0-9a-f]{64}$/);
  assert.equal(ok.pcztVerified, true);
  console.log(`txid ${ok.txid}`);
});
