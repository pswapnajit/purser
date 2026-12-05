# Long Tail: AI Agents with CoinGecko Data — submission answers

**Public GitHub repository**
https://github.com/pswapnajit/purser

**Demo video**
https://youtu.be/8TS9wwK9BBM

**Project name and one-line pitch**
Purser: the treasury officer that can propose, but never spend. It watches a Squads multisig, tests it against your runway, concentration and peg policy, and drafts a price-guarded rebalance as a Squads proposal, with every number traceable to CoinGecko or onchain data. Live: https://purser.alibi-line.workers.dev

**What role does CoinGecko API play in your project?**
CoinGecko is Purser's price oracle, risk source and trade floor. One call to /onchain/networks/solana/tokens/multi prices every token in the vault: price_usd, total_reserve_in_usd (which caps each sale at 2% of the token's DEX liquidity) and coingecko_coin_id. /onchain/networks/solana/tokens/{address}/info gives mint authority, freeze authority and the GT score for the Token risk check. /coins/markets?category=stablecoins decides which holdings count toward runway and are peg-checked. The CoinGecko value is also the floor for every trade: a Jupiter route is blocked if it pays more than 1.5% below it, and otherwise the swap's onchain minimum output is set at or above the CoinGecko floor. Every response is recorded with its sha256, every figure is a fact read from a JSON path in it or computed from other facts, and the AI note can only cite those facts (a verifier rejects any draft that types a number). Click any number in the app to see the formula and the raw CoinGecko response.

**How does your project use Solana?**
It decodes the Squads v4 multisig account onchain (members, permissions, threshold, time lock, transaction index), derives the vault PDA and reads its SOL, SPL and Token-2022 balances. A sale becomes a real Squads v4 vaultTransactionCreate + proposalCreate wrapping a Jupiter swap whose signer is the vault; it checks the proposer has Initiate permission and that the transaction fits in 1,232 bytes, and cuts the sale to the largest size a compact route can fill. Each guarded swap is simulated from the vault (simulateTransaction) before anyone sees it. Signers propose from Phantom, Backpack or Solflare, or through a Solana Action (Blink) that re-quotes and re-checks the price guard at signing time. Nothing moves until the multisig approves. A Cloudflare cron re-checks watched treasuries every 30 minutes.

**Team members' X handles**
@DanteXPhoenix

**Any feedback on building with CoinGecko API?**
tokens/multi is the star: pricing a whole vault, with liquidity and the CoinGecko ID, in one request made the agent fast and cheap. Three wishes: a batch version of token info (security fields), so checking several positions is not one call each; a stablecoin flag on onchain token objects (I join against /coins/markets?category=stablecoins today); and the keyless GeckoTerminal endpoints return 429 to Cloudflare Worker IPs, so a free key is needed even for a quick hosted demo.
