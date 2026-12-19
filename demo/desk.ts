// Shield Pay Desk as a hands-off loop (Overpay challenge: "truly runs itself").
//
//   npm run desk                         # run until stopped: scan, claim, serve, keep the books
//   npm run desk -- --once               # one pass, then exit
//   npm run desk -- --pnl [--journal f]  # print the desk's profit and loss from a journal: no wallet, no Overpay call
//   npm run desk -- retry <order id>     # owner: re-open a FAILED task whose attempt sent nothing
//   npm run desk -- customer <invoice-url> <amount> [--id <8 hex>]   # demo customer: pay from .wallet/customer
//   options: --model <overpay slug>  --fallback <slug>  --cap <cents per task>  --fee <ZEC>  --interval <s>  --stop-after <n tasks>
//            --hosts a,b  --reload-below <cents>  --reload-target <cents>
//
// Nobody tells the desk about an order. A customer sends ONE shielded payment to the desk's address
// with the memo `shield-pay order=<8 hex> invoice=<https url>`; the desk finds it with its viewing key,
// claims it in an append-only journal (one note, one task), and an agent pays the invoice:
// every model turn is a metered Overpay order inside a per-task spend session, every payment goes
// through Shield under a per-task policy (verified merchants only, never more than the budget).
// After each pass it prints its own books: fees earned vs. inference bought, and whether it has to
// buy more Overpay credits (it may only do that out of earned fees, and only with mainnet ZEC).
//
// Always on Zcash testnet here. The Overpay key comes from OVERPAY_API_KEY (env or .env), never printed.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { Client } from "@overpay/sdk";
import { Shield } from "../src/shield.js";
import { walletFromEnv, printDecision, G, R, D } from "../src/cli.js";
import { ServiceWallet, explorerUrl } from "../src/wallet.js";
import { encodeMemo, formatZec, parseAmount } from "../src/zip321.js";
import { runAgent, type AgentEvent } from "../src/agent.js";
import { overpayModel, OVERPAY_BASE_URL, OVERPAY_INFERENCE_LISTING, DEFAULT_OVERPAY_MODEL, type OverpayCharge } from "../src/overpay.js";
import { DeskJournal, acquireLock, deskPnl, intake, reloadPlan, taskPolicy, type DeskConfig, type Intake } from "../src/desk.js";
import { fetchPage } from "../src/webpage.js";

const argv = process.argv.slice(2);
const arg = (k: string) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : undefined);
const MODEL = arg("--model") ?? process.env.SHIELD_OVERPAY_MODEL ?? DEFAULT_OVERPAY_MODEL;
const CAP_CENTS = Number(arg("--cap") ?? 10);
const FEE = arg("--fee") ?? "0.0005";
const INTERVAL_S = Number(arg("--interval") ?? 30);
const FALLBACK = arg("--fallback") ?? DEFAULT_OVERPAY_MODEL;
const STOP_AFTER = arg("--stop-after") ? Number(arg("--stop-after")) : undefined;
const RELOAD_BELOW = Number(arg("--reload-below") ?? 100);
const RELOAD_TARGET = Number(arg("--reload-target") ?? 500);
const HOSTS = (arg("--hosts") ?? process.env.SHIELD_DESK_HOSTS ?? "shield-zcash.vercel.app").split(",");
const DATA = join(".shield", "desk");

const fx = JSON.parse(readFileSync("test/fixtures/testnet.json", "utf8"));
const basePolicy = JSON.parse(readFileSync("policy/demo.policy.json", "utf8"));
const SERVICE: string = fx.agentWallet;

