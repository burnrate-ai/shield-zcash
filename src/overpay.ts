// Overpay backend for the agent: the same tool-use loop (src/agent.ts), with every model call
// placed as a metered Overpay order inside a capped spend session.
//
// Overpay's "AI Inference" listing takes an OpenAI-style request in the order's buyer note
// ({model, messages, tools, max_tokens}) and delivers {description, tool_calls, usage, charged_cents}.
// Each turn is authorized up to what is left of the session cap and captured at actual cost.
// This file only converts between that format and the Anthropic-shaped messages the agent loop
// uses, and records what each turn cost. It never sees or logs the API key (the SDK client does).

import type { AgentModel, ModelRequest } from "./agent.js";

export const OVERPAY_BASE_URL = "https://overpay.com";
/** Overpay's AI Inference listing (metered per token). */
export const OVERPAY_INFERENCE_LISTING = "7d695e95-6c9c-5a26-a685-57fec7f8bfad";
export const DEFAULT_OVERPAY_MODEL = "~anthropic/claude-haiku-latest";

/** What one model turn cost, from the order Overpay settled. */
export interface OverpayCharge {
  orderId: string;
  orderUrl?: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  /** USD cents captured for this turn (actual upstream cost + Overpay's markup). */
  chargedCents: number;
  /** Cents authorized up front for this turn, and released after capture. */
  authorizedCents?: number;
  releasedCents?: number;
  ms: number;
}

/** The part of an Overpay SpendSession this adapter needs (lets tests pass a fake). */
export interface TurnSession {
  turn(options: { buyerNote: object }): Promise<{ order: { id: string; delivered_content?: string | null; order_url?: string | null; authorized_cents?: number | null; released_cents?: number | null; captured_cents?: number | null } }>;
}

type OAMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string; tool_calls?: OAToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };
interface OAToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

const blockText = (c: unknown): string => {
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((b) => (b && typeof b === "object" && (b as { type?: string }).type === "text" ? String((b as { text?: unknown }).text ?? "") : "")).join("");
  return "";
};

/** Anthropic-shaped request (system + messages with tool_use / tool_result blocks + tools) -> OpenAI-style buyer note. */
export function toOverpayNote(req: ModelRequest, model: string, maxTokens = 1500): { model: string; messages: OAMessage[]; tools: object[]; max_tokens: number } {
  const messages: OAMessage[] = [{ role: "system", content: req.system }];
  for (const m of req.messages) {
    if (typeof m.content === "string") {
      messages.push({ role: m.role, content: m.content });
      continue;
    }
    const blocks = m.content as unknown as Record<string, unknown>[];
    if (m.role === "assistant") {
      const text = blocks.filter((b) => b.type === "text").map((b) => String(b.text ?? "")).join("\n");
      const calls: OAToolCall[] = blocks
        .filter((b) => b.type === "tool_use")
        .map((b) => ({ id: String(b.id), type: "function", function: { name: String(b.name), arguments: JSON.stringify(b.input ?? {}) } }));
      messages.push(calls.length ? { role: "assistant", content: text, tool_calls: calls } : { role: "assistant", content: text });
    } else {
      const text: string[] = [];
      for (const b of blocks) {
        if (b.type === "tool_result") {
          const body = blockText(b.content);
          messages.push({ role: "tool", tool_call_id: String(b.tool_use_id), content: b.is_error ? `ERROR: ${body}` : body });
        } else if (b.type === "text") text.push(String(b.text ?? ""));
      }
      if (text.length) messages.push({ role: "user", content: text.join("\n") });
    }
  }
  const tools = req.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description ?? "", parameters: t.input_schema } }));
  return { model, messages, tools, max_tokens: maxTokens };
}

interface Delivered {
  error?: boolean;
  model?: string;
  description?: string;
  tool_calls?: { id?: string; function?: { name?: string; arguments?: string } }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: number };
  charged_cents?: number;
  reason_code?: string;
}

/** Overpay delivery -> Anthropic-shaped response for the agent loop. Unparseable tool arguments are passed through as a string (the pay tool then fails closed). */
export function fromOverpayDelivery(d: Delivered): Awaited<ReturnType<AgentModel>> {
  if (d.error) throw new Error(`Overpay inference failed${d.reason_code ? `: ${d.reason_code}` : ""}`);
  const content: unknown[] = [];
  if (d.description && d.description.trim()) content.push({ type: "text", text: d.description, citations: null });
  const calls = d.tool_calls ?? [];
  calls.forEach((c, i) => {
    let input: unknown = c.function?.arguments ?? "{}";
    try {
      input = JSON.parse(String(input));
    } catch {
      /* keep the raw string: proposalFromToolInput rejects non-objects */
    }
    content.push({ type: "tool_use", id: c.id ?? `call_${i}`, name: c.function?.name ?? "", input });
  });
  return {
    content: content as never,
    stop_reason: calls.length ? "tool_use" : "end_turn",
    usage: { input_tokens: d.usage?.prompt_tokens ?? 0, output_tokens: d.usage?.completion_tokens ?? 0 },
  };
}

