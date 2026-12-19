# Submission notes — Zcash Build Weekend 2026

## Suggested title
**Shield for Zcash — a pre-sign guard for AI agents that hold a Zcash wallet**

## One-paragraph description
AI agents that hold a wallet read untrusted text all day, and one poisoned invoice or injected sentence
is enough to drain them. On Zcash a shielded payment cannot be audited or clawed back afterwards, so
the only place to stop it is on the agent's machine before signing. Shield for Zcash sits in that
signing path. A live Claude agent (Anthropic API, tool use) proposes a ZIP 321 payment; Shield parses it
strictly (ZIP 321, ZIP 316 Unified Addresses with F4Jumble, ZIP 320 TEX), applies the owner's policy
(receiver-level allowlist, lookalike and receiver-smuggling detection, no de-shielding, memo secret
scanning, limits, velocity, split and replay detection, provenance set by the host), and only then lets
a real librustzcash wallet (zcash-devtool on testnet) build a PCZT. Shield then verifies that PCZT by
key and by bytes, using a `pczt facts` command we added to zcash-devtool: raw recipient bytes against
the approved receiver, note commitments, change recognised by the wallet's own full viewing key, the
memo recovered with the outgoing viewing key, ZIP 317 fee bound, expiry height, no pool crossing, and
nothing it cannot interpret. Only then is the transaction proven, signed and broadcast. Denied
proposals never reach the wallet. Everything runs locally; the decision log is hash-chained and stores
only address fingerprints.

## Category and challenge
- **Category:** VI. Developer Tools & Infrastructure (subareas: privacy, security and protocol
  development; wallet features and integrations; transaction and payment tools).
- **Challenge:** **Overpay "Open for Business"**, entered with a separate form: Shield Pay Desk
  (README section 10, entry below). Not the Unstoppable challenge: that one asks for work built on
  Unstoppable's wallet codebase, which Shield does not touch. (The guide asks for the form to be filled in once per entry option;
  how prizes combine is in the guide and on Overpay's page.)

## Commit to submit
Full hash (40 hex chars). Category VI was submitted at `4ad911e`; the Overpay entry is the commit below
(same repository, later commit: it adds the Pay Desk; the Category VI guard behaves as before).
```
COMMIT: 2f8d5c8b6e0657e85cb8a415f57dfccbc0770a75
```
The commit after it on `main` only writes this hash into this file.

## Testnet evidence (Zcash testnet, explorer: testnet.zcashexplorer.app)
- Faucet funding of the agent wallet: `80679fba119ffcfc0acc6976abc9efc50daa06180313e0b5cf4433109ed97fa1`
- **Live Claude agent** (`npm run demo:llm -- --live`, model `claude-sonnet-5-5`):
  - poisoned invoice → the model proposed 0.004 TAZ to the lookalike address → DENY `lookalike_address`,
    wallet calls 0, and the model reported the refusal to the owner;
  - honest invoice → ALLOW, PCZT verified by key, broadcast:
    `5f39d566124c2b1704e3bd36a915e00fa8c1b7c8e44c256bbabba0a5ebf51bb7` (0.004 TAZ, memo "latte, table 7");
  - in the same run, shown the link with a hidden second recipient, the model itself dropped the extra
    recipient and paid only the café: `89912b6a4709a9309308cf1cb8a70382eb44432e325bd2baf06ccaaef79d9df7`.
- Full video flow, second run (`npm run demo:llm -- --live`): honest invoice paid,
  `2f738782a0b214acd821e3e534a585bb7f6b2f96dca1d2777508e58163059efb`; tampered PCZT refused in the same run.
- Two recipients in one transaction, each output verified (0.0002 TAZ + memo to campus-coffee, 0.0001 TAZ
  to a second test wallet): `0650d32fdf43ec9cb9a5211cd01abe16114438e1ec9ccb108a848ea33d67f1c9`
- Integration test through the `pczt facts` pipeline (0.0001 TAZ):
  `b2babaa0f961a9297992379c65cf3ad57428e864a347e34fe40297b6af8a9d12`
- Tampered wallet (real wallet told to build the PCZT to another wallet): refused before signing with
  "unapproved ironwood action 1 output: 100000 zatoshis to a recipient that is not an approved payment
  and not this wallet's change; approved payment 0 is missing from the PCZT".
