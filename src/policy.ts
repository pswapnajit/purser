import type { Fact, Ledger } from "./evidence.ts";

export interface Policy {
  monthlyBurnUsd: number; // what the team spends per month
  minRunwayMonths: number; // stablecoins must cover this many months
  maxAssetPct: number; // no single non-stable asset above this share of the treasury
  depegTolerancePct: number; // a stablecoin more than this far from $1 is a breach
  maxSellPctOfLiquidity: number; // one sale may use at most this share of the token's DEX liquidity
  maxQuoteDeviationPct: number; // block a swap whose quote is this much worse than the CoinGecko price
  minGtScore: number; // warn on held tokens with a lower GeckoTerminal trust score
}

export const DEFAULT_POLICY: Policy = {
  monthlyBurnUsd: 50_000,
  minRunwayMonths: 12,
  maxAssetPct: 40,
  depegTolerancePct: 1,
  maxSellPctOfLiquidity: 2,
  maxQuoteDeviationPct: 1.5,
  minGtScore: 30,
};

export function parsePolicy(input: Partial<Record<keyof Policy, unknown>> | undefined): Policy {
  const p = { ...DEFAULT_POLICY };
  for (const k of Object.keys(DEFAULT_POLICY) as (keyof Policy)[]) {
    const v = Number(input?.[k]);
    if (input && input[k] !== undefined && input[k] !== "" && Number.isFinite(v) && v >= 0) p[k] = v;
  }
  return p;
}

export interface Holding {
  mint: string;
  symbol: string;
  name: string;
  isStable: boolean;
  priced: boolean;
  decimals: number;
  amount: Fact;
  price?: Fact;
  value?: Fact;
  share?: Fact;
  liquidity?: Fact;
  gtScore?: Fact;
  mintAuthority?: string; // "yes" | "no" | unknown, as CoinGecko reports it
  freezeAuthority?: string;
  infoEvidence?: string;
  coingeckoId?: string | null;
}

export type CheckStatus = "pass" | "breach" | "warn";

export interface Check {
  id: string;
  rule: string;
  status: CheckStatus;
  // Text with {F12}-style placeholders; numbers are filled in from facts at render time.
  text: string;
  facts: string[];
}

export interface Leg {
  mint: string;
  symbol: string;
  reason: string; // placeholder text like the checks
  sellUsd: Fact;
  sellAmount: Fact;
  limitedByLiquidity: boolean;
  limitedByRoute?: boolean; // cut to the largest size a compact swap route can fill
}

export interface Assessment {
  total: Fact;
  stable: Fact;
  runway: Fact;
  checks: Check[];
  legs: Leg[];
  after?: { runway: Fact; stable: Fact };
}

const ref = (f: Fact) => `{${f.id}}`;
const SOL_MINT = "So11111111111111111111111111111111111111112";
const SOL_RESERVE = 0.1; // SOL kept in the vault
const MIN_SALE_USD = 25; // smaller sales aren't worth a proposal

