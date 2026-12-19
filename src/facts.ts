// Second line of defence, v2: verify the built transaction (PCZT) by KEY and BYTES,
// not by labels.
//
// `zcash-devtool pczt inspect` prints each output's `user_address`: a free-form string
// set by whoever built the PCZT. ZIP 374 says a Signer must confirm that this address
// really contains the output's recipient; the stock devtool does not. A wallet (or a
// plugin in it) could label an output "campus-coffee" while the note goes elsewhere.
//
// So Shield's devtool patch adds `pczt facts` (docker/patches/0002-*.patch), which
// reports, per output: the raw recipient bytes that are committed to, whether the note
// commitment and value commitment match the stated note, whether the recipient belongs
// to the wallet's OWN full viewing key (change, internal scope), and — for Orchard and
// Ironwood — the note and memo recovered from the ciphertext with the wallet's outgoing
// viewing key. This module checks those facts against what the policy approved and
// refuses everything it cannot interpret (fail closed).

import { destinationPool, encodeTransparent, type Receiver } from "./address.js";
import type { Payment } from "./zip321.js";

export type FactsPool = "transparent" | "sapling" | "orchard" | "ironwood";

export interface FactsOptions {
  /** Absolute fee cap in zatoshis. */
  maxFeeZat: bigint;
  /** Refuse fees above this multiple of the ZIP 317 conventional fee (default 3). */
  maxFeeMultiple?: number;
  /** ZIP 317 marginal fee in zatoshis per logical action (1000 since ZIP 2009). */
  marginalFee?: bigint;
  /** Allow value to cross between pools (default false: crossing amounts are public). */
  allowPoolCrossing?: boolean;
  /** Expiry must be within (tip, tip + maxExpiryDelta]. Default 160: the wallet default is target height + 120 after NU7 (ZIP 218), + 40 before. */
  maxExpiryDelta?: number;
  /** Accept payments to Sapling receivers although their memo cannot be read back (default false). */
  allowUnverifiedSaplingMemo?: boolean;
  network: "main" | "test" | "regtest";
}

export interface FactsResult {
  problems: string[];
  fee: bigint;
  conventionalFee: bigint;
  expiryHeight: number;
  chainTip: number;
  txid?: string;
  change: bigint;
  outputs: { pool: FactsPool; value: bigint; kind: "payment" | "change" | "dummy"; payment?: number }[];
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** Read an object and refuse any key Shield does not know. */
function known(v: unknown, what: string, keys: string[], problems: string[]): Obj {
  if (!isObj(v)) {
    problems.push(`${what} is missing or not an object`);
    return {};
  }
  for (const k of Object.keys(v)) if (!keys.includes(k)) problems.push(`${what} has a field Shield cannot interpret: "${k}"`);
  return v;
}

function zat(v: unknown, what: string, problems: string[]): bigint | null {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) {
    problems.push(`${what}: value is hidden or malformed`);
    return null;
  }
  return BigInt(v);
}

function list(v: unknown, what: string, problems: string[]): unknown[] {
  if (!Array.isArray(v)) {
    problems.push(`${what} is not a list`);
    return [];
  }
  return v;
}

const hexOf = (b: Uint8Array) => Buffer.from(b).toString("hex");

/** The 512-byte memo field a wallet encrypts for this payment (ZIP 302): text zero-padded, or 0xF6 00… for "no memo". */
export function expectedMemoHex(memo: Uint8Array | undefined): string {
  const out = new Uint8Array(512);
  if (!memo || memo.length === 0) out[0] = 0xf6;
  else out.set(memo);
  return hexOf(out);
}

function transparentAddressOf(p: Payment, network: FactsOptions["network"]): string | undefined {
  const net = network === "main" ? "main" : "test";
  const r = p.address.receivers.find((x) => x.type === "p2pkh" || x.type === "p2sh");
  if (!r) return undefined;
  // A TEX address (ZIP 320) is a P2PKH hash with a different encoding: on-chain it is plain P2PKH.
  return encodeTransparent(r.type as "p2pkh" | "p2sh", net, new Uint8Array(Buffer.from(r.data, "hex")));
}

