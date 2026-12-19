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
- **Challenge:** none recommended. The Unstoppable Open-Source Challenge asks for work built on
  Unstoppable's wallet codebase; Shield is built on zcash-devtool/librustzcash and does not touch the
  Unstoppable code, so entering it would be a stretch. (A project may enter one category plus one
  challenge and can win either, both or neither.)

## Commit to submit
Full hash (40 hex chars), filled in at submission time:
```
COMMIT: <run `git rev-parse HEAD` on the final pushed commit>
```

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
