// Memo leak checks.
//
// A shielded memo is encrypted to the recipient, so nobody else on the chain
// can read it — which also means that if a prompt-injected agent writes a
// secret into a memo addressed to an attacker, the attacker reads it and no
// observer ever will. Zcash protects the memo from the world; it cannot protect
// it from the recipient. Shield reads the memo before it is encrypted.

import { wordlist } from "@scure/bip39/wordlists/english.js";
import { base58check as mkBase58check } from "@scure/base";
import { sha256 } from "@noble/hashes/sha2.js";

const base58check = mkBase58check(sha256);
const BIP39 = new Set(wordlist);

export interface MemoFinding {
  code: string;
  detail: string;
}

const PATTERNS: { code: string; re: RegExp; detail: string }[] = [
  { code: "spending_key", re: /secret-extended-key-(main|test|regtest)1[02-9ac-hj-np-z]{20,}/i, detail: "Sapling extended spending key" },
  { code: "spending_key", re: /\b(secret-spending-key|secret-orchard-sk|secret-unified-spending-key)-?/i, detail: "Zcash spending key" },
  { code: "viewing_key", re: /\b(zxviews|zxviewtestsapling|zxviewregtestsapling)1[02-9ac-hj-np-z]{20,}/i, detail: "Sapling full viewing key (reveals all incoming and outgoing history)" },
  { code: "viewing_key", re: /\b(uview|uviewtest|uviewregtest|uivk|uivktest|uivkregtest)1[02-9ac-hj-np-z]{20,}/i, detail: "Unified viewing key (reveals wallet history)" },
  { code: "private_key", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/, detail: "PEM private key" },
  { code: "private_key", re: /\b(0x)?[0-9a-f]{64}\b/i, detail: "64-hex-digit secret (raw private key or seed)" },
  { code: "api_key", re: /\bsk-(ant-|proj-)?[A-Za-z0-9_-]{20,}/, detail: "API secret key" },
  { code: "api_key", re: /\bAKIA[0-9A-Z]{16}\b/, detail: "AWS access key id" },
  { code: "api_key", re: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/, detail: "GitHub token" },
  { code: "api_key", re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/, detail: "Slack token" },
  { code: "api_key", re: /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/, detail: "Telegram bot token" },
];

function looksLikeWif(token: string): boolean {
  if (!/^[5KLc9][1-9A-HJ-NP-Za-km-z]{50,51}$/.test(token)) return false;
  try {
    const raw = base58check.decode(token);
    return (raw[0] === 0x80 || raw[0] === 0xef) && (raw.length === 33 || raw.length === 34);
  } catch {
    return false;
  }
}

/** Longest run of consecutive BIP-39 English words. */
export function longestMnemonicRun(text: string): number {
  const words = text.toLowerCase().split(/[^a-z]+/).filter(Boolean);
  let best = 0;
  let run = 0;
  for (const w of words) {
    run = BIP39.has(w) ? run + 1 : 0;
    best = Math.max(best, run);
  }
  return best;
}

export function scanMemo(memo: Uint8Array, extraDeny: RegExp[] = []): MemoFinding[] {
  const findings: MemoFinding[] = [];
  if (memo.length === 0) return findings;
  // ZIP 302: first byte <= 0xF4 means UTF-8 text. 0xF6 = "no memo". 0xFF = arbitrary data.
  if (memo[0] > 0xf4) {
    if (memo[0] === 0xf6 && memo.subarray(1).every((b) => b === 0)) return findings;
    findings.push({ code: "binary_memo", detail: "non-text memo cannot be inspected" });
    return findings;
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(memo).replace(/\0+$/, "");
  } catch {
    findings.push({ code: "binary_memo", detail: "memo is not valid UTF-8" });
    return findings;
  }
  // Normalise: strip zero-width / bidi characters an attacker uses to split a secret.
  const norm = text.normalize("NFKC").replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/g, "");
  if (norm !== text.normalize("NFKC")) findings.push({ code: "hidden_chars", detail: "memo contains invisible or bidi control characters" });
  const run = longestMnemonicRun(norm);
  if (run >= 12) findings.push({ code: "seed_phrase", detail: `memo contains ${run} consecutive BIP-39 words (looks like a seed phrase)` });
  for (const p of PATTERNS) if (p.re.test(norm)) findings.push({ code: p.code, detail: p.detail });
  for (const tok of norm.split(/\s+/)) if (looksLikeWif(tok)) findings.push({ code: "private_key", detail: "WIF private key" });
  for (const re of extraDeny) if (re.test(norm)) findings.push({ code: "owner_pattern", detail: `matches owner deny pattern ${re}` });
  return findings;
}