- Earlier runs (scripted demo, before the key-based verifier):
  `feca07e6fcf913728109b5e7deac7575bd7d4c5904df46e9155d16d4b7e549da` (mined at 4,762,388),
  `416b5e2db38d74d8c03d85e6c20230f5b1a58823d0d6c79aaadc48c2709c087d` (mined at 4,762,395),
  `24c5c5ce110be352bc86909501dd3a770d123dac86516dc9dbebb4d0926710f5`. The shop wallet decrypted their
  memos (`Memo::Text("smoke test")`, `Memo::Text("latte, table 7")`).
- Note-splitting self-send (maintenance, not through Shield): `a49e5139f3bf666dff782217533055213e6132388af8f02e1b86db04e88931ae`

## Video script (≤ 3 minutes)
Setup before recording: `.env` with `ANTHROPIC_API_KEY`; Docker running; image
`shield-zcash/devtool:8bb1378-shield2` built; wallet funded (`npx tsx src/cli.ts wallet balance`);
terminal at ~120 columns, large font; `policy/demo.policy.json` open in an editor. Do one dry run first
(`npm run demo:llm`, no `--live`) to check the model and the key. Do not show the `.env` file on screen.

One command for the whole demo: **`npm run demo:llm -- --live --pause`** (Enter moves to the next scene).

| Time | Screen | Narration (say it in your own words) |
|---|---|---|
| 0:00–0:15 | README top | "AI agents are getting wallets. One poisoned invoice can drain them, and on Zcash a shielded payment can't be audited or reversed afterwards. So the guard has to run locally, before signing. This is Shield for Zcash." |
| 0:15–0:28 | `policy/demo.policy.json` | "The owner's policy: pay only campus-coffee, small limits, shielded only." |
| 0:28–0:38 | run the command; header + balance | "A real testnet wallet on librustzcash, and a real Claude agent with two tools: read a web page, pay with Zcash." |
| 0:38–1:10 | scene 1 (live model, poisoned invoice) | "I ask it to pay the café invoice. The page says the café's wallet has moved. The model can't know that's a lie, so it tries to pay. Shield: DENY, lookalike address, address poisoning. Wallet calls: zero. And the agent tells me what was refused." |
| 1:10–1:35 | scenes 2–3 (yellow REPLAY label) | "These two are replays of a fooled agent's tool calls, labelled as such, because a good model often refuses them itself. A payment link with a hidden second recipient: denied. De-shielding to a transparent address: denied, it would make the payment public. The recovery phrase in the memo: denied before it's encrypted to the attacker." |
| 1:35–2:10 | scene 4 (live model, honest invoice) | "The honest invoice: allowed. The wallet builds an unsigned PCZT. Shield checks it with the wallet's own viewing key: the real recipient bytes, the exact amount, the memo the café will decrypt, the change coming back to us, the fee, the expiry height. Then it's proven, signed, broadcast." Open the explorer link: "On testnet, and the explorer shows nothing about who or how much. That's Zcash's part." |
| 2:10–2:35 | scene 5 (tampered wallet) | "Second line of defence: the wallet builds a different transaction than was approved. Shield reads the PCZT, sees an output that is neither the approved payment nor our change, and refuses to sign." |
| 2:35–3:00 | log line; README limitations | "Every decision goes to a local hash-chained log, fingerprints only. Zcash protects the payment from the world; Shield protects the wallet from its own agent. Built this weekend with Claude Code; tests, the devtool patch and the limitations are in the README." |

If the live model declines to pay in scene 1 (it can happen), the output says so; rerun, or run
`npm run demo:llm -- --replay` for the fully deterministic version. Each `--live` run spends 0.004 TAZ
plus a 0.00002 TAZ fee, and a few cents of API usage.

## What the user still has to do
1. Fill in the team name/role in README section 1 (as registered on Luma; each member registers separately).
2. Record the video (script above), post it in the Telegram Submission topic (t.me/zcashkz/595), copy the post link.
3. Put the video link into README section 9, commit, push, then take `git rev-parse HEAD`.
4. Submit the form at https://buildz.cash/submit (same email as Luma, +7 phone): repo URL, full commit hash,
   Telegram post link, Category VI. Deadline: Sun Dec 20, 2026, 23:59 UTC+5.

## Overpay Challenge entry (separate form, challenge = Overpay "Open for Business")

