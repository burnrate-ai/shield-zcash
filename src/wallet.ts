// Executor: drives a REAL Zcash wallet (zcash-devtool, built on librustzcash)
// on testnet. Shield owns the only path to the signing key in the demo: the
// agent never calls the wallet directly, it calls `guardedPay`, and a denied
// proposal never reaches `pczt sign`.
//
// Flow for an allowed request (one or several recipients):
//   pczt create --request <canonical ZIP 321>  ->  pczt facts  ->  Shield verifies recipients, amounts, memos,
//   change, fee, expiry, pools  ->  pczt prove  ->  pczt sign  ->  pczt facts (same txid?)  ->  pczt send

import { spawnSync } from "node:child_process";
import { mkdirSync, existsSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import type { Payment } from "./zip321.js";
import { verifyFacts, type FactsOptions, type FactsResult } from "./facts.js";

export interface WalletConfig {
  /** Host directory that holds the wallet dir and the age identity file. */
  walletRoot: string;
  /** Wallet directory name inside walletRoot. */
  wallet: string;
  /** Identity file name inside walletRoot. */
  identity: string;
  /** "docker" (default) runs the pinned image; "native" runs `bin`. */
  mode?: "docker" | "native";
  image?: string;
  bin?: string;
  /**
   * DEMO ONLY: simulate a compromised wallet plugin that builds the PCZT to a different
   * recipient than the one Shield approved. Used to show the PCZT check refusing to sign.
   */
  tamperRecipient?: string;
  /** lightwalletd server alias/URL passed to -s (default: devtool's own default, zec.rocks testnet). */
  server?: string;
  account?: number;
  maxFeeZat?: bigint;
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export class DevtoolWallet {
  constructor(readonly cfg: WalletConfig) {}

  private inside(p: string): string {
    return this.cfg.mode === "native" ? join(resolve(this.cfg.walletRoot), p) : `/wallet/${p}`;
  }

  run(args: string[], opts: { timeoutMs?: number } = {}): RunResult {
    const mode = this.cfg.mode ?? "docker";
    let cmd: string, full: string[];
    if (mode === "docker") {
      cmd = "docker";
      full = ["run", "--rm", "-v", `${resolve(this.cfg.walletRoot)}:/wallet`, this.cfg.image ?? "shield-zcash/devtool:8bb1378-shield2", ...args];
    } else {
      cmd = this.cfg.bin ?? "zcash-devtool";
      full = args;
    }
    const r = spawnSync(cmd, full, {
      encoding: "utf8",
      timeout: opts.timeoutMs ?? 15 * 60_000,
      env: { ...process.env, MSYS_NO_PATHCONV: "1", RUST_LOG: process.env.RUST_LOG ?? "warn" },
      maxBuffer: 64 * 1024 * 1024,
    });
    return { code: r.status ?? -1, stdout: r.stdout ?? "", stderr: (r.stderr ?? "") + (r.error ? String(r.error) : "") };
  }

  private w(...rest: string[]): string[] {
    return ["wallet", "-w", this.inside(this.cfg.wallet), ...rest];
  }
  private p(...rest: string[]): string[] {
    return ["pczt", "-w", this.inside(this.cfg.wallet), ...rest];
  }
  private srv(): string[] {
    return this.cfg.server ? ["-s", this.cfg.server] : [];
  }

  private must(r: RunResult, what: string): string {
    if (r.code !== 0) throw new Error(`${what} failed (exit ${r.code}): ${(r.stderr || r.stdout).trim().split("\n").slice(-3).join(" | ")}`);
    return r.stdout;
  }

  sync(): string {
    return this.must(this.run(this.w("sync", ...this.srv())), "sync");
  }

  balance(): string {
    return this.must(this.run(this.w("balance")), "balance");
  }

  address(): string {
    const out = this.must(this.run(this.w("list-addresses")), "list-addresses");
    const m = /Default Address: (\S+)/.exec(out);
    if (!m) throw new Error("could not read wallet address");
    return m[1];
  }

  /** Ask the wallet for the key-checked description of a PCZT (`pczt facts`, see docker/patches). */
  facts(pcztPath: string): unknown {
    const out = this.must(this.run(this.p("facts", "--input", this.inside(pcztPath))), "pczt facts");
    return JSON.parse(out);
  }

  /**
   * Build, verify, prove, sign and broadcast. Only called by Shield after an
   * allow decision. Returns the txid, or throws (nothing broadcast) if the
   * built transaction does not match what was approved.
   *
   * The wallet is given Shield's canonical ZIP 321 request (one or several payments),
   * never the agent's original string.
   */
  guardedSend(payments: Payment[], canonicalUri: string, verify: Partial<FactsOptions> = {}): { txid: string; facts?: FactsResult; verified: boolean } {
    const tmpDir = join(resolve(this.cfg.walletRoot), "tmp");
    mkdirSync(tmpDir, { recursive: true });
    const id = randomUUID();
    const f = (s: string) => `tmp/${id}.${s}.pczt`;
    try {
      const create = this.cfg.tamperRecipient
        ? ["create", "--address", this.cfg.tamperRecipient, "--value", payments[0].amount.toString()]
        : ["create", "--request", canonicalUri];
      this.must(this.run(this.p(...create, "--output", this.inside(f("created")))), "pczt create");

      const result = verifyFacts(this.facts(f("created")), payments, { network: "test", maxFeeZat: this.cfg.maxFeeZat ?? 100_000n, ...verify });
      if (result.problems.length) {
        const err = new Error(`PCZT does not match the approved payment: ${result.problems.join("; ")}`);
        (err as Error & { pcztMismatch?: string[] }).pcztMismatch = result.problems;
        throw err;
      }
      this.must(this.run(this.p("prove", "-i", this.inside(this.cfg.identity), this.inside(f("created")), "--output", this.inside(f("proven")))), "pczt prove");
      this.must(this.run(this.p("sign", "-i", this.inside(this.cfg.identity), this.inside(f("proven")), "--output", this.inside(f("signed")))), "pczt sign");
      // The txid commits to every effect of the transaction (ZIP 244). What comes back from
      // proving and signing must still be the transaction Shield verified.
      const signed = this.facts(f("signed")) as { txid?: unknown };
      if (signed.txid !== result.txid) {
        const err = new Error("the signed PCZT is not the transaction Shield verified (txid changed between verification and signing)");
        (err as Error & { pcztMismatch?: string[] }).pcztMismatch = ["txid changed after verification"];
        throw err;
      }
      this.must(this.run(this.p("send", ...this.srv(), this.inside(f("signed")))), "pczt send");
      return { txid: result.txid!, facts: result, verified: true };
    } finally {
      for (const s of ["created", "proven", "signed"]) {
        const path = join(resolve(this.cfg.walletRoot), f(s));
        if (existsSync(path)) rmSync(path);
      }
    }
  }
}

/** One shielded output this wallet received, as decrypted by its own viewing key (`wallet list-tx`). */
export interface ReceivedOutput {
  txid: string;
  /** Output index inside the transaction (`Output N` in list-tx); txid + index identifies one note. */
  index?: number;
  minedHeight: number | null;
  valueZat: bigint;
  to?: string;
  memo?: string;
}

const zatOf = (s: string): bigint => {
  const [i, f = ""] = s.trim().split(".");
  return BigInt(i) * 100_000_000n + BigInt((f + "00000000").slice(0, 8));
};

/** Parse the text output of `zcash-devtool wallet list-tx` into the outputs the wallet RECEIVED. */
export function parseReceived(out: string): ReceivedOutput[] {
  const res: ReceivedOutput[] = [];
  let txid = "";
  let mined: number | null = null;
  let cur: Partial<ReceivedOutput> & { received?: boolean } = {};
  const flush = () => {
    if (txid && cur.received && cur.valueZat !== undefined) res.push({ txid, index: cur.index, minedHeight: mined, valueZat: cur.valueZat, to: cur.to, memo: cur.memo });
    cur = {};
  };
  for (const line of out.split(/\r?\n/)) {
    const t = line.trim();
    if (/^[0-9a-f]{64}$/.test(t)) {
      flush();
      txid = t;
      mined = null;
      continue;
    }
    let m: RegExpExecArray | null;
    if ((m = /^Mined: (\d+)/.exec(t))) mined = Number(m[1]);
    else if ((m = /^Output (\d+)/.exec(t))) {
      flush();
      cur.index = Number(m[1]);
    } else if ((m = /^Value:\s+([0-9.]+)/.exec(t))) cur.valueZat = zatOf(m[1]);
    else if (/^Received by account:/.test(t)) cur.received = true;
    else if ((m = /^To: (\S+)/.exec(t))) cur.to = m[1];
    else if ((m = /^Memo: Memo::Text\("(.*)"\)$/.exec(t))) cur.memo = m[1].replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  flush();
  return res;
}

/** Wallet operations used by the paid-service demo (customer side and service side). Not part of Shield's guarded path. */
export class ServiceWallet extends DevtoolWallet {
  private dir(p: string): string {
    return this.cfg.mode === "native" ? join(resolve(this.cfg.walletRoot), p) : `/wallet/${p}`;
  }

  /** Fetch full transactions for what `sync` found (compact blocks carry no memos; this decrypts them). */
  enhance(): void {
    const r = this.run(["wallet", "-w", this.dir(this.cfg.wallet), "enhance", ...(this.cfg.server ? ["-s", this.cfg.server] : [])]);
    if (r.code !== 0) throw new Error(`enhance failed (exit ${r.code})`);
  }

  /** Shielded outputs this wallet has received (after `sync`), decrypted with its own viewing key. */
  received(): ReceivedOutput[] {
    const r = this.run(["wallet", "-w", this.dir(this.cfg.wallet), "list-tx"]);
    if (r.code !== 0) throw new Error(`list-tx failed (exit ${r.code})`);
    return parseReceived(r.stdout);
  }

  /** The CUSTOMER's own wallet paying a ZIP 321 request (an ordinary wallet payment, no agent involved). */
  payRequest(uri: string): string {
    const r = this.run(["wallet", "-w", this.dir(this.cfg.wallet), "pay", "-i", this.dir(this.cfg.identity), "--payment-uri", uri, "--disable-confirmation", ...(this.cfg.server ? ["-s", this.cfg.server] : [])]);
    if (r.code !== 0) throw new Error(`customer payment failed (exit ${r.code}): ${(r.stderr || r.stdout).trim().split("\n").slice(-2).join(" | ")}`);
    const lines = r.stdout.trim().split(/\r?\n/);
    return extractTxid(lines[lines.length - 1]);
  }
}

export function extractTxid(out: string): string {
  const m = /\b([0-9a-f]{64})\b/.exec(out);
  if (!m) throw new Error(`could not find a txid in wallet output: ${out.slice(0, 200)}`);
  return m[1];
}

export const explorerUrl = (txid: string) => `https://testnet.zcashexplorer.app/transactions/${txid}`;