const receiverOf = (p: Payment, type: Receiver["type"]) => p.address.receivers.find((r) => r.type === type)?.data;

export function verifyFacts(facts: unknown, approved: Payment[], opts: FactsOptions): FactsResult {
  const problems: string[] = [];
  const res: FactsResult = { problems, fee: 0n, conventionalFee: 0n, expiryHeight: 0, chainTip: 0, change: 0n, outputs: [] };
  const top = known(facts, "PCZT facts", ["format", "txid", "global", "wallet", "transparent", "sapling", "orchard", "ironwood"], problems);
  if (top.format !== "shield-pczt-facts/1") {
    problems.push(`unknown facts format ${JSON.stringify(top.format)}`);
    return res;
  }
  if (typeof top.txid === "string" && /^[0-9a-f]{64}$/.test(top.txid)) res.txid = top.txid;
  else problems.push("the PCZT has no computable txid");

  // ---- global fields ----
  const g = known(top.global, "global", ["tx_version", "version_group_id", "consensus_branch_id", "expiry_height", "fallback_lock_time", "explicit_fee", "zip233_amount"], problems);
  if (g.tx_version !== 5 && g.tx_version !== 6) problems.push(`transaction version ${JSON.stringify(g.tx_version)} is not one Shield can verify (5 or 6)`);
  if (g.zip233_amount !== 0) problems.push(`the transaction removes ${JSON.stringify(g.zip233_amount)} zatoshis from circulation (ZIP 233), which was not approved`);
  if (g.fallback_lock_time !== 0 && g.fallback_lock_time !== null) problems.push(`the transaction has a lock time (${JSON.stringify(g.fallback_lock_time)}): it could be held back and mined later`);
  const w = known(top.wallet, "wallet", ["chain_tip"], problems);
  const tip = typeof w.chain_tip === "number" ? w.chain_tip : NaN;
  const expiry = typeof g.expiry_height === "number" ? g.expiry_height : NaN;
  const maxDelta = opts.maxExpiryDelta ?? 160;
  if (!Number.isInteger(tip) || tip <= 0) problems.push("the wallet does not know the chain tip, so the expiry height cannot be checked");
  else if (!Number.isInteger(expiry)) problems.push("the PCZT has no readable expiry height");
  else {
    res.chainTip = tip;
    res.expiryHeight = expiry;
    if (expiry === 0) problems.push("the transaction never expires (expiry height 0, ZIP 203): a signed copy could be broadcast at any later time");
    else if (expiry <= tip) problems.push(`the transaction is already expired (expiry ${expiry}, chain tip ${tip})`);
    else if (expiry > tip + maxDelta) problems.push(`expiry height ${expiry} is ${expiry - tip} blocks ahead of the chain tip (max ${maxDelta}): a signed copy could be held back and broadcast much later`);
  }

  // ---- outputs ----
  const remaining = approved.map((p) => ({ p, used: false }));
  const spent: Record<FactsPool, bigint> = { transparent: 0n, sapling: 0n, orchard: 0n, ironwood: 0n };
  const created: Record<FactsPool, bigint> = { transparent: 0n, sapling: 0n, orchard: 0n, ironwood: 0n };
  const short = (s: string) => (s.length > 16 ? `${s.slice(0, 12)}…` : s);

  const matchPayment = (pool: FactsPool, value: bigint, found: (p: Payment) => boolean, where: string): Payment | undefined => {
    const m = remaining.find((r) => !r.used && found(r.p));
    if (!m) {
      // Also covers "amount split across two outputs to the same recipient": the second one finds no unused approval.
      problems.push(`unapproved ${where}: ${value} zatoshis to a recipient that is not an approved payment and not this wallet's change`);
      return undefined;
    }
    m.used = true;
    if (m.p.amount !== value) problems.push(`${where}: approved ${m.p.amount} zatoshis for payment ${m.p.index} but the PCZT pays ${value}`);
    const want = destinationPool(m.p.address);
    const got = pool === "ironwood" ? "orchard" : pool;
    if (want !== got) problems.push(`${where}: Shield approved payment ${m.p.index} via its ${want} receiver, but the wallet used the ${got} receiver`);
    res.outputs.push({ pool, value, kind: "payment", payment: m.p.index });
    return m.p;
  };

  // transparent
  const t = known(top.transparent, "transparent bundle", ["inputs", "outputs"], problems);
  const tIn = list(t.inputs, "transparent inputs", problems);
  const tOut = list(t.outputs, "transparent outputs", problems);
  tIn.forEach((x, i) => {
    const o = known(x, `transparent input ${i}`, ["value", "consistent"], problems);
    if (o.consistent !== true) problems.push(`transparent input ${i} is not a standard, consistent script`);
    const v = zat(o.value, `transparent input ${i}`, problems);
    if (v !== null) spent.transparent += v;
  });
  tOut.forEach((x, i) => {
    const o = known(x, `transparent output ${i}`, ["value", "address", "user_address", "consistent"], problems);
    const v = zat(o.value, `transparent output ${i}`, problems);
    if (v === null) return;
    created.transparent += v;
    if (o.consistent !== true || typeof o.address !== "string") {
      problems.push(`transparent output ${i} pays a non-standard script Shield cannot interpret`);
      return;
    }
    // No transparent change is ever accepted: change must return to the shielded internal key.
    matchPayment("transparent", v, (p) => transparentAddressOf(p, opts.network) === o.address, `transparent output ${i} (${short(o.address as string)})`);
  });

  // sapling
  const s = known(top.sapling, "sapling bundle", ["spends", "outputs"], problems);
  const sSp = list(s.spends, "sapling spends", problems);
  const sOut = list(s.outputs, "sapling outputs", problems);
  sSp.forEach((x, i) => {
    const o = known(x, `sapling spend ${i}`, ["value"], problems);
    const v = zat(o.value, `sapling spend ${i}`, problems);
    if (v !== null) spent.sapling += v;
  });
  sOut.forEach((x, i) => {
    const where = `sapling output ${i}`;
    const o = known(x, where, ["value", "recipient", "user_address", "ours", "cmu_ok", "cv_ok"], problems);
    const v = zat(o.value, where, problems);
    if (v === null) return;
    created.sapling += v;
    if (o.cmu_ok !== true || o.cv_ok !== true) problems.push(`${where}: the note commitment or value commitment does not match the stated recipient and value`);
    if (v === 0n) return void res.outputs.push({ pool: "sapling", value: v, kind: "dummy" });
    if (o.ours === "internal") {
      res.change += v;
      return void res.outputs.push({ pool: "sapling", value: v, kind: "change" });
    }
    const paid = matchPayment("sapling", v, (p) => typeof o.recipient === "string" && receiverOf(p, "sapling") === o.recipient, where);
    if (paid && !opts.allowUnverifiedSaplingMemo) problems.push(`${where}: the memo of a Sapling output cannot be read back from the PCZT, so Shield cannot confirm what the recipient will see`);
  });

  // orchard + ironwood (same action shape; Ironwood notes are sent to Orchard receivers)
  for (const pool of ["orchard", "ironwood"] as const) {
    const b = known(top[pool], `${pool} bundle`, ["actions"], problems);
    list(b.actions, `${pool} actions`, problems).forEach((x, i) => {
      const where = `${pool} action ${i} output`;
      const a = known(x, `${pool} action ${i}`, ["spend", "output"], problems);
      const sp = known(a.spend, `${pool} action ${i} spend`, ["value"], problems);
      const sv = zat(sp.value, `${pool} action ${i} spend`, problems);
      if (sv !== null) spent[pool] += sv;
      const o = known(a.output, where, ["value", "recipient", "user_address", "ours", "cmx_ok", "cv_net_ok", "recovered"], problems);
      const v = zat(o.value, where, problems);
      if (v === null) return;
      created[pool] += v;
      if (o.cmx_ok !== true || o.cv_net_ok !== true) problems.push(`${where}: the note commitment or value commitment does not match the stated recipient and value`);
      if (typeof o.recipient !== "string" || !/^[0-9a-f]{86}$/.test(o.recipient)) return void problems.push(`${where}: recipient is hidden`);
      const rec = o.recovered === null ? null : known(o.recovered, `${where} (recovered note)`, ["ovk_scope", "recipient", "value", "memo"], problems);
      if (v === 0n) {
        // Padding. A zero-value note that our own outgoing viewing key can open is a real note with a memo, not padding.
        if (rec !== null) problems.push(`${where}: a zero-value note carries a readable memo to a recipient (possible data leak)`);
        return void res.outputs.push({ pool, value: v, kind: "dummy" });
      }
      if (o.ours === "internal") {
        // Change, proven by the wallet's own full viewing key (internal scope), not by a label.
        res.change += v;
        return void res.outputs.push({ pool, value: v, kind: "change" });
      }
      const paid = matchPayment(pool, v, (p) => receiverOf(p, "orchard") === o.recipient, where);
      if (!paid) return;
      // What the recipient will decrypt must be exactly what was approved.
      if (rec === null) return void problems.push(`${where}: the encrypted note cannot be opened with the wallet's outgoing viewing key, so recipient, amount and memo cannot be confirmed`);
      if (rec.recipient !== o.recipient || rec.value !== Number(v)) problems.push(`${where}: the encrypted note does not match the PCZT's stated recipient and value`);
      if (rec.memo !== expectedMemoHex(paid.memo)) problems.push(`${where}: the encrypted memo is not the memo Shield approved`);
    });
  }

  for (const r of remaining) if (!r.used) problems.push(`approved payment ${r.p.index} is missing from the PCZT`);

  // ---- fee (ZIP 317, marginal fee per ZIP 2009) ----
  const inTotal = spent.transparent + spent.sapling + spent.orchard + spent.ironwood;
  const outTotal = created.transparent + created.sapling + created.orchard + created.ironwood;
  const fee = inTotal - outTotal;
  const actions = (pool: "orchard" | "ironwood") => (isObj(top[pool]) && Array.isArray((top[pool] as Obj).actions) ? ((top[pool] as Obj).actions as unknown[]).length : 0);
  const logical = Math.max(tIn.length, tOut.length) + Math.max(sSp.length, sOut.length) + actions("orchard") + actions("ironwood");
  const conv = (opts.marginalFee ?? 1000n) * BigInt(Math.max(2, logical));
  const mult = BigInt(opts.maxFeeMultiple ?? 3);
  res.fee = fee;
  res.conventionalFee = conv;
  if (fee < 0n) problems.push("outputs exceed inputs");
  else {
    if (g.explicit_fee !== null && g.explicit_fee !== undefined && g.explicit_fee !== Number(fee)) problems.push(`the PCZT states a fee of ${JSON.stringify(g.explicit_fee)} but inputs minus outputs is ${fee}`);
    if (fee > opts.maxFeeZat) problems.push(`fee ${fee} zatoshis exceeds the ${opts.maxFeeZat} zatoshi cap`);
    if (fee > conv * mult) problems.push(`fee ${fee} zatoshis is more than ${mult}x the ZIP 317 conventional fee (${conv})`);
  }

  // ---- turnstile: the net value leaving or entering a pool is public on-chain ----
  if (!opts.allowPoolCrossing) {
    for (const pool of ["transparent", "sapling", "orchard", "ironwood"] as const) {
      const net = spent[pool] - created[pool];
      if (net > 0n && net > fee) problems.push(`${net - (fee > 0n ? fee : 0n)} zatoshis cross out of the ${pool} pool (turnstile): the crossing amount is public on-chain`);
    }
  }

  // ---- ZIP 320: a TEX recipient may only be paid from transparent inputs ----
  if (approved.some((p) => p.address.kind === "tex") && spent.sapling + spent.orchard + spent.ironwood > 0n) {
    problems.push("ZIP 320: a TEX address must be paid from transparent inputs only, but this PCZT spends shielded notes");
  }
  return res;
}