export function assess(ledger: Ledger, holdings: Holding[], policy: Policy): Assessment {
  const priced = holdings.filter((h) => h.priced && h.value);
  const burn = ledger.policy("policy.burn", "Monthly burn (policy)", policy.monthlyBurnUsd, "usd");
  const minRunway = ledger.policy("policy.runway", "Minimum runway (policy)", policy.minRunwayMonths, "months");
  const maxPct = ledger.policy("policy.maxPct", "Max single-asset share (policy)", policy.maxAssetPct, "pct");
  const depegTol = ledger.policy("policy.depeg", "Depeg tolerance (policy)", policy.depegTolerancePct, "pct");
  const liqCap = ledger.policy("policy.liq", "Max share of liquidity per sale (policy)", policy.maxSellPctOfLiquidity, "pct");

  const values = priced.map((h) => h.value!);
  const total = ledger.derive("total", "Treasury value (priced holdings)", "usd", values, values.map((_, i) => `$${i + 1}`).join(" + ") || "0", (...v) => v.reduce((a, b) => a + b, 0));
  const stables = priced.filter((h) => h.isStable).map((h) => h.value!);
  const stable = stables.length
    ? ledger.derive("stable", "Stablecoin value", "usd", stables, stables.map((_, i) => `$${i + 1}`).join(" + "), (...v) => v.reduce((a, b) => a + b, 0))
    : ledger.policy("stable", "Stablecoin value (none held)", 0, "usd");
  const runway = ledger.derive("runway", "Stablecoin runway", "months", [stable, burn], "$1 ÷ $2", (s, b) => (b > 0 ? s / b : 999));

  // Shares
  for (const h of priced) h.share = ledger.derive(`share.${h.mint}`, `${h.symbol} share of treasury`, "pct", [h.value!, total], "$1 ÷ $2 × 100", (v, t) => (t > 0 ? (v / t) * 100 : 0));

  const checks: Check[] = [];

  // R1 runway
  checks.push({
    id: "runway",
    rule: "Runway",
    status: runway.value >= minRunway.value ? "pass" : "breach",
    text:
      runway.value >= minRunway.value
        ? `Stablecoins cover ${ref(runway)} of burn, above the ${ref(minRunway)} floor.`
        : `Stablecoins cover only ${ref(runway)} of burn at ${ref(burn)} a month; the policy floor is ${ref(minRunway)}.`,
    facts: [runway.id, minRunway.id, burn.id, stable.id],
  });

  // R2 concentration
  for (const h of priced.filter((h) => !h.isStable)) {
    const over = h.share!.value > maxPct.value;
    checks.push({
      id: `conc.${h.mint}`,
      rule: "Concentration",
      status: over ? "breach" : "pass",
      text: over
        ? `${h.symbol} is ${ref(h.share!)} of the treasury, above the ${ref(maxPct)} cap.`
        : `${h.symbol} is ${ref(h.share!)} of the treasury, within the ${ref(maxPct)} cap.`,
      facts: [h.share!.id, maxPct.id, h.value!.id],
    });
  }

  // R3 depeg
  for (const h of priced.filter((h) => h.isStable)) {
    const dev = ledger.derive(`depeg.${h.mint}`, `${h.symbol} distance from $1`, "pct", [h.price!], "|$1 − 1| × 100", (p) => Math.abs(p - 1) * 100);
    const bad = dev.value > depegTol.value;
    checks.push({
      id: `depeg.${h.mint}`,
      rule: "Peg",
      status: bad ? "breach" : "pass",
      text: bad
        ? `${h.symbol} trades at ${ref(h.price!)}, ${ref(dev)} off its peg; tolerance is ${ref(depegTol)}.`
        : `${h.symbol} holds its peg at ${ref(h.price!)}.`,
      facts: [h.price!.id, dev.id, depegTol.id],
    });
  }

  // R4 token risk flags (warnings: they do not trigger sales on their own)
  for (const h of priced.filter((h) => !h.isStable)) {
    const flags: string[] = [];
    if (h.mintAuthority === "yes") flags.push("its mint authority is still live, so supply can grow");
    if (h.freezeAuthority === "yes") flags.push("a freeze authority can freeze the treasury's tokens");
    if (h.gtScore && h.gtScore.value < policy.minGtScore) flags.push(`its GeckoTerminal score is ${ref(h.gtScore)}`);
    if (flags.length)
      checks.push({
        id: `risk.${h.mint}`,
        rule: "Token risk",
        status: "warn",
        text: `${h.symbol}: ${flags.join("; ")}.`,
        facts: h.gtScore ? [h.gtScore.id] : [],
      });
  }
  for (const h of holdings.filter((h) => !h.priced))
    checks.push({ id: `unpriced.${h.mint}`, rule: "Unpriced", status: "warn", text: `${h.symbol} has no CoinGecko price, so it is left out of every total.`, facts: [h.amount.id] });

  // Plan: sell enough to clear concentration breaches, then enough to restore runway.
  const legs: Leg[] = [];
  const need = Math.max(0, minRunway.value * burn.value - stable.value);
  const candidates = priced.filter((h) => !h.isStable && h.liquidity).sort((a, b) => b.liquidity!.value - a.liquidity!.value);
  // Never sell the last SOL: the vault needs some for token-account rent when it swaps.
  const sellable = (h: Holding) => Math.max(0, h.value!.value - (h.mint === SOL_MINT ? SOL_RESERVE * h.price!.value : 0));
  let remainingNeed = need;
  const planned = new Map<string, number>();
  for (const h of candidates) {
    const excess = Math.min(sellable(h), Math.max(0, h.value!.value - (maxPct.value / 100) * total.value));
    if (excess > 0) {
      planned.set(h.mint, excess);
      remainingNeed -= excess;
    }
  }
  for (const h of candidates) {
    if (remainingNeed <= 0) break;
    const already = planned.get(h.mint) ?? 0;
    const room = sellable(h) - already;
    const take = Math.min(room, remainingNeed);
    if (take > 0) {
      planned.set(h.mint, already + take);
      remainingNeed -= take;
    }
  }
  for (const h of candidates) {
    const wanted = planned.get(h.mint);
    if (!wanted || wanted < MIN_SALE_USD) continue;
    const cap = (liqCap.value / 100) * h.liquidity!.value;
    const limited = wanted > cap;
    const wantedFact = ledger.policy(`want.${h.mint}`, `${h.symbol} sale needed`, wanted, "usd");
    // Record the need as a derived fact so the cap is visible in the formula.
    const sellUsd = ledger.derive(
      `sell.${h.mint}`,
      `${h.symbol} to sell (USD)`,
      "usd",
      [wantedFact, liqCap, h.liquidity!],
      "min($1, $2 × $3 ÷ 100)",
      (want, lc, liq) => Math.min(want, (lc / 100) * liq),
    );
    const sellAmount = ledger.derive(`sellAmt.${h.mint}`, `${h.symbol} to sell (tokens)`, "tokens", [sellUsd, h.price!], "$1 ÷ $2", (u, p) => u / p);
    const overCap = h.share!.value > maxPct.value;
    legs.push({
      mint: h.mint,
      symbol: h.symbol,
      sellUsd,
      sellAmount,
      limitedByLiquidity: limited,
      reason:
        (overCap ? `Brings ${h.symbol} back toward the ${ref(maxPct)} cap` : `Moves value into stablecoins to rebuild runway`) +
        (limited ? `; capped at ${ref(liqCap)} of its ${ref(h.liquidity!)} DEX liquidity, so the rest waits for the next run.` : "."),
    });
  }
  // The "planned sale" helper facts are policy-like inputs; relabel them so the UI explains them.
  for (const l of legs) {
    const w = ledger.get(`want.${l.mint}`);
    if (w) w.formula = "computed by the planner: excess over the cap, then the runway gap, most liquid asset first";
  }

  const a: Assessment = { total, stable, runway, checks, legs };
  settle(ledger, a, burn, minRunway, "");
  return a;
}

