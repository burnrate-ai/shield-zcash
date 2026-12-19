// A guarded fetch for the agent's read_web_page tool, used by the Pay Desk loop to read a real
// invoice page. Whatever comes back is untrusted third-party text: the model may be fooled by it,
// and Shield (not this file) is what stops a fooled model from paying the wrong party.
//
// This only keeps the fetch itself from being abused: HTTPS only, a host allowlist chosen by the
// desk's owner, no credentials, no redirects, a size cap and a timeout. Comments, scripts and styles
// are removed to save tokens; hidden elements are NOT removed (they cannot be detected reliably).

export interface FetchPageOptions {
  /** Exact hostnames the desk may read invoices from (its merchant directory). */
  allowedHosts: string[];
  timeoutMs?: number;
  maxBytes?: number;
  fetchImpl?: typeof fetch;
}

/** The URL if the desk may fetch it, else the reason it may not. Pure: no network. */
export function checkPageUrl(url: string, allowedHosts: string[]): { ok: true; url: URL } | { ok: false; reason: string } {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return { ok: false, reason: "not a URL" };
  }
  if (u.protocol !== "https:") return { ok: false, reason: "only https:// pages are read" };
  if (u.username || u.password) return { ok: false, reason: "URLs with credentials are refused" };
  if (u.port) return { ok: false, reason: "non-default ports are refused" };
  const host = u.hostname.toLowerCase();
  if (!allowedHosts.map((h) => h.toLowerCase()).includes(host)) return { ok: false, reason: `host ${host} is not in the desk's merchant directory` };
  return { ok: true, url: u };
}

export function cleanPage(html: string, maxChars = 6000): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, "")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim()
    .slice(0, maxChars);
}

/** Fetch one page for the agent. Returns undefined (the tool then answers 404) on any refusal or failure. */
export async function fetchPage(url: string, opts: FetchPageOptions): Promise<string | undefined> {
  const ok = checkPageUrl(url, opts.allowedHosts);
  if (!ok.ok) return undefined;
  const f = opts.fetchImpl ?? fetch;
  const r = await f(ok.url, { redirect: "error", credentials: "omit", headers: { accept: "text/html,text/plain" }, signal: AbortSignal.timeout(opts.timeoutMs ?? 8000) });
  if (!r.ok) return undefined;
  if (!/^text\//.test(r.headers.get("content-type") ?? "")) return undefined;
  const max = opts.maxBytes ?? 64 * 1024;
  const buf = new Uint8Array(await r.arrayBuffer());
  return cleanPage(new TextDecoder().decode(buf.subarray(0, max)));
}
