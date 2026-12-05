# Purser

**The treasury officer that can propose, but never spend.**

Purser is an AI agent for teams whose money sits in a [Squads](https://squads.so) multisig on Solana. You give it a multisig address and a policy: monthly burn, minimum runway, maximum exposure to one token, peg tolerance. It prices every holding with CoinGecko onchain data and tests the policy. When a rule breaks, it drafts a sized sale that is checked against the CoinGecko price, and puts it in front of your signers as a Squads proposal. Nothing moves until the multisig approves.

- **Live app:** https://purser.alibi-line.workers.dev
- **Demo video (2 min):** https://youtu.be/8TS9wwK9BBM
- Built for the Long Tail hackathon (CoinGecko API × Superteam), AI Agents track. Everything here was built from 1 Dec 2026.

![Purser's verdict on a real Squads treasury](docs/run.png)

## Who it's for

Most startup and DAO treasuries on Solana sit in a Squads vault. Nobody's full-time job is watching them, so the bad news tends to arrive late. Examples: runway has quietly dropped below a year, the treasury has drifted to 70% of one token, or a stablecoin has slipped off its peg. Purser is the part-time treasurer that checks every 30 minutes. It explains the problem in plain words and hands the signers a ready proposal. It can't spend the money itself.

## What makes it trustworthy

Two failure modes make an AI treasurer dangerous: made-up numbers and bad trades. Purser is built so neither can reach a signer.

1. **It never types a number.** Every API response is recorded as evidence (with its sha256). Every figure is a *fact*, either read from a JSON path in that evidence or computed from other facts by a named formula. The model writes words and cites facts as `{F12}` placeholders. A verifier rejects any draft that types a digit, `$` or `%`, cites an unknown fact, or names a token the treasury doesn't hold. A rejected draft gets one retry, then falls back to a template. Click any number in the app to see where it came from, back to the raw response.
2. **It won't sell below the market.** Before a sale is shown, Purser compares the best Jupiter route with the CoinGecko price. If the route pays more than the policy allows below CoinGecko (1.5% by default), the sale is blocked. Otherwise the swap's onchain minimum output is set at or above the CoinGecko floor, so a bad fill fails instead of executing. The exact swap is then simulated from the vault.
3. **It can propose, never spend.** A sale becomes a Squads vault transaction plus a proposal, signed by any member with Initiate permission. Execution still needs your threshold of signers.
4. **It says what it can't fix.** Sales are capped at a share of each token's DEX liquidity (2% by default), and stablecoins and a small SOL reserve are never sold. If the plan can't restore runway, Purser says so and names the remaining gap.

## How it works

```
Squads multisig address
  │
  ├─ Solana RPC ───────── multisig account (members, threshold, permissions), vault balances
  ├─ CoinGecko API ────── price, liquidity, CoinGecko ID for every token (one call)
  │                       token security (mint/freeze authority, GT score) for the largest positions
  │                       stablecoin category to tell stables apart
  ├─ Policy ───────────── runway · concentration · peg · token risk · unpriced holdings
  ├─ Planner ──────────── sell the excess over the cap, then cover the runway gap,
  │                       most liquid asset first, each sale capped by DEX liquidity
  ├─ Price guard ──────── Jupiter quote vs CoinGecko price → block, or set slippage so
  │                       the onchain minimum stays at or above the CoinGecko floor
  ├─ Vault dry-run ────── simulateTransaction of the swap as the vault
  ├─ Note ─────────────── Claude Haiku 5.5 writes words with {F#} placeholders → verifier
  └─ Propose ──────────── Squads vaultTransactionCreate + proposalCreate, signed in your
                          wallet or through a Solana Action (Blink)
```

Every 30 minutes a Cloudflare cron re-checks each watched treasury. When a treasury newly needs action, it posts to a webhook (Discord or Slack). Runs are kept for 30 days with all their evidence, so any past verdict can be audited.

| | |
|---|---|
| ![Every number opens its provenance](docs/fact.png) | ![A guarded sale, ready to propose](docs/legs.png) |
| Click a number: formula, inputs, and the evidence it was read from. | Each sale: CoinGecko value, best quote, shortfall, onchain minimum, vault dry-run. |

## How CoinGecko API is used

CoinGecko is Purser's price oracle and risk source. Every dollar figure in a run traces back to one of these responses.

| Endpoint | What Purser uses it for |
|---|---|
| `GET /onchain/networks/solana/tokens/multi/{addresses}` | One call prices every token in the vault: `price_usd`, `total_reserve_in_usd` (used to cap each sale's size), `coingecko_coin_id`, name and symbol. |
| `GET /onchain/networks/solana/tokens/{address}/info` | Token security for the largest positions: mint authority, freeze authority and GeckoTerminal score feed the *Token risk* check. |
| `GET /coins/markets?category=stablecoins` | The stablecoin category. A holding counts toward runway only if its `coingecko_coin_id` is in it, and its price is then checked against the peg rule. |

The CoinGecko price is also the floor for every trade. A Jupiter quote is accepted only if it pays within the policy tolerance of the CoinGecko value, and the swap's onchain minimum output is derived from it.

Plans: the live app runs on a free Demo key (`COINGECKO_PLAN=demo`, `x-cg-demo-api-key`). `pro` takes an Analyst/Lite/Pro key (`x-cg-pro-api-key`). `public` needs no key and uses the keyless GeckoTerminal endpoints with the same shapes, so anyone can try Purser locally in a minute. CoinGecko data is attributed next to every place it is shown, following the [attribution guide](https://brand.coingecko.com/resources/attribution-guide).

## How Solana is used

- **Onchain reads:** decodes the Squads v4 multisig account (members, permissions, threshold, time lock, transaction index), derives the vault PDA, and reads its SOL and SPL / Token-2022 balances.
- **Programs:** builds a real Squads v4 `vaultTransactionCreate` + `proposalCreate` transaction (via `@sqds/multisig`) wrapping a Jupiter swap whose signer is the vault. It checks the proposer is a member with Initiate permission and that the transaction fits in 1,232 bytes.
- **Simulation:** each guarded swap is simulated as the vault (`simulateTransaction`, `sigVerify: false`) before it's shown. The result is displayed with its compute units.
- **Wallets:** a signer proposes from the page with Phantom, Backpack or Solflare (`signAndSendTransaction`).
- **Actions / Blinks:** every guarded sale is also a Solana Action at `/api/actions/propose/<run>/<sale>` (with `/actions.json`), so a signer can propose from any Blink client, e.g. a link pasted in the team chat. The Action re-quotes and re-checks the price guard at signing time and refuses runs older than 30 minutes.

## Run it locally

Needs Node 20+.

```bash
git clone https://github.com/pswapnajit/purser && cd purser
npm install
cp .env.example .dev.vars
```

The defaults in `.dev.vars` need no keys at all (`COINGECKO_PLAN=public`, local RPC relay). The public Solana RPC refuses Worker traffic, so start the relay in a second terminal:

```bash
npm run relay
```

Then:

```bash
npm run dev
```

Open http://localhost:8787 and press **A 2-of-11 treasury, 90% in one token**, or paste any Squads multisig address.

For the full setup, fill in `.dev.vars`:

| Variable | |
|---|---|
| `COINGECKO_API_KEY` + `COINGECKO_PLAN` | `pro` for an Analyst/Lite/Pro key, `demo` for a free Demo key. |
| `HELIUS_API_KEY` | Free at [helius.dev](https://dashboard.helius.dev). Replaces the relay. |
| `ANTHROPIC_API_KEY` | Lets Claude write the note. Without it Purser uses its template, which goes through the same verifier. |
| `ALERT_WEBHOOK_URL` | Discord or Slack webhook for alerts from watched treasuries. |

Tests and type check:

```bash
npm test && npm run check
```

### Deploy your own

```bash
npx wrangler kv namespace create JOURNAL   # replace the JOURNAL id in wrangler.toml with yours
npx wrangler secret put COINGECKO_API_KEY
npx wrangler secret put HELIUS_API_KEY
npx wrangler secret put ANTHROPIC_API_KEY
npm run deploy
```

## Project layout

```
src/evidence.ts   Ledger: evidence (sha256), facts, formulas, formatting
src/cg.ts         CoinGecko API client (records every response)
src/solana.ts     Squads multisig decoding, vault holdings
src/treasury.ts   Snapshot: holdings → facts
src/policy.ts     Policy checks and the sale planner
src/propose.ts    Price guard (Jupiter vs CoinGecko), Squads proposal, wallet swap
src/note.ts       Claude note, placeholder verifier, template
src/run.ts        One agent run, end to end
src/worker.ts     API, Solana Actions, cron loop (Cloudflare Worker)
ui/app.ts         The page
test/             Policy, planner, provenance and verifier tests
```

## Limits

- Purser reads vault index 0, the default Squads vault.
- It sells into USDC only, and prices only tokens CoinGecko lists onchain. Unpriced tokens are shown and left out of every total, never guessed.
- It is a tool for signers, not financial advice. Every proposal still needs your multisig's approval.

## License

MIT. Market and onchain data provided by [CoinGecko API](https://www.coingecko.com/en/api?utm_source=purser&utm_medium=referral). Swap routes by [Jupiter](https://jup.ag).
