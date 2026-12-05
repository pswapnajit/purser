import { CoinGecko, type Plan } from "./cg.ts";
import { Ledger, type Evidence, type Fact } from "./evidence.ts";
import { assess, type Assessment, type Holding, type Policy } from "./policy.ts";
import { readHoldings, resolveTreasury, SolanaRpc, WSOL, type TreasuryAccount } from "./solana.ts";

export interface Snapshot {
  at: string;
  account: TreasuryAccount;
  policy: Policy;
  holdings: Holding[];
  hiddenDust: number;
  assessment: Assessment;
  facts: Fact[];
  evidence: Evidence[];
  attribution: string;
}

export interface Config {
  cgKey?: string;
  cgPlan: Plan;
  rpcUrl: string;
  fetchImpl?: typeof fetch;
}

const DUST_USD = 1;
const MAX_INFO_CALLS = 8;

export async function snapshot(address: string, policy: Policy, cfg: Config): Promise<{ snap: Snapshot; ledger: Ledger }> {
  const ledger = new Ledger();
  const rpc = new SolanaRpc(cfg.rpcUrl, ledger, cfg.fetchImpl);
  const cg = new CoinGecko({ key: cfg.cgKey, plan: cfg.cgPlan, fetchImpl: cfg.fetchImpl }, ledger);

  const account = await resolveTreasury(rpc, address);
  const { sol, solEv, tokens } = await readHoldings(rpc, account.vault);

  type Raw = { mint: string; amount: number; decimals: number; ev: Evidence; path: string };
  const raws: Raw[] = [];
  if (sol > 0) raws.push({ mint: WSOL, amount: sol, decimals: 9, ev: solEv, path: "result.value ÷ 1e9 (lamports to SOL)" });
  for (const t of tokens) {
    if (t.mint === WSOL) {
      const existing = raws.find((r) => r.mint === WSOL);
      if (existing) {
        existing.amount += t.amount;
        continue;
      }
    }
    raws.push({ mint: t.mint, amount: t.amount, decimals: t.decimals, ev: t.ev, path: t.path });
  }

  const [stables, market] = await Promise.all([
    cg.stablecoinIds(),
    raws.length ? cg.tokensMulti(raws.map((r) => r.mint)) : Promise.resolve([]),
  ]);
  const byMint = new Map(market.map((m) => [m.address, m]));

  const holdings: Holding[] = [];
  let hiddenDust = 0;
  for (const r of raws) {
    const m = byMint.get(r.mint);
    const a = m?.attrs;
    const symbol = r.mint === WSOL ? "SOL" : a?.symbol ?? r.mint.slice(0, 4) + "…";
    const priceNum = a?.price_usd != null ? Number(a.price_usd) : NaN;
    const priced = Number.isFinite(priceNum) && priceNum > 0;
    if (priced && r.amount * priceNum < DUST_USD) {
      hiddenDust++;
      continue;
    }
    if (!priced && holdings.filter((h) => !h.priced).length >= 10) {
      hiddenDust++;
      continue;
    }
    const amount = ledger.read(`amt.${r.mint}`, `${symbol} held`, r.amount, "tokens", r.ev, r.path);
    const h: Holding = {
      mint: r.mint,
      symbol,
      name: r.mint === WSOL ? "Solana" : a?.name ?? "Unknown token",
      isStable: !!(a?.coingecko_coin_id && stables.ids.has(a.coingecko_coin_id)),
      priced,
      decimals: r.decimals,
      amount,
      coingeckoId: a?.coingecko_coin_id ?? null,
    };
    if (priced && m) {
      h.price = ledger.read(`price.${r.mint}`, `${symbol} price (CoinGecko onchain)`, priceNum, "usd_price", m.ev, `data[${m.index}].attributes.price_usd`);
      h.value = ledger.derive(`value.${r.mint}`, `${symbol} position value`, "usd", [amount, h.price], "$1 × $2", (q, p) => q * p);
      const reserve = Number(a.total_reserve_in_usd);
      if (Number.isFinite(reserve) && reserve > 0)
        h.liquidity = ledger.read(`liq.${r.mint}`, `${symbol} DEX liquidity on Solana`, reserve, "usd", m.ev, `data[${m.index}].attributes.total_reserve_in_usd`);
    }
    holdings.push(h);
  }

  // Security data for the largest non-stable positions.
  const risky = holdings
    .filter((h) => h.priced && !h.isStable && h.mint !== WSOL)
    .sort((a, b) => b.value!.value - a.value!.value)
    .slice(0, MAX_INFO_CALLS);
  await Promise.all(
    risky.map(async (h) => {
      try {
        const { data, ev } = await cg.tokenInfo(h.mint, h.symbol);
        const at = data.data.attributes;
        h.mintAuthority = at.mint_authority;
        h.freezeAuthority = at.freeze_authority;
        h.infoEvidence = ev.id;
        if (typeof at.gt_score === "number") h.gtScore = ledger.read(`gt.${h.mint}`, `${h.symbol} GeckoTerminal score`, at.gt_score, "score", ev, "data.attributes.gt_score");
      } catch {
        /* recorded in the ledger; the token simply has no security data */
      }
    }),
  );

  holdings.sort((a, b) => (b.value?.value ?? -1) - (a.value?.value ?? -1));
  const assessment = assess(ledger, holdings, policy);
  return {
    ledger,
    snap: {
      at: new Date().toISOString(),
      account,
      policy,
      holdings,
      hiddenDust,
      assessment,
      facts: ledger.facts,
      evidence: ledger.evidence,
      attribution: "Data provided by CoinGecko",
    },
  };
}
