#!/usr/bin/env node
// shield-zcash CLI.
//
//   shield-zcash check   --policy policy/demo.policy.json --origin agent "zcash:...?amount=0.001"
//   shield-zcash pay     --policy policy/demo.policy.json --origin owner "zcash:...?amount=0.001"
//   shield-zcash address <address>
//   shield-zcash log verify | log show
//   shield-zcash wallet sync | balance | address
//
// Exit codes: 0 allowed/ok, 2 denied, 1 error.

import { Shield } from "./shield.js";
import { DevtoolWallet, explorerUrl } from "./wallet.js";
import { parseAddress, destinationPool, AddressError } from "./address.js";
import { verifyLog } from "./store.js";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { Decision } from "./policy.js";

export function walletFromEnv(extra: { tamperRecipient?: string } = {}): DevtoolWallet {
  const bin = process.env.ZCASH_DEVTOOL_BIN;
  return new DevtoolWallet({
    walletRoot: process.env.SHIELD_WALLET_ROOT ?? ".wallet",
    wallet: process.env.SHIELD_WALLET ?? "agent",
    identity: process.env.SHIELD_IDENTITY ?? "agent-identity.txt",
    mode: bin ? "native" : "docker",
    bin,
    image: process.env.SHIELD_DEVTOOL_IMAGE,
    server: process.env.SHIELD_LIGHTWALLETD,
    ...extra,
  });
}

export const G = (s: string) => `\x1b[32m${s}\x1b[0m`;
export const R = (s: string) => `\x1b[31m${s}\x1b[0m`;
export const D = (s: string) => `\x1b[2m${s}\x1b[0m`;

export function printDecision(d: Decision): void {
  console.log(d.allow ? G("ALLOW") : R("DENY"));
  for (const p of d.payments) {
    console.log(D(`  payment ${p.index}: ${p.amount} ZEC -> ${p.recipientName ?? "unknown"} ${p.recipient} [${p.pool}]${p.hasMemo ? " +memo" : ""}`));
  }
  for (const r of d.reasons) console.log(R(`  x ${r.code}`) + `  ${r.message}`);
}

async function main(argv: string[]) {
  const flag = (name: string, def?: string): string | undefined => {
    const i = argv.indexOf(`--${name}`);
    if (i < 0) return def;
    const v = argv[i + 1];
    argv.splice(i, 2);
    return v;
  };
  const cmd = argv.shift();
  const policyPath = flag("policy", "policy/demo.policy.json")!;
  const origin = flag("origin");
  const dataDir = flag("data", ".shield")!;
  const session = flag("session", "default")!;

  switch (cmd) {
    case "check":
    case "pay": {
      const request = argv[0];
      if (!request) throw new Error(`usage: shield-zcash ${cmd} [--policy p.json] [--origin owner|agent|web|...] "zcash:..."`);
      const wallet = cmd === "pay" ? walletFromEnv() : undefined;
      const shield = Shield.fromFile(policyPath, { dataDir, sessionId: session, wallet });
      // The origin comes from the host (the --origin flag), never from the request body.
      const proposal = request.trim().startsWith("{") ? { ...JSON.parse(request), origin } : { request, origin };
      if (cmd === "check") {
        const d = shield.check(proposal, { commit: false });
        printDecision(d);
        if (d.allow) console.log(D(`  canonical request for the wallet: ${d.canonicalRequest}`));
        process.exit(d.allow ? 0 : 2);
      }
      const r = shield.pay(proposal);
      printDecision(r.decision);
      if (!r.decision.allow) {
        console.log(D("  nothing was built, signed or broadcast"));
        process.exit(2);
      }
      if (r.executed) {
        console.log(G(`  broadcast txid ${r.txid}`) + (r.pcztVerified ? D("  (PCZT verified before signing)") : ""));
        console.log(D(`  ${explorerUrl(r.txid!)}`));
        return;
      }
      console.log(R(`  not sent: ${r.error}`));
      process.exit(1);
    }
    case "address": {
      const a = parseAddress(argv[0] ?? "");
      console.log(`${a.kind} address on ${a.network}net; a wallet pays it via: ${destinationPool(a)}`);
      for (const r of a.receivers) console.log(`  - ${r.type} (typecode ${r.typecode}): ${r.data}`);
      return;
    }
    case "log": {
      const path = join(dataDir, "decisions.jsonl");
      if (argv[0] === "verify") {
        const v = verifyLog(path);
        console.log(v.ok ? G(`log OK: ${v.entries} entries, hash chain intact`) : R(`log TAMPERED: ${v.error}`));
        process.exit(v.ok ? 0 : 2);
      }
      if (!existsSync(path)) return console.log("(empty)");
      for (const line of readFileSync(path, "utf8").trim().split("\n")) {
        const e = JSON.parse(line);
        const what = e.event === "decision" ? (e.allow ? G("ALLOW") : R("DENY ")) : e.event;
        console.log(`${e.t}  ${what}  ${e.origin ?? ""} ${(e.codes ?? []).join(",")} ${e.txid ?? ""}`.trimEnd());
      }
      return;
    }
    case "wallet": {
      const w = walletFromEnv();
      const sub = argv[0];
      if (sub === "sync") console.log(w.sync().split("\n").slice(-2).join("\n") || "synced");
      else if (sub === "balance") console.log(w.balance().split("\n").filter((l) => /^\s*(Height|Balance):|Spendable:/.test(l)).join("\n"));
      else if (sub === "address") console.log(w.address());
      else throw new Error("usage: shield-zcash wallet sync|balance|address");
      return;
    }
    default:
      console.log("usage: shield-zcash check|pay|address|log|wallet  (see README)");
      process.exit(cmd ? 1 : 0);
  }
}

const isMain = !!process.argv[1] && /cli\.(ts|js)$/.test(process.argv[1]);
if (isMain) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(R(e instanceof AddressError ? `invalid address: ${e.message}` : String(e?.message ?? e)));
    process.exit(1);
  });
}
