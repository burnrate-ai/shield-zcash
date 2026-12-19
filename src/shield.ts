// Shield facade: decide -> log -> (only if allowed) build/verify/sign/broadcast -> log.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { compilePolicy, evaluate, record, type CompiledPolicy, type Decision, type PolicyConfig, type Proposal } from "./policy.js";
import { appendLog, loadState, saveState } from "./store.js";
import type { DevtoolWallet } from "./wallet.js";

export interface ShieldOptions {
  policy: PolicyConfig;
  /** Directory for state.json and decisions.jsonl (default .shield) */
  dataDir?: string;
  sessionId?: string;
  wallet?: DevtoolWallet;
  now?: () => number;
}

export interface PayResult {
  decision: Decision;
  executed: boolean;
  txid?: string;
  pcztVerified?: boolean;
  /** Network fee of the broadcast transaction, read from the verified PCZT. */
  feeZat?: bigint;
  error?: string;
}

export class Shield {
  readonly policy: CompiledPolicy;
  readonly dataDir: string;
  readonly sessionId: string;
  constructor(readonly opts: ShieldOptions) {
    this.policy = compilePolicy(opts.policy);
    this.dataDir = opts.dataDir ?? ".shield";
    this.sessionId = opts.sessionId ?? "default";
  }

  static fromFile(policyPath: string, rest: Omit<ShieldOptions, "policy"> = {}): Shield {
    return new Shield({ policy: JSON.parse(readFileSync(policyPath, "utf8")), ...rest });
  }

  get statePath() {
    return join(this.dataDir, `state-${this.sessionId}.json`);
  }
  get logPath() {
    return join(this.dataDir, "decisions.jsonl");
  }
  private now() {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  /** Decide only. Records allowed requests against the session (fail-safe: an allowed-but-failed payment still counts). */
  check(proposal: Proposal, { commit = true } = {}): Decision {
    const state = loadState(this.statePath, this.sessionId);
    const d = evaluate(this.policy, state, proposal, this.now());
    appendLog(this.logPath, {
      event: "decision",
      origin: typeof proposal?.origin === "string" ? proposal.origin : undefined,
      reason: typeof proposal?.reason === "string" ? proposal.reason.slice(0, 200) : undefined,
      allow: d.allow,
      codes: d.reasons.map((r) => r.code),
      messages: d.reasons.map((r) => r.message),
      payments: d.payments,
      totalZat: d.totalZat,
      requestHash: d.requestHash,
    });
    if (d.allow && commit) saveState(this.statePath, record(state, d, this.now()));
    return d;
  }

  /** Decide, and if allowed, have the wallet build, verify, sign and broadcast. */
  pay(proposal: Proposal): PayResult {
    const decision = this.check(proposal);
    if (!decision.allow) return { decision, executed: false };
    if (!this.opts.wallet) return { decision, executed: false, error: "no wallet configured (dry run)" };
    try {
      const r = this.opts.wallet.guardedSend(decision.parsed!, decision.canonicalRequest!, {
        allowPoolCrossing: this.policy.allowPoolCrossing,
        maxFeeZat: this.policy.maxFeeZat,
        maxFeeMultiple: this.policy.maxFeeMultiple,
        maxExpiryDelta: this.policy.maxExpiryDelta,
        allowUnverifiedSaplingMemo: this.policy.allowUnverifiedSaplingMemo,
        network: this.policy.network,
      });
      appendLog(this.logPath, { event: "executed", requestHash: decision.requestHash, txid: r.txid, detail: r.verified ? "pczt verified" : "wallet pay" });
      return { decision, executed: true, txid: r.txid, pcztVerified: r.verified, feeZat: r.facts?.fee };
    } catch (e) {
      const mismatch = (e as { pcztMismatch?: string[] }).pcztMismatch;
      appendLog(this.logPath, {
        event: mismatch ? "pczt_mismatch" : "execution_failed",
        requestHash: decision.requestHash,
        detail: (e as Error).message.slice(0, 500),
      });
      return { decision, executed: false, error: (e as Error).message };
    }
  }
}