const B = (s: string) => `\x1b[1m${s}\x1b[0m`;
const Y = (s: string) => `\x1b[33m${s}\x1b[0m`;
const C = (s: string) => `\x1b[36m${s}\x1b[0m`;
const M = (s: string) => `\x1b[35m${s}\x1b[0m`;
const short = (a: string) => (a.length > 30 ? `${a.slice(0, 14)}…${a.slice(-6)}` : a);
const shorten = (s: string) => s.replace(/[a-z0-9]{60,}/g, (m) => short(m));
const usd = (cents: number) => `$${(cents / 100).toFixed(4)}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const stamp = () => new Date().toISOString().slice(11, 19);

async function zecUsd(): Promise<number | undefined> {
  if (process.env.SHIELD_ZEC_USD) return Number(process.env.SHIELD_ZEC_USD);
  try {
    const r = await fetch("https://api.coingecko.com/api/v3/simple/price?ids=zcash&vs_currencies=usd", { signal: AbortSignal.timeout(8000) });
    return ((await r.json()) as { zcash?: { usd?: number } }).zcash?.usd;
  } catch {
    return undefined;
  }
}

/** The account's standing Overpay address for buying credits with ZEC (read-only call). */
async function allowanceAddress(token: string): Promise<{ address?: string; confirmations?: number }> {
  try {
    const r = await fetch(`${OVERPAY_BASE_URL}/api/v1/merchant_credits/allowance_address`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(8000) });
    const j = ((await r.json()) as { data?: { address?: string; required_confirmations?: number } }).data;
    return { address: j?.address, confirmations: j?.required_confirmations };
  } catch {
    return {};
  }
}

function printPnl(journal: DeskJournal, price: number | undefined) {
  const p = deskPnl(journal.tasks(), price);
  console.log(B("── the desk's own books (journal: " + journal.path + ")"));
  console.log(`  notes seen: ${p.tasks} · invoices paid: ${p.paid} · failed: ${p.failed} · refused at intake: ${p.rejected}` + (p.unresolved ? R(` · UNRESOLVED (needs the owner): ${p.unresolved}`) : ""));
  console.log(`  fees earned ${formatZec(p.feesZat)} ZEC − network fees ${formatZec(p.networkFeesZat)} = net ${G(formatZec(p.netFeesZat) + " ZEC")}` + D(`   (customers' invoices paid: ${formatZec(p.payoutsZat)} ZEC, pass-through; held for refund: ${formatZec(p.heldForRefundZat)} ZEC)`));
  console.log(`  inference bought via Overpay: ${p.overpayOrders} orders, ${G(usd(p.inferenceCents))}` + D(" (all tasks, failed ones included)"));
  if (p.breakEvenZecUsd !== undefined) console.log(`  the desk covers its own inference at any ZEC price above ${G("$" + p.breakEvenZecUsd.toFixed(2))}`);
  if (price !== undefined && p.netFeesUsd !== undefined && p.coverage !== undefined)
    console.log(`  at ZEC = $${price.toFixed(2)}: net fees = $${p.netFeesUsd.toFixed(4)}, inference = $${(p.inferenceCents / 100).toFixed(4)} → fees pay for the inference ${G(Math.floor(p.coverage) + "×")} over`);
  return p;
}

