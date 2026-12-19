// Executor: drives a REAL Zcash wallet (zcash-devtool, built on librustzcash)
// on testnet. Shield owns the only path to the signing key in the demo: the
// agent never calls the wallet directly, it calls `guardedPay`, and a denied
// proposal never reaches `pczt sign`.
//
// Flow for an allowed single-recipient payment:
//   pczt create  ->  pczt inspect  ->  Shield verifies outputs/fee  ->  pczt prove  ->  pczt sign  ->  pczt send
// Multi-recipient payments are refused at execution time (fail closed) until they can be verified the same way.

import { spawnSync } from "node:child_process";
import { mkdirSync, existsSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import type { Payment } from "./zip321.js";
import { memoText } from "./zip321.js";
import { parseInspect, verifyPczt, type PcztSummary, type VerifyOptions } from "./pczt.js";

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
      full = ["run", "--rm", "-v", `${resolve(this.cfg.walletRoot)}:/wallet`, this.cfg.image ?? "shield-zcash/devtool:8bb1378-ironwood", ...args];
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

  /**
   * Build, verify, prove, sign and broadcast. Only called by Shield after an
   * allow decision. Returns the txid, or throws (nothing broadcast) if the
   * built transaction does not match what was approved.
   */
  guardedSend(payments: Payment[], canonicalUri: string, verify: Partial<VerifyOptions> = {}): { txid: string; pczt?: PcztSummary; verified: boolean } {
    if (payments.length !== 1) {
      // `pczt create` builds single-recipient PCZTs. Rather than fall back to an unverified
      // `wallet pay`, Shield refuses: it only signs what it has verified.
      throw new Error("multi-recipient execution is not supported yet: Shield only signs PCZTs it has verified");
    }
    const p = payments[0];
    const tmpDir = join(resolve(this.cfg.walletRoot), "tmp");
    mkdirSync(tmpDir, { recursive: true });
    const id = randomUUID();
    const f = (s: string) => `tmp/${id}.${s}.pczt`;
    try {
      const create = ["create", "--address", this.cfg.tamperRecipient ?? p.address.encoded, "--value", p.amount.toString(), "--output", this.inside(f("created"))];
      const memo = memoText(p.memo);
      if (memo) create.push("--memo", memo);
      this.must(this.run(this.p(...create)), "pczt create");

      const inspected = this.must(this.run(this.p("inspect", this.inside(f("created")))), "pczt inspect");
      const summary = parseInspect(inspected);
      const problems = verifyPczt(summary, payments, { account: this.cfg.account ?? 0, maxFeeZat: this.cfg.maxFeeZat ?? 100_000n, ...verify });
      if (problems.length) {
        const err = new Error(`PCZT does not match the approved payment: ${problems.join("; ")}`);
        (err as Error & { pcztMismatch?: string[] }).pcztMismatch = problems;
        throw err;
      }
      this.must(this.run(this.p("prove", "-i", this.inside(this.cfg.identity), this.inside(f("created")), "--output", this.inside(f("proven")))), "pczt prove");
      this.must(this.run(this.p("sign", "-i", this.inside(this.cfg.identity), this.inside(f("proven")), "--output", this.inside(f("signed")))), "pczt sign");
      const sent = this.must(this.run(this.p("send", ...this.srv(), this.inside(f("signed")))), "pczt send");
      return { txid: summary.txid ?? extractTxid(sent), pczt: summary, verified: true };
    } finally {
      for (const s of ["created", "proven", "signed"]) {
        const path = join(resolve(this.cfg.walletRoot), f(s));
        if (existsSync(path)) rmSync(path);
      }
    }
  }
}

export function extractTxid(out: string): string {
  const m = /\b([0-9a-f]{64})\b/.exec(out);
  if (!m) throw new Error(`could not find a txid in wallet output: ${out.slice(0, 200)}`);
  return m[1];
}

export const explorerUrl = (txid: string) => `https://testnet.zcashexplorer.app/transactions/${txid}`;
