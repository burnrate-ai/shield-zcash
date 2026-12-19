// Local persistence: session state (JSON) and an append-only, hash-chained
// decision log (JSONL). Nothing here ever leaves the machine.
//
// The log stores address fingerprints, not full addresses, and never memo
// contents: if the log file itself leaks, it does not hand over the owner's
// payment graph. Each line commits to the previous one (sha256), so editing or
// deleting a past decision breaks `verifyLog`.

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { dirname } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { Decision, SessionState } from "./policy.js";
import { newSession } from "./policy.js";

export function loadState(path: string, sessionId = "default"): SessionState {
  if (!existsSync(path)) return newSession(sessionId);
  const s = JSON.parse(readFileSync(path, "utf8")) as SessionState;
  if (s.sessionId !== sessionId) return newSession(sessionId);
  return s;
}

export function saveState(path: string, s: SessionState): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(s, null, 2));
  renameSync(tmp, path); // atomic replace
}

export interface LogEntry {
  id: string;
  t: string;
  prev: string;
  hash?: string;
  event: "decision" | "executed" | "execution_failed" | "pczt_mismatch";
  origin?: string;
  reason?: string;
  allow?: boolean;
  codes?: string[];
  messages?: string[];
  payments?: Decision["payments"];
  totalZat?: string;
  requestHash?: string;
  txid?: string;
  detail?: string;
}

const GENESIS = "0".repeat(64);

function lastHash(path: string): string {
  if (!existsSync(path)) return GENESIS;
  const lines = readFileSync(path, "utf8").trim().split("\n").filter(Boolean);
  if (lines.length === 0) return GENESIS;
  return (JSON.parse(lines[lines.length - 1]) as LogEntry).hash!;
}

function digest(e: Omit<LogEntry, "hash">): string {
  return createHash("sha256").update(JSON.stringify(e)).digest("hex");
}

export function appendLog(path: string, entry: Omit<LogEntry, "id" | "t" | "prev" | "hash">): LogEntry {
  mkdirSync(dirname(path), { recursive: true });
  const base = { id: randomUUID(), t: new Date().toISOString(), prev: lastHash(path), ...entry };
  const full: LogEntry = { ...base, hash: digest(base) };
  appendFileSync(path, JSON.stringify(full) + "\n");
  return full;
}

export function verifyLog(path: string): { ok: boolean; entries: number; error?: string } {
  if (!existsSync(path)) return { ok: true, entries: 0 };
  const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
  let prev = GENESIS;
  for (let i = 0; i < lines.length; i++) {
    let e: LogEntry;
    try {
      e = JSON.parse(lines[i]);
    } catch {
      return { ok: false, entries: i, error: `line ${i + 1} is not JSON` };
    }
    const { hash, ...rest } = e;
    if (e.prev !== prev) return { ok: false, entries: i, error: `line ${i + 1}: chain broken (prev mismatch)` };
    if (digest(rest) !== hash) return { ok: false, entries: i, error: `line ${i + 1}: content was modified` };
    prev = hash!;
  }
  return { ok: true, entries: lines.length };
}