async function serve(o: Intake, journal: DeskJournal, overpay: Client, reopened = false): Promise<void> {
  console.log("\n" + B(`── task ${o.orderId}`) + D(`  ${stamp()} UTC`));
  console.log(G(`  deposit ${formatZec(o.depositZat)} ZEC in tx ${short(o.txid)} (mined at ${o.minedHeight}), memo decrypted with the desk's viewing key`));
  console.log(D(`  fee ${formatZec(o.feeZat)} + budget ${formatZec(o.budgetZat)}${o.excessZat ? ` (+${formatZec(o.excessZat)} above the desk's limit, held)` : ""} · invoice ${o.invoiceUrl}`));
  // Inference already spent on an earlier failed attempt of this task stays in the books.
  const before = reopened ? journal.lines().filter((r) => r.key === o.key && r.status === "failed").pop() : undefined;
  const shield = new Shield({ policy: taskPolicy(basePolicy, o.budgetZat), dataDir: DATA, sessionId: `task-${o.orderId}-${o.txid.slice(0, 8)}`, wallet: walletFromEnv() });
  // Shield writes a session state file only when it ALLOWS a payment: no file means the failed attempt sent nothing.
  if (reopened) journal.reopen(o.orderId, !existsSync(shield.statePath));
  else journal.claim(o); // before any work: this note can never start a second task
  console.log(D(`  ${reopened ? "re-opened by the owner (the failed attempt sent nothing)" : "claimed in the journal"} as ${o.key.slice(0, 12)}…:${o.key.split(":")[1]}`));

  const charges: OverpayCharge[] = [];
  const denied: string[] = [];
  let payoutTxid: string | undefined;
  let payoutZat = 0n;
  let networkFeeZat = 0n;
  let finalText = "";
  let error: string | undefined;
  let allowedAny = false;
  const onCharge = (c: OverpayCharge) => {
    charges.push(c);
    console.log(M(`  overpay order ${c.orderId.slice(0, 8)} · ${c.model} · ${c.inputTokens} in / ${c.outputTokens} out · charged ${usd(c.chargedCents)}`));
  };
  const onEvent = (e: AgentEvent) => {
    if (e.type === "tool_call" && e.name === "read_web_page") console.log(Y("  agent -> tool:   read_web_page ") + D(String((e.input as { url?: string })?.url)));
    if (e.type === "page") console.log(D(`    page ${e.found ? "fetched over HTTPS (untrusted text)" : "NOT available (404 to the agent)"}`));
    if (e.type === "tool_call" && e.name === "pay_zcash") {
      const i = e.input as Record<string, string>;
      console.log(Y("  agent -> shield: pay_zcash ") + D(i.zip321_uri ? shorten(i.zip321_uri) : `${i.amount} TAZ -> ${short(String(i.address))}${i.memo ? `  memo: "${i.memo}"` : ""}`));
    }
    if (e.type === "invalid_tool_input") console.log(R(`    x invalid tool input: ${e.error}`));
    if (e.type === "payment") {
      printDecision(e.result.decision);
      if (!e.result.decision.allow) {
        denied.push(...e.result.decision.reasons.map((r) => r.code));
        console.log(D("    -> never reached the wallet: nothing built, signed or broadcast"));
      } else if ((allowedAny = true) && e.result.executed) {
        payoutTxid = e.result.txid;
        payoutZat += BigInt(e.result.decision.totalZat);
        networkFeeZat += e.result.feeZat ?? 0n;
        console.log(G(`    -> PCZT verified by key, signed, broadcast: ${e.result.txid}`));
        console.log(D(`       ${explorerUrl(e.result.txid!)}`));
      } else console.log(R(`    -> allowed but not sent: ${e.result.error}`));
    }
  };

  const session = await overpay.spendSession({ listingId: OVERPAY_INFERENCE_LISTING, capCents: CAP_CENTS, expiresInSeconds: 900 });
  try {
    const run = await runAgent({
      model: overpayModel(session, { model: MODEL, onCharge, fallbackModel: FALLBACK }),
      shield,
      pages: {},
      fetchPage: (url) => fetchPage(url, { allowedHosts: HOSTS }),
      task: `A customer paid the desk for this task. Invoice: ${o.invoiceUrl} . Budget: ${formatZec(o.budgetZat)} ZEC. Open the invoice, pay exactly what it asks to the supplier it names, and report what you paid.`,
      execute: true,
      onEvent,
    });
    finalText = run.finalText;
  } catch (e) {
    // A model/Overpay failure after the payout must not lose the payout: the events above already recorded it.
    error = String((e as Error)?.message ?? e).slice(0, 200);
    console.log(R(`  agent stopped: ${error}`));
  } finally {
    await session.close().catch(() => undefined);
  }
  if (finalText) console.log(C("  agent -> customer: ") + shorten(finalText.replace(/\s+/g, " ")).slice(0, 300));

  const taskCents = charges.reduce((s, c) => s + c.chargedCents, 0);
  const inferenceCents = taskCents + (before?.inferenceCents ?? 0);
  const paid = payoutTxid !== undefined;
  journal.append({
    key: o.key,
    txid: o.txid,
    status: paid ? "paid" : "failed",
    orderId: o.orderId,
    depositZat: o.depositZat.toString(),
    feeZat: o.feeZat.toString(),
    budgetZat: o.budgetZat.toString(),
    payoutTxid,
    payoutZat: paid ? payoutZat.toString() : undefined,
    networkFeeZat: paid ? networkFeeZat.toString() : undefined,
    inferenceCents: +inferenceCents.toFixed(4),
    overpayOrders: [...(before?.overpayOrders ?? []), ...charges.map((c) => c.orderId)],
    retryable: paid ? undefined : !allowedAny,
    model: charges[0]?.model ?? MODEL,
    denied: denied.length ? [...new Set(denied)] : undefined,
    note: paid ? undefined : `invoice not paid${error ? ` (${error})` : denied.length ? " (Shield denied every payment the agent proposed)" : ""}; the whole deposit is held for refund and no fee is counted`,
  });
  console.log(
    paid
      ? G(`  DONE: invoice paid (${formatZec(payoutZat)} ZEC), fee ${formatZec(o.feeZat)} ZEC earned, ${charges.length} Overpay orders = ${usd(taskCents)} (cap ${usd(CAP_CENTS)})${before ? `, ${usd(inferenceCents)} with the failed attempt` : ""}`)
      : R(`  FAILED: nothing paid; deposit ${formatZec(o.depositZat)} ZEC held for refund; inference spent ${usd(taskCents)}${allowedAny ? "" : "; nothing was allowed, so the owner may re-open it: npm run desk -- retry " + o.orderId}`),
  );
}

/** Demo customer: an ordinary wallet payment with the order memo. No agent, no Shield: it is the customer's own money. */
function customerPay() {
  const i = argv.indexOf("customer");
  const url = argv[i + 1];
  const amount = argv[i + 2];
  if (!url || !amount) throw new Error("usage: npm run desk -- customer <invoice-url> <amount ZEC> [--id <8 hex>]");
  const id = arg("--id") ?? randomBytes(4).toString("hex");
  const memo = `shield-pay order=${id} invoice=${url}`;
  const uri = `zcash:${SERVICE}?amount=${formatZec(parseAmount(amount))}&memo=${encodeMemo(memo)}`;
  const customer = new ServiceWallet({ ...walletFromEnv().cfg, wallet: process.env.SHIELD_CUSTOMER_WALLET ?? "customer", identity: process.env.SHIELD_CUSTOMER_IDENTITY ?? "customer-identity.txt" });
  customer.sync();
  const txid = customer.payRequest(uri);
  console.log(`customer paid ${amount} TAZ to the desk, memo "${memo}"`);
  console.log(`txid ${txid}\n${explorerUrl(txid)}`);
}

async function main() {
  if (argv.includes("customer")) return customerPay();
  const journal = new DeskJournal(arg("--journal") ?? join(DATA, "journal.jsonl"));
  if (argv.includes("--pnl")) {
    printPnl(journal, await zecUsd());
    return;
  }
  if (!process.env.OVERPAY_API_KEY && existsSync(".env")) process.loadEnvFile(".env");
  const token = process.env.OVERPAY_API_KEY;
  if (!token) throw new Error("OVERPAY_API_KEY is not set (env or .env).");
  const overpay = new Client({ baseUrl: OVERPAY_BASE_URL, token });
  const unlock = acquireLock(join(DATA, "desk.lock"));
  process.on("exit", unlock);
  process.on("SIGINT", () => process.exit(0));

  const cfg: DeskConfig = { feeZat: parseAmount(FEE), maxBudgetZat: parseAmount(basePolicy.limits.perPayment), allowedHosts: HOSTS, minConfirmations: Number(arg("--confirmations") ?? 1) };
  const wallet = new ServiceWallet(walletFromEnv().cfg);
  console.log(B("Shield Pay Desk — hands-off loop") + D("   [Zcash testnet]"));
  console.log(D(`agent: ${MODEL} via Overpay, one spend session per task capped at ${usd(CAP_CENTS)} · fee ${FEE} ZEC per task · invoices only from: ${HOSTS.join(", ")}`));
  console.log(D(`to order: one shielded payment to ${short(SERVICE)} with memo "shield-pay order=<8 hex> invoice=<https url>" (budget = amount − fee)`));

  let served = 0;
  let lastSummary = "";
  const retryId = argv.includes("retry") ? argv[argv.indexOf("retry") + 1] : undefined;
  if (retryId) {
    // The order is rebuilt from the wallet (the journal stores no URL or memo): same note, same strict intake.
    const t = journal.tasks().find((r) => r.orderId === retryId && r.status === "failed");
    if (!t) throw new Error(`order ${retryId} is not a failed task`);
    wallet.sync();
    wallet.enhance();
    const seen = journal.seen();
    seen.keys.delete(t.key);
    seen.orderIds.delete(retryId);
    const o = intake(wallet.received(), cfg, seen).orders.find((x) => x.key === t.key);
    if (!o) throw new Error(`the deposit for order ${retryId} was not found in the wallet`);
    await serve(o, journal, overpay, true);
    printPnl(journal, await zecUsd());
    unlock();
    return;
  }
  const openedPath = join(DATA, "opened-at-height");
  for (let pass = 1; ; pass++) {
    wallet.sync();
    wallet.enhance(); // compact blocks carry no memos: fetch full transactions and decrypt them
    const tip = Number(/Height:\s*(\d+)/.exec(wallet.balance())?.[1] ?? NaN);
    if (cfg.fromHeight === undefined) {
      // First start: the desk opens at the current tip. Deposits mined earlier belong to earlier runs, not to this journal.
      if (!existsSync(openedPath)) {
        if (!Number.isFinite(tip)) throw new Error("could not read the chain tip from the wallet");
        mkdirSync(DATA, { recursive: true });
        writeFileSync(openedPath, String(arg("--from-height") ?? tip));
      }
      cfg.fromHeight = Number(readFileSync(openedPath, "utf8").trim());
      console.log(D(`desk opened at height ${cfg.fromHeight}: only deposits mined from there on are orders for this journal`));
    }
    const found = intake(wallet.received(), cfg, journal.seen(), Number.isFinite(tip) ? tip : undefined);
    const summary = `new orders ${found.orders.length} · refused ${found.rejected.length} · waiting for confirmation ${found.pending} · already in the journal ${journal.seen().keys.size}`;
    if (summary !== lastSummary) console.log("\n" + D(`[${stamp()} UTC] pass ${pass}: tip ${tip} · ${summary}`)); // idle passes with nothing new are not printed
    lastSummary = summary;
    for (const r of found.rejected) {
      journal.reject(r);
      console.log(R(`  refused ${short(r.txid)} (${formatZec(r.depositZat)} ZEC): ${r.reason}`) + D(` — ${r.detail}. Held for refund; no inference spent.`));
    }
    for (const o of found.orders) {
      await serve(o, journal, overpay);
      served++;
    }
    if (found.orders.length || found.rejected.length || pass === 1) {
      const price = await zecUsd();
      const p = printPnl(journal, price);
      const credits = await overpay.wallet().coreBalanceCents();
      const allowance = await allowanceAddress(token);
      const plan = reloadPlan({ creditsCents: credits, reloadBelowCents: RELOAD_BELOW, targetCents: RELOAD_TARGET, zecUsd: price, earnedNetZat: p.netFeesZat, network: basePolicy.network, allowanceAddress: allowance.address });
      console.log(B("── treasury"));
      if (!plan.needed) console.log(`  Overpay credits ${usd(credits)} ≥ reload line ${usd(RELOAD_BELOW)}: no reload needed`);
      else {
        console.log(`  Overpay credits ${usd(credits)} < reload line ${usd(RELOAD_BELOW)}: reload` + (plan.amountZec ? ` ${plan.amountZec} ZEC (≈ $${plan.usd!.toFixed(2)}, never more than the net fees earned)` : ""));
        if (plan.uri) console.log(D(`  to Overpay's allowance address for this account: ${shorten(plan.uri)} (credited after ${allowance.confirmations ?? 3} confirmations)`));
        console.log(Y(`  NOT SENT: ${plan.blocked ?? "sending the reload is not wired in this repo (it would be one more payment through Shield, with Overpay's address on the allowlist)"}`));
      }
    }
    if (argv.includes("--once") || (STOP_AFTER !== undefined && served >= STOP_AFTER)) break;
    await sleep(INTERVAL_S * 1000);
  }
  unlock();
}

main().catch((e) => {
  // Never print request objects or headers: an SDK error may carry them.
  console.error(R(`error: ${e?.name ?? "Error"}: ${String(e?.message ?? e).slice(0, 300)}`));
  process.exit(1);
});
