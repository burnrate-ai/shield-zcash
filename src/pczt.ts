// LEGACY verifier, kept for comparison and for its tests: it reads the human-readable
// `pczt inspect` output, whose recipient is the PCZT's `user_address` LABEL. Shield no longer
// signs on the strength of this check: the signing path uses `src/facts.ts`, which verifies
// raw recipients, note commitments, change by viewing key, memo and expiry.
//
// Second line of defence: verify the actual unsigned transaction (PCZT) before
// it is proven and signed.
//
// The policy engine approves an INTENT ("0.001 ZEC to coffee-shop"). The wallet
// then builds a Partially Created Zcash Transaction (the `pczt` crate used by
// zcash-devtool). Shield reads that PCZT back with `zcash-devtool pczt inspect`
// and refuses to sign unless:
//   - every value-carrying output is one of the approved payments (same
//     receivers, exact amount) or the single change output;
//   - the fee is within a multiple of the ZIP 317 conventional fee;
//   - no value crosses between pools (the turnstile makes the crossing amount
//     public) unless the owner allowed it;
//   - a payment to a TEX address (ZIP 320) spends ONLY transparent inputs.
// A swapped recipient, an extra output or an inflated fee between "approve"
// and "sign" is caught here.

import { parseAddress, receiverKey } from "./address.js";
import type { Payment } from "./zip321.js";

export type PcztPool = "transparent" | "sapling" | "orchard" | "ironwood";

export interface PcztOutput {
  pool: PcztPool;
  value: bigint | null; // null = value not visible in the PCZT
  address?: string;
  changeAccount?: number;
}

export interface PcztSummary {
  inputs: bigint;
  /** Value spent from each pool. */
  spentByPool: Record<PcztPool, bigint>;
  outputs: PcztOutput[];
  counts: { tIn: number; tOut: number; saplingSpends: number; saplingOutputs: number; orchardActions: number; ironwoodActions: number };
  txid?: string;
  unparsed: string[];
}

export function parseInspect(text: string): PcztSummary {
  const s: PcztSummary = {
    inputs: 0n,
    spentByPool: { transparent: 0n, sapling: 0n, orchard: 0n, ironwood: 0n },
    outputs: [],
    counts: { tIn: 0, tOut: 0, saplingSpends: 0, saplingOutputs: 0, orchardActions: 0, ironwoodActions: 0 },
    unparsed: [],
  };
  let section: "tin" | "tout" | "sspend" | "sout" | "orchard" | "ironwood" | null = null;
  const CHANGE = /\(change to ZIP 32 account index (\d+)\)/;
  const spend = (pool: PcztPool, v: bigint) => {
    s.inputs += v;
    s.spentByPool[pool] += v;
  };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trimEnd();
    let m: RegExpExecArray | null;
    if ((m = /^(\d+) transparent inputs$/.exec(line))) { section = "tin"; s.counts.tIn = Number(m[1]); continue; }
    if ((m = /^(\d+) transparent outputs$/.exec(line))) { section = "tout"; s.counts.tOut = Number(m[1]); continue; }
    if ((m = /^(\d+) Sapling spends$/.exec(line))) { section = "sspend"; s.counts.saplingSpends = Number(m[1]); continue; }
    if ((m = /^(\d+) Sapling outputs$/.exec(line))) { section = "sout"; s.counts.saplingOutputs = Number(m[1]); continue; }
    if ((m = /^(\d+) (Orchard|Ironwood) actions:$/.exec(line))) {
      section = m[2] === "Orchard" ? "orchard" : "ironwood";
      s.counts[section === "orchard" ? "orchardActions" : "ironwoodActions"] = Number(m[1]);
      continue;
    }
    if ((m = /^TxID: ([0-9a-f]{64})$/.exec(line))) { s.txid = m[1]; section = null; continue; }
    if (section === null) continue;

    if (section === "tin" || section === "sspend") {
      if ((m = /^- \d+: (\d+) zatoshis/.exec(line))) spend(section === "tin" ? "transparent" : "sapling", BigInt(m[1]));
      continue;
    }
    if (section === "tout" || section === "sout") {
      const pool = section === "tout" ? "transparent" : "sapling";
      if (/^- \d+: Zero value/.test(line)) continue;
      if ((m = /^- \d+: (\d+) zatoshis(?: to (\S+))?/.exec(line))) {
        const c = CHANGE.exec(line);
        s.outputs.push({ pool, value: BigInt(m[1]), address: m[2], changeAccount: c ? Number(c[1]) : undefined });
      } else if ((m = /^- \d+: change to ZIP 32 account index (\d+)$/.exec(line))) {
        s.outputs.push({ pool, value: null, changeAccount: Number(m[1]) });
      } else if ((m = /^- \d+: (\S+)$/.exec(line))) {
        s.outputs.push({ pool, value: null, address: m[1] });
      } else if (/^- /.test(line)) s.unparsed.push(line);
      continue;
    }
    // Orchard / Ironwood actions (same shape)
    if ((m = /^\s+- Spend: (\d+) zatoshis/.exec(line))) { spend(section, BigInt(m[1])); continue; }
    if (/^\s+- (Spend|Output): Zero value/.test(line)) continue;
    if ((m = /^\s+- Output: (\d+) zatoshis(?: to (\S+))?/.exec(line))) {
      const c = CHANGE.exec(line);
      s.outputs.push({ pool: section, value: BigInt(m[1]), address: m[2], changeAccount: c ? Number(c[1]) : undefined });
      continue;
    }
    if ((m = /^\s+- Output: (\S+)$/.exec(line))) { s.outputs.push({ pool: section, value: null, address: m[1] }); continue; }
    if ((m = /^- \d+: change to ZIP 32 account index (\d+)$/.exec(line))) { s.outputs.push({ pool: section, value: null, changeAccount: Number(m[1]) }); continue; }
    if (/^- \d+:$/.test(line)) continue;
    if (/^\s+- /.test(line)) s.unparsed.push(line);
  }
  return s;
}