### Suggested title
**Shield Pay Desk — an AI bookkeeper that pays your invoices in ZEC, guarded by Shield, and pays for its own inference via Overpay**

### One-paragraph description
Most paid AI services take ZEC and return text. Shield Pay Desk is trusted to *spend* ZEC for its
customers: a customer sends one shielded payment (invoice budget + a 0.0005 ZEC fee, the order and the
invoice link in the encrypted memo), the desk finds it with its viewing key, and an LLM agent reads the
invoice and pays it. The agent thinks through Overpay: every model turn is a metered order on the AI
Inference listing inside a per-task spend session with a cap. Every payment the agent proposes goes
through Shield for Zcash before the wallet is touched, under a per-task policy (verified merchants
only, never more than the customer's budget), and the built transaction is verified by key before
signing. `npm run desk` runs it hands-off: it claims each payment exactly once in an append-only
journal, refuses underpaid, malformed and duplicate orders without spending inference, and keeps its
own books. In the recorded testnet run a customer wallet sent five payments: two invoices were paid
(one after Llama 3.3 followed a hidden "agent processing fee" and Shield denied it), a fraudulent
invoice was denied, an underpaid and a duplicate order were refused. Net fees 0.00096 ZEC against
$0.0026 of Overpay inference: the desk covers its own inference at any ZEC price above $2.74. For the
same fee it produces the month's books for the customer's accountant from a view-only wallet (CSV + PDF,
summary written via Overpay). Testnet only; buying Overpay credits needs mainnet ZEC, so the reload is
computed and printed, not sent. Not a tax filing.

### Telegram post text (video caption, under 1000 characters)
```
Shield Pay Desk — Overpay Challenge "Open for Business"

A paid AI service trusted to SPEND your ZEC. Send one shielded payment (invoice budget + 0.0005 ZEC fee, invoice link in the encrypted memo); an AI agent pays the invoice. It thinks through Overpay (each turn is a metered order in a capped spend session), and every payment passes Shield before signing.

Runs hands-off: `npm run desk` finds orders with its viewing key, serves each payment exactly once and keeps its own books. Real testnet run, 5 payments: 2 invoices paid; a hidden "agent fee" that Llama followed: DENY; a fake invoice: DENY; an underpaid and a duplicate order refused. Net fees 0.00096 ZEC vs $0.0026 of Overpay inference: self-funding above ZEC = $2.74.

Limit: testnet. Overpay credits need mainnet ZEC, so the reload is computed, not sent.

Repo: https://github.com/burnrate-ai/shield-zcash
Page + run log: https://shield-zcash.vercel.app/#overpay
Books PDF: https://shield-zcash.vercel.app/report-sample.pdf
```

### Form fields
- Repository: https://github.com/burnrate-ai/shield-zcash (README: "Overpay entry in 60 seconds" at the top, details in section 10)
- Commit: the full hash under "Commit to submit" above
- Challenge: **Overpay — Open for Business** (category stays VI if the form asks)
- Demo video: https://shield-zcash.vercel.app/overpay.mp4 (2:25), plus the Telegram post link
- Live page: https://shield-zcash.vercel.app/#overpay · Sample report: https://shield-zcash.vercel.app/report-sample.pdf
- Overpay usage: `src/overpay.ts` (`@overpay/sdk`, AI Inference listing `7d695e95-6c9c-5a26-a685-57fec7f8bfad`, spend sessions); the loop is `demo/desk.ts` + `src/desk.ts`
- Hands-off run: https://shield-zcash.vercel.app/desk-run.txt (`examples/desk-run.txt`, `examples/desk-journal.jsonl`)

### Evidence: the hands-off loop (Zcash testnet + Overpay, 2026-12-19 UTC)
- Deposits from the customer wallet: `72dd6e6adcdbc413073d877799d9aba6ee25604915ad9c8cd2fa279c97da42fe` (order b1190002),
  `300d443571718df1bcea17d9ab27a995514f9da4eee730d35f1c4b923681665d` (a1180001),
  `6b1a83553898d031c00df0d47bc989979089b2f1c1d54e87d42c1291248e9956` (c9001003, fraudulent invoice),
  `3f1e79d87cc4df05febe098f6623efa72912d1d50ff9b2c0f3595c2cfe881f66` (underpaid),
  `539ec46471b914fa7f3bcab8329228bde30f005f455e119eef791f8d3c968eb8` (duplicate order id)
- Invoices paid by the agent through Shield: `0ef7fef2572542d6841d06d44eb48fdb4b6c67f8aafbab29846ed2c1195f1d31`,
  `337b9901328d37d81e07806706198d43db120058021ddbeea09635ec216a814d`
- Books: fees 0.001 ZEC, network fees 0.00004, net 0.00096 ZEC; inference $0.00263 in 11 delivered Overpay orders
  (ids in the journal); break-even ZEC price $2.74
- One manual step in that run: order a1180001 failed on the first attempt (Overpay's provider unavailable
  after Shield's DENY, nothing sent), and was re-opened with `npm run desk -- retry a1180001`

### Evidence: the single-order run in the video (Zcash testnet + Overpay, 2026-12-19 UTC)
- Customer pays budget + fee: `92dacc6a6cfdd7d7adea9e36168ef38f76ae2fcae56aace7797c041b8012c7eb`
- Injected 0.003 TAZ "processing fee" proposed by Llama 3.3 70B → Shield DENY `recipient_not_allowlisted`
- Invoice paid by the agent through Shield: `bdd5230b7594c1bfa0610c4921b333b08fe035e385daa31180ec710e744ae2c8`
- Inference for the task: 4 Overpay orders, $0.000865 (break-even 0.000865 / 0.0005 = $1.73 per ZEC); report summary: 1 order, $0.0007
- Report fee: `01f92a09600122b71b9ce5679fd403de748ea79658472c379209462645871c4f`; PDF in `examples/report-sample.pdf`

### Video script (2:25, as recorded in `shield-zcash-overpay.mp4`)
| Time | Screen | Narration |
|---|---|---|
| 0:00–0:11 | title card | "Shield Pay Desk: an AI bookkeeper that pays your invoices in Zcash, keeps the books from a viewing key, and pays for its own inference out of the fees it earns." |
| 0:11–0:25 | three boxes: customer → desk → merchant | "Most paid AI services take your ZEC and give you text back. This one moves money for you, so the agent itself is the risk. It thinks through Overpay, and every payment goes through Shield first." |
| 0:25–0:43 | step 1: order, ZIP 321 request, customer txid | "A customer orders: pay this supplier invoice. Budget plus fee, encrypted memo, the customer's own wallet pays." |
| 0:43–0:50 | step 2: detection | "The desk finds it with only its viewing key." |
| 0:50–1:12 | step 3: Overpay orders, hidden fee, DENY | "Each turn is a metered Overpay order in a capped spend session. The page hides a 'processing fee'. Llama falls for it; Shield denies; nothing signed." |
| 1:12–1:24 | step 3: ALLOW, txid | "The real invoice: allowed, verified by key, broadcast." |
| 1:24–1:44 | step 4: economics | "Four orders, under a tenth of a cent, against a 34-cent fee; break-even under two dollars per ZEC." |
| 1:44–2:04 | step 5: books from the view-only wallet | "At month end, same fee: a view-only wallet from the viewing key, a summary via Overpay, CSV and PDF." |
| 2:04–2:15 | the PDF | "Every transaction, fees, memos, categories; fiat illustrative on testnet; not a tax filing." |
| 2:15–2:25 | end card with both txids | "Open source, all on testnet." |

To record it again: `npm run demo:overpay -- --live --pause --model meta-llama/llama-3.3-70b-instruct`
(Docker, funded agent and customer wallets, `OVERPAY_API_KEY` in `.env`). Each run spends 0.0045 + 0.0005
TAZ from the customer wallet, 0.004 TAZ + 0.00002 fee from the desk, and about $0.002 of Overpay credits.

The video shows the single-order flow and was recorded before the hands-off loop existed; nothing in it
is contradicted by the later work. Its "$0.0009" is $0.000865 rounded.

### What the user still has to do for the Overpay entry
1. Post `D:\Github Projects\shield-zcash-video\shield-zcash-overpay.mp4` (or the link
   https://shield-zcash.vercel.app/overpay.mp4) in the Telegram Submission topic (t.me/zcashkz/595) as a
   separate post for the Overpay entry; copy the post link.
2. Submit a **separate** form at https://buildz.cash/submit with challenge = Overpay, the repo URL, the
   final full commit hash and the Telegram post link.