/** Runway after the plan, and a plain statement when selling can't restore it. */
function settle(ledger: Ledger, a: Assessment, burn: Fact, minRunway: Fact, v: string) {
  const { stable, runway, legs, checks } = a;
  let after: Assessment["after"];
  if (legs.length) {
    const sold = legs.map((l) => l.sellUsd);
    const stableAfter = ledger.derive(`after.stable${v}`, "Stablecoins after the plan", "usd", [stable, ...sold], ["$1", ...sold.map((_, i) => `$${i + 2}`)].join(" + "), (...x) => x.reduce((p, q) => p + q, 0));
    const runwayAfter = ledger.derive(`after.runway${v}`, "Runway after the plan", "months", [stableAfter, burn], "$1 ÷ $2", (s2, b) => (b > 0 ? s2 / b : 999));
    after = { runway: runwayAfter, stable: stableAfter };
  }
  a.after = after;
  if (runway.value < minRunway.value) {
    const target = ledger.derive("runway.target", "Stablecoins the policy floor needs", "usd", [minRunway, burn], "$1 × $2", (m, b) => m * b);
    const reach = after?.runway ?? runway;
    const ok = reach.value >= minRunway.value - 1e-9;
    const gap = ledger.derive(`runway.gap${v}`, "Stablecoin gap left after the plan", "usd", [target, after?.stable ?? stable], "max(0, $1 − $2)", (t, s2) => Math.max(0, t - s2));
    const why = [
      legs.some((l) => l.limitedByLiquidity) && "some sales are capped by liquidity",
      legs.some((l) => l.limitedByRoute) && "some sales are cut to what one Squads transaction can route",
    ].filter(Boolean) as string[];
    checks.push({
      id: "runway.after",
      rule: "Runway after plan",
      status: ok ? "pass" : "breach",
      text: ok
        ? `The proposed sales restore runway to ${ref(reach)}.`
        : legs.length
          ? `Even after the proposed sales, runway reaches only ${ref(reach)}. This run's sales cannot close the remaining ${ref(gap)} gap (${why.length ? why.join("; ") : "there isn't enough sellable non-stable value"}, and stablecoins are never sold); the team needs new funds or a lower burn, or further sales in later runs.`
          : `There is nothing liquid to sell, so runway stays at ${ref(reach)}; the ${ref(gap)} gap needs new funds or a lower burn.`,
      facts: [reach.id, gap.id, target.id],
    });
  }
}

/** Recompute the outcome after legs were resized (e.g. cut to what a route can fill). */
export function resettle(ledger: Ledger, a: Assessment) {
  const burn = ledger.get("policy.burn")!;
  const minRunway = ledger.get("policy.runway")!;
  a.checks = a.checks.filter((c) => c.id !== "runway.after");
  ledger.drop(["after.stable", "after.runway", "runway.gap"]);
  settle(ledger, a, burn, minRunway, ".r");
}
