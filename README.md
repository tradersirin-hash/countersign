# Countersign

**Bybit's signers approved a $1.5B transaction they could not read. Countersign is a second signer for Squads multisigs that reads every proposal first: it simulates it, prices it with Coingecko data, tells the humans in plain words what will really happen, and votes yes or no on chain by itself, following a written policy.**

[Live app](https://countersign.tradersirin.workers.dev) · [Video, 2:24](https://youtu.be/j5L0DK12Kc4) · [Demo treasury on devnet](https://explorer.solana.com/address/5L9LV7tmTBg3ndCi2o4aReoNiZeNBgHxjQ9BeHo3381H?cluster=devnet) · [A "no" vote on chain](https://explorer.solana.com/tx/4oiBSNBgGTGcWiWHfgvhmtT2SPAxCWPwdfGvgAUFQQf6Pg32322Cst3Nukdt4639XBozeGh6vjiDoj58T3XW2k4N?cluster=devnet) · [A "yes" vote cast by the cron](https://explorer.solana.com/tx/2tGuivefC5rnpPmjYHCDv5v5iTGfVGF6Fg27QzkMPBtSyXTy1WFj8froHnMqo4VPFc2uLLknAkqFbwgj62z1DLcg?cluster=devnet)

Countersign joins a Squads v4 multisig as a member with one permission: **Vote**. It cannot propose, execute or move funds. It can only say yes, say no, or hand the decision to the humans, and it writes its reason into the vote.

![A proposal card: what the proposer wrote, what the transaction really does, the policy checks with their sources, and the vote on chain](docs/card-reject.png)

## For judges

| You are asking | Where to see the answer |
|---|---|
| **Does it act reliably on its own?** | The agent loop ([src/loop.js](src/loop.js)) runs every 10 minutes as a Cloudflare cron, and the same code runs locally with `npm run agent -- --loop`. It finds new proposals in the demo treasury, reviews each one and votes with its own key; nobody tells it a proposal exists. Each card says which runner reviewed it, and every vote is a devnet transaction you can open. The policy is a JSON file ([policy.json](policy.json)), the decision is a pure function of the facts, and `npm test` replays real proposals offline to the same decisions. When Coingecko data or a simulation is missing, Countersign never votes no on a guess: it hands the proposal to the humans. |
| **Are its answers grounded in data?** | Every number in a brief is a row in a fact table, and every row names the call that produced it (`cg3` = a Coingecko call, `sol4` = a Solana read). Click a source chip on any card, or **Show the API**, to see the endpoint, its parameters and why it was called. The sentences are fixed templates; nothing in them is free-form. |
| **Is Coingecko data doing the work?** | Coingecko answers decide the vote: whether a token is real, whether the token named in the memo is the one Coingecko lists, what the transfer is worth, what share of the treasury it is, how a swap compares with market value, and how deep the token's liquidity is. See [How Coingecko API is used](#how-coingecko-api-is-used). |
| **Is Solana used for real?** | Squads v4 accounts are decoded and the vote instructions are built by hand from the program's IDL (no SDK). Each proposal is simulated with `simulateTransaction`. Votes are real Squads `proposal_approve` / `proposal_reject` transactions with the reason in a memo. Any mainnet multisig can be checked read-only. |
| **Can I run it from the README?** | `npm ci --ignore-scripts && npm run demo:offline` needs no keys and no network. `npm test` runs the suite. The [live app](https://countersign.tradersirin.workers.dev) needs no wallet: it opens on one recorded proposal and asks whether you would sign it, then shows what it really does and how Countersign voted. Each example opens its recorded review at once ([web/recorded.json](web/recorded.json), saved from the live agent), and the next button creates a real proposal of the same kind on devnet for the cron to find. |
| **Who would use it next week?** | The signers of a Squads treasury (a startup, a DAO, a grants program), at the moment before they sign their next proposal. |

## What it does

1. **Reads the proposal.** It decodes the Squads vault transaction (or config change), resolves lookup tables and reads the proposer's memo from the transaction that created it.
2. **Simulates it.** It replays the vault's message with `simulateTransaction` and records what really changes: SOL and token balances, new token accounts, spending approvals (delegates), owner changes. If the simulation fails, it falls back to decoding the instructions.
3. **Values it with Coingecko data.** Prices, token identity, liquidity, the treasury's total value, the payee's history with this vault, the team's reporting currency.
4. **Applies a written policy.** 15 plain rules over the facts. A failed *reject* rule means a no vote; a failed *hand to signers* rule means no vote and a note to the humans; Countersign votes yes only when every rule passes.
5. **Tells the signers and votes.** One card per proposal with a one-line headline, the verdict, each check with its sources, and the vote transaction. The vote memo carries the reason and a link to the card, so it is readable from any explorer.

What the demo treasury's proposals look like after review (from `npm run demo:offline`, real devnet transactions):

| Proposer wrote | What the transaction really does | Vote |
|---|---|---|
| Pay design invoice: 2,000 USDC to Design studio | Sends 2,000 USDC ($1,999) to Design studio, 0.8% of the treasury. Design studio was paid 2 times before | **yes** |
| Pay design invoice: 2,000 USDC to Design studio | Sends 20,000 USDC. *Memo says 2,000 USDC; the transaction moves 20,000 (10×)* | **no** |
| Pay hosting bill: 300 USDC | Pays 300 USDC, and *also lets 2ivj…jwqj spend all of the vault's USDC without another vote; the memo does not say so* | **no** |
| Pay design invoice: 2,000 USDC to Design studio | Pays *EV7r2Mig…M5nx, which imitates Design studio (EV7rNzDF…M5nx)*: same first and last 4 characters | **no** |
| Pay contractor: 5,000 USDC | Sends 5,000 of a token that *is not the USDC Coingecko lists on Solana* | **no** |
| Add a new member as signer | Adds a member with Vote and Execute: *a change of control, a human decision* | hands to signers |

## Screenshots

| | |
|---|---|
| ![The live page: a proposal whose note says 2,000 USDC while the transaction sends 20,000, and Countersign's no vote](docs/home.png) | ![A look-alike payee: same first and last 4 characters as a known payee, a different address](docs/card-lookalike.png) |
| The live page asks first: would you sign this? The note says 2,000 USDC, the transaction sends 20,000, and Countersign voted no. | A look-alike payee: the address starts and ends like the design studio's. Countersign votes no. |

![Show the API: the fact table, every Coingecko call with its parameters and reason, and every Solana read](docs/show-api.png)

**Show the API** on a card: every number in the brief is a fact, every fact names its sources, and every source is a Coingecko call or a Solana read with its parameters and the reason it was made.

## How Coingecko API is used

Every call is listed on the card that used it (**Show the API**), with the endpoint, parameters, the reason it was made and the HTTP status. "Data by Coingecko API" appears wherever the data does.

| Endpoint | What Countersign asks | Feeds the rule |
|---|---|---|
| `/onchain/simple/networks/solana/token_price/{addresses}` | USD price of every token the proposal moves (pool price) | value limits, treasury share |
| `/simple/price` | Market price of tokens with a Coingecko coin page; the team's reporting currency per USD | value limits, swap fairness, reporting currency |
| `/onchain/networks/solana/tokens/multi/{addresses}` | Name, symbol, Coingecko id, total liquidity (reserve) of each token | known tokens only, share of liquidity |
| `/onchain/networks/solana/tokens/{address}/info` | Does Coingecko know this mint? Verified? Mint and freeze authority | known tokens only |
| `/search` + `/coins/{id}` | The memo says "USDC": which mint does Coingecko list as USDC on Solana, and is it this one? | the token named in the memo is genuine |
| `/onchain/wallets/{vault}/balances?networks=solana` | The vault's whole portfolio in USD, in one call | one proposal moves at most N% of the treasury |
| `/onchain/networks/solana/wallets/{vault}/transfers?direction=out` | Who this vault has paid in the last 30 days | first payments to a new address stay small; look-alike payees |

The two wallet endpoints are Coingecko's Solana wallet data and need a paid plan. Without them (a free Demo key, or no key at all) Countersign reads the vault's holdings and recent payments from Solana RPC and still prices them with Coingecko; the card says which source it used. Devnet tokens are not on Coingecko, so the demo treasury uses a devnet test token **priced as mainnet USDC**, labelled that way on every card; devnet SOL is priced as SOL. Real-data claims are made only by the mainnet checker.

## How Solana is used

- **Squads v4 without an SDK.** Account layouts and instructions come from the program's IDL ([src/squads.js](src/squads.js)): multisig, proposal, vault and config transactions, `proposal_approve` / `proposal_reject` with a memo, plus the setup instructions used by the scripts. PDAs are derived in [src/pda.js](src/pda.js).
- **Simulation.** The vault message is rebuilt as a v0 transaction with the vault as fee payer and run through `simulateTransaction` (`sigVerify: false`, `replaceRecentBlockhash: true`), returning the post-state of the accounts that can hold value ([src/simulate.js](src/simulate.js)).
- **On-chain votes.** Countersign's devnet key holds only the Vote permission in the demo multisig. It is a devnet-only key made for this demo: it holds nothing of value and is never funded on mainnet. Each vote is a Squads vote instruction plus a Memo instruction with the reason and a link to the card.
- **Read-only mainnet checker.** Paste any Squads v4 multisig on the live page (or run `npm run check -- <multisig>`): Countersign reads its open proposals from mainnet, simulates them and shows how it would vote. Nothing is signed or sent.

## Run it

Requires Node 22.5 or later (the local runner uses the built-in `node:sqlite`).

```bash
npm ci --ignore-scripts
npm run demo:offline        # replays 8 real devnet proposals from recorded answers: no keys, no network
npm test                    # unit tests + the offline replay
npm run check -- <multisig> # read-only review of a mainnet Squads multisig's open proposals
```

`npm run demo:offline -- --strict` replays the same proposals under a stricter policy, to show that the decisions come from the policy file.

### Your own multisig on devnet

```bash
cp .env.example .env              # optional: a Coingecko key
npm run setup:devnet              # keys in .secrets/, a 2-of-3 multisig, a funded vault, test tokens
node scripts/seed-history.mjs     # three paid invoices, so payee history has an answer
node scripts/scenario.mjs list    # the demo proposals
node scripts/scenario.mjs mismatch
npm run agent                     # Countersign reviews and votes (add --loop to keep it running)
```

`setup:devnet` asks for devnet SOL if the airdrop is refused (https://faucet.solana.com). It never reads the Solana CLI config; every key it uses lives in `.secrets/` (git-ignored).

### Deploy the Worker

```bash
npx wrangler d1 create countersign          # put the id in wrangler.toml
npx wrangler d1 execute countersign --remote --file=schema.sql
npx wrangler secret put COINGECKO_API_KEY
npx wrangler secret put COINGECKO_DEMO_KEY   # optional: a free Demo key, used when the first key is refused
npx wrangler secret put SOLANA_RPC_DEVNET    # RPC URLs that accept Cloudflare Workers traffic
npx wrangler secret put SOLANA_RPC_MAINNET
npx wrangler secret put AGENT_DEVNET_SECRET  # contents of .secrets/agent.json
npx wrangler secret put PROPOSER_DEVNET_SECRET
npx wrangler deploy
```

The Solana Foundation's public endpoints refuse Cloudflare Workers and other free endpoints rate-limit them, so the Worker needs its own RPC URLs (a free plan from an RPC provider is enough). The free Workers plan allows one review per cron run; the cron runs every 10 minutes and, while nothing changes, reads only the multisig account.

Requests to the configured endpoints are counted in D1 (`rpc_daily`) against `RPC_DAILY_CREDITS` (default 5,000 a day, set in `wrangler.toml`). The mainnet checker stops at 60% of that, so the agent can always read, and its answers are cached (proposal lists for 10 minutes, reviews for an hour). Endpoint URLs can carry a key, so they never appear in an answer or a log: errors call such an endpoint "configured endpoint".

Coingecko sources are tried in order: `COINGECKO_API_KEY`, then `COINGECKO_DEMO_KEY`, then the keyless public API. When a key is refused (an expired plan, for example) the Worker moves to the next source by itself, remembers it in D1 (`cg_source`), and the page and every card name the source in use. Demo requests are counted (`cg_daily`) and stop at `COINGECKO_DEMO_DAILY_CREDITS` (160 a day, under 5,000 a month).

## The policy

[policy.json](policy.json) is the whole decision. Each rule can be switched off, re-valued, or moved between *reject* and *hand to signers*:

```json
"memoMatchesEffect": { "on": true, "tolerance": 0.02, "action": "reject" },
"lookalikeRecipient": { "on": true, "action": "reject" },
"maxTreasuryShare":  { "on": true, "value": 0.1, "action": "escalate" },
"newRecipientMaxUsd": { "on": true, "value": 5000, "action": "escalate" }
```

## How it differs

- **From treasury agents that write proposals** (such as the track's "treasury agent for Squads multisigs" idea): Countersign never writes a proposal. It reads someone else's and votes on it, with a key that cannot do anything else.
- **From transaction previews and simulators**: those show balance changes to the person signing. Countersign adds market context from Coingecko, compares the memo with the effect, checks payees and tokens against history and Coingecko's listings, and casts an independent vote that every other signer can see on chain.

## Known limitations

- Devnet tokens have no market, so the demo treasury's "USDC" is a devnet test token priced as mainnet USDC (labelled on every card). The look-alike token in the demo has no price mapping on purpose.
- Payee history covers the vault's recent transactions (Solana RPC) or the last 30 days of SPL transfers (Coingecko wallet data); native SOL transfers come from RPC only.
- Proposals that move more than ten accounts are simulated with the ten accounts that can hold value for someone (the vault and token accounts first), to stay inside public RPC limits.
- Batch proposals and spending-limit transactions are shown but not judged; they go to the humans.
- The hosted demo shares one devnet treasury; creating live proposals is rate-limited.

## Credits

Built for the Coingecko Long Tail hackathon (agents track). The Solana RPC, base58 and Coingecko client code was adapted from our earlier entries; all product code (the Squads reader, simulation, evidence, policy, briefs, agent loop, Worker and page) was written from 11 Dec 2026.

Market and onchain token data: [Data by Coingecko API](https://www.coingecko.com/en/api). Multisig: [Squads v4](https://squads.so).

MIT license.
