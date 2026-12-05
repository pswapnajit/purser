import assert from "node:assert/strict";
import { test } from "node:test";
import { fmt, Ledger } from "../src/evidence.ts";
import { render, templateNote, verifyNote } from "../src/note.ts";
import { assess, DEFAULT_POLICY, parsePolicy, type Holding } from "../src/policy.ts";

async function fixture(opts: { usdc: number; jup: number; sol: number; burn?: number; maxPct?: number }) {
  const L = new Ledger();
  const ev = await L.record({ source: "coingecko", label: "fixture", url: "https://example.test", method: "GET", status: 200, body: {}, raw: "{}" });
  const mk = (mint: string, symbol: string, amount: number, price: number, liq: number, isStable: boolean): Holding => {
    const amt = L.read(`amt.${mint}`, `${symbol} held`, amount, "tokens", ev, "x");
    const p = L.read(`price.${mint}`, `${symbol} price`, price, "usd_price", ev, "x");
    const value = L.derive(`value.${mint}`, `${symbol} value`, "usd", [amt, p], "$1 × $2", (a, b) => a * b);
    const liquidity = L.read(`liq.${mint}`, `${symbol} liquidity`, liq, "usd", ev, "x");
    return { mint, symbol, name: symbol, isStable, priced: true, decimals: 6, amount: amt, price: p, value, liquidity };
  };
  const holdings = [mk("usdc", "USDC", opts.usdc, 1, 3e8, true), mk("jup", "JUP", opts.jup, 0.5, 2e6, false), mk("So11111111111111111111111111111111111111112", "SOL", opts.sol, 50, 1e10, false)];
  const policy = parsePolicy({ monthlyBurnUsd: opts.burn ?? 10_000, maxAssetPct: opts.maxPct ?? 40 });
  return { L, holdings, a: assess(L, holdings, policy), policy };
}

test("a healthy treasury passes every check and proposes nothing", async () => {
  const { a } = await fixture({ usdc: 200_000, jup: 20_000, sol: 200 });
  assert.equal(a.checks.filter((c) => c.status === "breach").length, 0);
  assert.equal(a.legs.length, 0);
  assert.equal(Math.round(a.runway.value), 20);
});

test("a concentrated, short-runway treasury gets a liquidity-capped sale", async () => {
  // JUP = 600k × 0.5 = $300k of a $330k treasury; liquidity $2M caps one sale at $40k (2%).
  const { a } = await fixture({ usdc: 20_000, jup: 600_000, sol: 200 });
  const failing = a.checks.filter((c) => c.status === "breach").map((c) => c.rule);
  // One capped sale can't restore 12 months of runway, and Purser says so.
  assert.deepEqual(failing.sort(), ["Concentration", "Runway", "Runway after plan"]);
  const jup = a.legs.find((l) => l.symbol === "JUP")!;
  assert.ok(jup.limitedByLiquidity);
  assert.equal(Math.round(jup.sellUsd.value), 40_000);
  assert.equal(Math.round(jup.sellAmount.value), 80_000);
  assert.ok(a.after!.runway.value > a.runway.value);
});

test("runway gap is filled from the most liquid asset first", async () => {
  // No concentration breach (cap 90%), but runway is short; SOL has far more liquidity than JUP.
  const { a } = await fixture({ usdc: 50_000, jup: 20_000, sol: 1_000, burn: 10_000, maxPct: 90 });
  assert.equal(a.legs[0].symbol, "SOL");
  assert.equal(Math.round(a.legs[0].sellUsd.value), 49_995); // needs 70k; SOL is 50k less the 0.1 SOL reserve
  assert.equal(a.legs[1].symbol, "JUP");
});

test("the vault keeps a SOL reserve and tiny sales are skipped", async () => {
  // Runway is short and SOL is the only liquid asset: sell all of it except the reserve.
  const { a } = await fixture({ usdc: 10_000, jup: 0, sol: 100, burn: 10_000, maxPct: 100 });
  const sol = a.legs.find((l) => l.symbol === "SOL")!;
  assert.equal(Math.round(sol.sellUsd.value), 5_000 - 5); // 0.1 SOL × $50 stays
  assert.ok(!a.legs.some((l) => l.symbol === "JUP"));
});

