import { Connection, VersionedTransaction } from "@solana/web3.js";
import type { Plan } from "./cg.ts";
import type { Fact } from "./evidence.ts";
import { writeNote, type NoteResult } from "./note.ts";
import type { Policy } from "./policy.ts";
import { buildWalletSwap, priceGuard } from "./propose.ts";
import { snapshot, type Snapshot } from "./treasury.ts";

export interface Env {
  COINGECKO_API_KEY?: string;
  COINGECKO_PLAN?: Plan;
  SOLANA_RPC_URL?: string;
  HELIUS_API_KEY?: string;
  ANTHROPIC_API_KEY?: string;
  ANTHROPIC_MODEL?: string;
  ALERT_WEBHOOK_URL?: string;
}

export interface LegGuard {
  symbol: string;
  ok: boolean;
  reason: string;
  quoteUsd: Fact;
  deviation: Fact;
  minOut: Fact;
  slippageBps: number;
  route: string;
  dryRun?: { ok: boolean; error?: string; units?: number };
}

export interface Run extends Snapshot {
  id: string;
  trigger: "manual" | "schedule";
  guards: LegGuard[];
  note: NoteResult;
  noteRendered?: string;
  status: "ok" | "action" | "warn";
  ms: number;
}

export function rpcUrl(env: Env) {
  if (env.HELIUS_API_KEY) return `https://mainnet.helius-rpc.com/?api-key=${env.HELIUS_API_KEY}`;
  return env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com";
}

export async function runAgent(address: string, policy: Policy, env: Env, trigger: Run["trigger"], f: typeof fetch = (i, o) => fetch(i, o)): Promise<Run> {
  const t0 = Date.now();
  const plan: Plan = env.COINGECKO_PLAN ?? (env.COINGECKO_API_KEY ? "pro" : "public");
  const { snap, ledger } = await snapshot(address, policy, { cgKey: env.COINGECKO_API_KEY, cgPlan: plan, rpcUrl: rpcUrl(env), fetchImpl: f });

  // Guard every proposed sale against the CoinGecko price before anyone sees it.
  const guards: LegGuard[] = [];
  const connection = new Connection(rpcUrl(env), { commitment: "confirmed", fetch: f as any });
  for (const leg of snap.assessment.legs) {
    const h = snap.holdings.find((x) => x.mint === leg.mint)!;
    try {
      const g = await priceGuard(
        { mint: leg.mint, symbol: leg.symbol, decimals: h.decimals, sellAmount: leg.sellAmount.value, cgValueUsd: leg.sellUsd.value, maxDeviationPct: policy.maxQuoteDeviationPct },
        ledger,
        f,
      );
      const jEv = ledger.evidence[ledger.evidence.length - 1];
      const quoteUsd = ledger.read(`quote.${leg.mint}`, `Best Jupiter quote for the ${leg.symbol} sale`, g.quoteUsd, "usd", jEv, "outAmount ÷ 1e6");
      const deviation = ledger.derive(`dev.${leg.mint}`, `Quote shortfall vs CoinGecko price (${leg.symbol})`, "pct", [leg.sellUsd, quoteUsd], "($1 − $2) ÷ $1 × 100", (c, q) => ((c - q) / c) * 100);
      const minOut = g.ok
        ? ledger.read(`minout.${leg.mint}`, `Onchain minimum USDC out (${leg.symbol} sale)`, g.minOutUsd, "usd", jEv, "otherAmountThreshold ÷ 1e6")
        : ledger.derive(`minout.${leg.mint}`, `CoinGecko floor for the ${leg.symbol} sale`, "usd", [leg.sellUsd, ledger.policy("policy.dev", "Max quote shortfall (policy)", policy.maxQuoteDeviationPct, "pct")], "$1 × (1 − $2 ÷ 100)", (c, d) => c * (1 - d / 100));
      const lg: LegGuard = {
        symbol: leg.symbol,
        ok: g.ok,
        reason: g.reason,
        quoteUsd,
        deviation,
        minOut,
        slippageBps: g.slippageBps,
        route: (g.quote.routePlan ?? []).map((r: any) => r.swapInfo?.label).filter(Boolean).join(" → "),
      };
      // Dry run: simulate the exact swap as the vault would send it.
      if (g.ok) {
        try {
          const sw = await buildWalletSwap({ wallet: snap.account.vault, quote: g.quote, f });
          const tx = VersionedTransaction.deserialize(Buffer.from(sw.transaction, "base64"));
          const sim = await connection.simulateTransaction(tx, { sigVerify: false, replaceRecentBlockhash: true });
          lg.dryRun = { ok: !sim.value.err, error: sim.value.err ? JSON.stringify(sim.value.err) : undefined, units: sim.value.unitsConsumed };
        } catch (e) {
          lg.dryRun = { ok: false, error: (e as Error).message };
        }
      }
      guards.push(lg);
    } catch (e) {
      const zero = ledger.policy(`noquote.${leg.mint}`, `No route found for ${leg.symbol}`, 0, "usd");
      guards.push({ symbol: leg.symbol, ok: false, reason: `No safe route: ${(e as Error).message}`, quoteUsd: zero, deviation: zero, minOut: zero, slippageBps: 0, route: "" });
    }
  }

  // Facts may have grown (quotes); refresh the snapshot's view of them.
  snap.facts = ledger.facts;
  snap.evidence = ledger.evidence;
  const note = await writeNote(snap, { apiKey: env.ANTHROPIC_API_KEY, model: env.ANTHROPIC_MODEL || "claude-haiku-5-5", fetchImpl: f });
  const breaches = snap.assessment.checks.some((c) => c.status === "breach");
  const warns = snap.assessment.checks.some((c) => c.status === "warn");
  return {
    ...snap,
    id: crypto.randomUUID().replace(/-/g, "").slice(0, 12),
    trigger,
    guards,
    note,
    status: breaches ? "action" : warns ? "warn" : "ok",
    ms: Date.now() - t0,
  };
}