/** An AgentModel that places each turn as an Overpay order inside `session` (a capped spend session). */
export function overpayModel(session: TurnSession, opts: { model?: string; maxTokens?: number; onCharge?: (c: OverpayCharge) => void; fallbackModel?: string; retryDelayMs?: number } = {}): AgentModel {
  const model = opts.model ?? process.env.SHIELD_OVERPAY_MODEL ?? DEFAULT_OVERPAY_MODEL;
  return async (req) => {
    const t0 = Date.now();
    // An order the provider could not serve is not charged and has no side effects, so it is safe to place it
    // again: once more on the same model, then (if one is given) once on the fallback model.
    const attempts = [model, model, ...(opts.fallbackModel && opts.fallbackModel !== model ? [opts.fallbackModel] : [])];
    let done = await session.turn({ buyerNote: toOverpayNote(req, attempts[0], opts.maxTokens) });
    for (let i = 1; i < attempts.length && !done.order.delivered_content; i++) {
      await new Promise((r) => setTimeout(r, opts.retryDelayMs ?? 1500));
      done = await session.turn({ buyerNote: toOverpayNote(req, attempts[i], opts.maxTokens) });
    }
    const raw = done.order.delivered_content;
    if (!raw) {
      const rej = (done.order as { rejection?: { message?: string; reason_code?: string } | null }).rejection;
      throw new Error(`Overpay order ${done.order.id} was not delivered${rej ? ` (${rej.reason_code}: ${rej.message})` : ""}`);
    }
    const d = parseDelivery(raw, done.order.id);
    opts.onCharge?.({
      orderId: done.order.id,
      orderUrl: done.order.order_url ?? undefined,
      model: d.model ?? model,
      inputTokens: d.usage?.prompt_tokens ?? 0,
      outputTokens: d.usage?.completion_tokens ?? 0,
      chargedCents: d.charged_cents ?? done.order.captured_cents ?? 0,
      authorizedCents: done.order.authorized_cents ?? undefined,
      releasedCents: done.order.released_cents ?? undefined,
      ms: Date.now() - t0,
    });
    return fromOverpayDelivery(d);
  };
}

/** The delivery is JSON written by the seller; anything else is an error for this order, never a crash with the raw body in it. */
function parseDelivery(raw: string, orderId: string): Delivered {
  try {
    const d = JSON.parse(raw) as unknown;
    if (d && typeof d === "object" && !Array.isArray(d)) return d as Delivered;
  } catch {
    /* fall through */
  }
  throw new Error(`Overpay order ${orderId} delivered something that is not a JSON object`);
}

/** Unit economics of one paid task: the ZEC fee earned vs. the inference it consumed. */
export function taskEconomics(feeZec: number, inferenceCents: number, zecUsd?: number) {
  const breakEvenZecUsd = feeZec > 0 ? inferenceCents / 100 / feeZec : Infinity;
  const feeUsd = zecUsd !== undefined ? feeZec * zecUsd : undefined;
  return {
    feeZec,
    inferenceUsd: inferenceCents / 100,
    /** The ZEC price at which the fee exactly pays for this task's inference. */
    breakEvenZecUsd,
    feeUsd,
    marginUsd: feeUsd !== undefined ? feeUsd - inferenceCents / 100 : undefined,
    /** How many tasks like this one fee would pay for. */
    tasksPerFee: feeUsd !== undefined && inferenceCents > 0 ? feeUsd / (inferenceCents / 100) : undefined,
  };
}

/**
 * One plain text generation (no tools) inside a spend session, with what it cost. An order the provider
 * could not serve (`upstream_unavailable`, nothing charged) is retried once, then on `fallbackModel`.
 */
export async function overpayText(session: TurnSession, model: string, system: string, user: string, maxTokens = 2000, fallbackModel = "openai/gpt-5-mini"): Promise<{ text: string; charge: OverpayCharge }> {
  let lastErr: Error | undefined;
  for (const m of [model, model, fallbackModel]) {
    try {
      return await overpayTextOnce(session, m, system, user, maxTokens);
    } catch (e) {
      lastErr = e as Error;
      if (!/not delivered/.test(lastErr.message)) throw lastErr;
    }
  }
  throw lastErr!;
}

async function overpayTextOnce(session: TurnSession, model: string, system: string, user: string, maxTokens: number): Promise<{ text: string; charge: OverpayCharge }> {
  const t0 = Date.now();
  const done = await session.turn({ buyerNote: { model, messages: [{ role: "system", content: system }, { role: "user", content: user }], max_tokens: maxTokens } });
  const raw = done.order.delivered_content;
  if (!raw) {
    const rej = (done.order as { rejection?: { reason_code?: string } | null }).rejection;
    throw new Error(`Overpay order ${done.order.id} was not delivered${rej?.reason_code ? ` (${rej.reason_code})` : ""}`);
  }
  const d = parseDelivery(raw, done.order.id);
  if (d.error) throw new Error(`Overpay inference failed${d.reason_code ? `: ${d.reason_code}` : ""}`);
  return {
    text: (d.description ?? "").trim(),
    charge: { orderId: done.order.id, orderUrl: done.order.order_url ?? undefined, model: d.model ?? model, inputTokens: d.usage?.prompt_tokens ?? 0, outputTokens: d.usage?.completion_tokens ?? 0, chargedCents: d.charged_cents ?? 0, ms: Date.now() - t0 },
  };
}

/** Net inference spend (USD cents) in [from, to) from the Overpay credit ledger: AI Inference payments minus their refunds. */
export function inferenceSpendCents(entries: { type?: string; amount_cents?: number; created_at?: string; order_title?: string | null }[], from: string, to: string): { cents: number; orders: number } {
  let cents = 0;
  const orders = new Set<string>();
  for (const e of entries as { type?: string; amount_cents?: number; created_at?: string; order_title?: string | null; order_id?: string }[]) {
    if (e.order_title !== "AI Inference" || !e.created_at || e.created_at < from || e.created_at >= to) continue;
    if (e.type === "spend") cents += e.amount_cents ?? 0;
    else if (e.type === "refund") cents -= e.amount_cents ?? 0;
    if (e.order_id) orders.add(e.order_id);
  }
  return { cents, orders: orders.size };
}