test("every derived fact names the facts it came from", async () => {
  const { L } = await fixture({ usdc: 20_000, jup: 600_000, sol: 200 });
  const ids = new Set(L.facts.map((f) => f.id));
  for (const f of L.facts) {
    for (const src of f.from ?? []) assert.ok(ids.has(src), `${f.id} cites missing ${src}`);
    if (!f.from && f.formula !== "set in policy" && !f.formula?.startsWith("computed by")) assert.ok(f.evidence.length > 0, `${f.id} (${f.label}) has no evidence`);
  }
});

test("the verifier rejects typed numbers, unknown facts and unheld tokens", async () => {
  const { L, holdings } = await fixture({ usdc: 20_000, jup: 600_000, sol: 200 });
  const snap = { facts: L.facts, holdings };
  assert.equal(verifyNote("Runway is {F1} and falling.", snap).ok, true);
  assert.match(verifyNote("Runway is 4.5 months.", snap).problems.join(), /types numbers/);
  assert.match(verifyNote("Runway is {F999}.", snap).problems.join(), /not in the facts table/);
  assert.match(verifyNote("Sell {F1} of BONK now.", snap).problems.join(), /BONK/);
  assert.match(verifyNote("Down {F1}%.", snap).problems.join(), /\$ or %/);
  assert.match(verifyNote("Nothing to report.", snap).problems.join(), /cites no facts/);
});

test("the template note always passes its own verifier", async () => {
  for (const o of [{ usdc: 200_000, jup: 20_000, sol: 200 }, { usdc: 20_000, jup: 600_000, sol: 200 }]) {
    const { L, holdings, a, policy } = await fixture(o);
    const snap: any = { facts: L.facts, holdings, assessment: a, policy };
    const t = templateNote(snap);
    const v = verifyNote(t, snap);
    assert.ok(v.ok, `${t}\n${v.problems}`);
    assert.doesNotMatch(render(t, L.facts), /\{F\d+\}/);
  }
});

test("formatting", () => {
  assert.equal(fmt({ value: 1_234_567, unit: "usd" }), "$1.23M");
  assert.equal(fmt({ value: 0.000001730359, unit: "usd_price" }), "$0.00000173");
  assert.equal(fmt({ value: 56.9117, unit: "usd_price" }), "$56.9117");
  assert.equal(fmt({ value: 4.25, unit: "months" }), "4.3 months");
  assert.equal(fmt({ value: 97.13, unit: "pct" }), "97.1%");
});

test("policy parsing ignores junk and keeps defaults", () => {
  const p = parsePolicy({ monthlyBurnUsd: "80000", maxAssetPct: "abc", minRunwayMonths: -3 });
  assert.equal(p.monthlyBurnUsd, 80_000);
  assert.equal(p.maxAssetPct, DEFAULT_POLICY.maxAssetPct);
  assert.equal(p.minRunwayMonths, DEFAULT_POLICY.minRunwayMonths);
});

test("a sale the price guard blocked is never called proposed", async () => {
  const { L, holdings, a, policy } = await fixture({ usdc: 20_000, jup: 600_000, sol: 200 });
  const snap: any = { facts: L.facts, holdings, assessment: a, policy };
  const dev = L.policy("policy.dev", "Max quote shortfall (policy)", 1.5, "pct");
  const blocked = a.legs.map((l) => ({ ok: false, deviation: L.policy(`d.${l.mint}`, "shortfall", 3, "pct"), minOut: l.sellUsd, quoteUsd: l.sellUsd, noRoute: false }));
  const t = templateNote(snap, blocked, dev);
  assert.doesNotMatch(t, /Proposed for your approval/);
  assert.match(t, /Not proposed/);
  assert.ok(verifyNote(t, { facts: L.facts, holdings }).ok);
});

test("fact ids stay unique after a re-plan drops facts", async () => {
  const L = new Ledger();
  const a = L.policy("a", "A", 1, "usd");
  L.policy("b", "B", 2, "usd");
  L.drop(["b"]);
  const c = L.policy("c", "C", 3, "usd");
  assert.notEqual(c.id, a.id);
  assert.equal(new Set(L.facts.map((f) => f.id)).size, L.facts.length);
  assert.ok(!L.facts.some((f) => f.id === "F2"));
});

test("a held token whose name has digits is not a typed number", () => {
  const holdings = [{ symbol: "B9t9…xQ2k" }, { symbol: "USDC" }] as any;
  const facts = [{ id: "F1", label: "x", value: 1, unit: "usd" }] as any;
  assert.ok(verifyNote("B9t9…xQ2k has no price; USDC is {F1}.", { facts, holdings }).ok);
  assert.ok(!verifyNote("USDC is 5 dollars and {F1}.", { facts, holdings }).ok);
});