/**
 * ZIP 317 conventional fee: marginal_fee * max(grace_actions, logical_actions).
 * marginal_fee is 1000 zatoshis since ZIP 2009 (Testnet height 4,465,026; Mainnet 3,590,000),
 * 5000 before. Transparent logical actions are approximated by max(inputs, outputs)
 * (exact for standard P2PKH inputs/outputs).
 */
export function conventionalFee(s: PcztSummary, marginalFee = 1000n): bigint {
  const c = s.counts;
  const logical = Math.max(c.tIn, c.tOut) + Math.max(c.saplingSpends, c.saplingOutputs) + c.orchardActions + c.ironwoodActions;
  return marginalFee * BigInt(Math.max(2, logical));
}

export interface VerifyOptions {
  /** Our own ZIP 32 account index; change may only go here. */
  account: number;
  /** Absolute fee cap in zatoshis. */
  maxFeeZat: bigint;
  /** Refuse fees above this multiple of the ZIP 317 conventional fee (default 3). */
  maxFeeMultiple?: number;
  marginalFee?: bigint;
  /** Allow value to cross between pools (default false: crossing amounts are public). */
  allowPoolCrossing?: boolean;
}

export function verifyPczt(s: PcztSummary, approved: Payment[], opts: VerifyOptions): string[] {
  const problems: string[] = [];
  if (s.unparsed.length) problems.push(`could not read ${s.unparsed.length} PCZT line(s); refusing to sign what I cannot read`);
  const remaining = approved.map((p) => ({ p, keys: new Set(p.address.receivers.map(receiverKey)), used: false }));
  let outTotal = 0n;
  const outByPool: Record<PcztPool, bigint> = { transparent: 0n, sapling: 0n, orchard: 0n, ironwood: 0n };
  let presumedChange = false;
  for (const o of s.outputs) {
    if (o.value === null) {
      problems.push(`${o.pool} output with hidden value${o.address ? ` to ${o.address.slice(0, 12)}…` : ""}`);
      continue;
    }
    outTotal += o.value;
    outByPool[o.pool] += o.value;
    if (o.changeAccount !== undefined) {
      if (o.changeAccount !== opts.account) problems.push(`change goes to account ${o.changeAccount}, not ours (${opts.account})`);
      continue;
    }
    if (!o.address) {
      // zcash-devtool leaves user_address unset on change outputs (and, for Ironwood, does
      // not annotate the ZIP 32 account either). We accept exactly ONE such output as change;
      // a second unlabeled output is refused. LIMITATION: Shield does not yet trial-decrypt
      // this output with the wallet's viewing key, so it cannot prove the change returns to us.
      if (presumedChange) problems.push(`more than one ${o.pool} output without a recipient address`);
      presumedChange = true;
      continue;
    }
    let match = remaining.find((r) => !r.used && r.p.address.encoded === o.address);
    if (!match) {
      try {
        const ks = parseAddress(o.address).receivers.map(receiverKey);
        match = remaining.find((r) => !r.used && ks.every((k) => r.keys.has(k)));
      } catch {
        /* unparseable → no match */
      }
    }
    if (!match) {
      problems.push(`unapproved ${o.pool} output: ${o.value} zatoshis to ${o.address.slice(0, 14)}…`);
      continue;
    }
    if (match.p.amount !== o.value) {
      problems.push(`approved ${match.p.amount} zatoshis but PCZT pays ${o.value} to ${o.address.slice(0, 14)}…`);
    }
    match.used = true;
  }
  for (const r of remaining) if (!r.used) problems.push(`approved payment ${r.p.index} is missing from the PCZT`);

  // Fee: inputs - outputs, bounded absolutely and relative to ZIP 317.
  const fee = s.inputs - outTotal;
  const conv = conventionalFee(s, opts.marginalFee);
  const mult = BigInt(opts.maxFeeMultiple ?? 3);
  if (fee < 0n) problems.push("outputs exceed visible inputs");
  else {
    if (fee > opts.maxFeeZat) problems.push(`fee ${fee} zatoshis exceeds the ${opts.maxFeeZat} zatoshi cap`);
    if (fee > conv * mult) problems.push(`fee ${fee} zatoshis is more than ${mult}x the ZIP 317 conventional fee (${conv})`);
  }

  // Turnstile: the net value entering/leaving each shielded pool is public on-chain.
  if (!opts.allowPoolCrossing) {
    for (const pool of ["transparent", "sapling", "orchard", "ironwood"] as PcztPool[]) {
      const net = s.spentByPool[pool] - outByPool[pool];
      if (net > 0n && net > fee) {
        problems.push(`${net - fee} zatoshis cross out of the ${pool} pool (turnstile): the crossing amount is public on-chain`);
      }
    }
  }

  // ZIP 320: a TEX recipient may only be paid from transparent inputs.
  if (approved.some((p) => p.address.kind === "tex")) {
    const shieldedIn = s.spentByPool.sapling + s.spentByPool.orchard + s.spentByPool.ironwood;
    if (shieldedIn > 0n) problems.push("ZIP 320: a TEX address must be paid from transparent inputs only, but this PCZT spends shielded notes");
  }
  return problems;
}
