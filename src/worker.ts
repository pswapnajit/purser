import { Connection, PublicKey } from "@solana/web3.js";
import { render } from "./note.ts";
import { parsePolicy, type Policy } from "./policy.ts";
import { buildSquadsProposal, buildWalletSwap, priceGuard, UserError } from "./propose.ts";
import { rpcUrl, runAgent, type Env as RunEnv, type Run } from "./run.ts";

interface Env extends RunEnv {
  ASSETS: { fetch: (r: Request) => Promise<Response> };
  JOURNAL: KVNamespace;
}

interface Watch {
  address: string;
  policy: Policy;
  label?: string;
  lastStatus?: Run["status"];
  lastRun?: string;
  addedAt: string;
}

const ACTION_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,PUT,OPTIONS",
  "access-control-allow-headers": "Content-Type, Authorization, Content-Encoding, Accept-Encoding, X-Accept-Action-Version, X-Accept-Blockchain-Ids",
  "access-control-expose-headers": "X-Action-Version, X-Blockchain-Ids",
  "x-action-version": "2.4",
  "x-blockchain-ids": "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
};

const json = (data: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...extra } });

const RUN_TTL = 60 * 60 * 24 * 30; // keep runs (and their evidence) for 30 days
const MAX_WATCHES = 25;
const STALE_MS = 30 * 60 * 1000;

function validAddress(a: string | null): string | null {
  if (!a) return null;
  try {
    return new PublicKey(a.trim()).toBase58();
  } catch {
    return null;
  }
}

async function saveRun(env: Env, run: Run) {
  await env.JOURNAL.put(`run:${run.id}`, JSON.stringify(run), { expirationTtl: RUN_TTL });
  const key = `journal:${run.account.input}`;
  const list: any[] = JSON.parse((await env.JOURNAL.get(key)) ?? "[]");
  list.unshift({ id: run.id, at: run.at, status: run.status, trigger: run.trigger, total: run.assessment.total.value, runway: run.assessment.runway.value, legs: run.assessment.legs.length, note: render(run.note.text, run.facts) });
  await env.JOURNAL.put(key, JSON.stringify(list.slice(0, 200)));
}

async function loadRun(env: Env, id: string | null): Promise<Run | null> {
  if (!id || !/^[a-f0-9]{12}$/.test(id)) return null;
  const raw = await env.JOURNAL.get(`run:${id}`);
  return raw ? (JSON.parse(raw) as Run) : null;
}

async function getWatches(env: Env): Promise<Watch[]> {
  return JSON.parse((await env.JOURNAL.get("watches")) ?? "[]");
}

function finish(run: Run): Run {
  run.noteRendered = render(run.note.text, run.facts);
  return run;
}

async function alert(env: Env, run: Run, origin: string) {
  if (!env.ALERT_WEBHOOK_URL) return;
  const text = `**Purser · ${run.account.input.slice(0, 4)}…${run.account.input.slice(-4)}**\n${run.noteRendered}\n${origin}/?run=${run.id}`;
  await fetch(env.ALERT_WEBHOOK_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ content: text, text }) }).catch(() => {});
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const origin = url.origin;
    if (req.method === "OPTIONS") return new Response(null, { headers: ACTION_HEADERS });

    try {
      if (url.pathname === "/actions.json")
        return json({ rules: [{ pathPattern: "/api/actions/**", apiPath: "/api/actions/**" }] }, 200, ACTION_HEADERS);

      if (url.pathname === "/api/run" && req.method === "POST") {
        const body: any = await req.json().catch(() => ({}));
        const address = validAddress(body.address);
        if (!address) return json({ error: "That isn't a Solana address." }, 400);
        const run = finish(await runAgent(address, parsePolicy(body.policy), env, "manual"));
        ctx.waitUntil(saveRun(env, run));
        return json(run);
      }

      if (url.pathname === "/api/run" && req.method === "GET") {
        const run = await loadRun(env, url.searchParams.get("id"));
        return run ? json(run) : json({ error: "Run not found (runs are kept for 30 days)." }, 404);
      }

      if (url.pathname === "/api/journal") {
        const address = validAddress(url.searchParams.get("address"));
        if (!address) return json([]);
        return json(JSON.parse((await env.JOURNAL.get(`journal:${address}`)) ?? "[]"));
      }

      if (url.pathname === "/api/watch" && req.method === "POST") {
        const body: any = await req.json().catch(() => ({}));
        const address = validAddress(body.address);
        if (!address) return json({ error: "That isn't a Solana address." }, 400);
        const watches = (await getWatches(env)).filter((w) => w.address !== address);
        if (watches.length >= MAX_WATCHES) return json({ error: "The demo agent is watching as many treasuries as it can. Run your own copy from the README." }, 429);
        watches.push({ address, policy: parsePolicy(body.policy), label: String(body.label ?? "").slice(0, 40), addedAt: new Date().toISOString() });
        await env.JOURNAL.put("watches", JSON.stringify(watches));
        return json({ ok: true, watching: watches.length });
      }

      if (url.pathname === "/api/watches") {
        const w = await getWatches(env);
        return json(w.map(({ address, label, lastStatus, lastRun, addedAt }) => ({ address, label, lastStatus, lastRun, addedAt })));
      }

      // ---- Solana Actions (Blinks): one action per guarded sale in a run ----
      const m = url.pathname.match(/^\/api\/actions\/propose\/([a-f0-9]{12})\/(\d+)$/);
      if (m) {
        const run = await loadRun(env, m[1]);
        const legIndex = Number(m[2]);
        const leg = run?.assessment.legs[legIndex];
        const guard = run?.guards[legIndex];
        if (!run || !leg || !guard) return json({ message: "This proposal link has expired or doesn't exist." }, 404, ACTION_HEADERS);
        const isSquads = run.account.kind === "squads";
        const title = `Sell ${fmtNum(leg.sellAmount.value)} ${leg.symbol} for USDC`;
        if (req.method === "GET") {
          return json(
            {
              type: "action",
              icon: `${origin}/icon.svg`,
              title,
              description: `${render(leg.reason, run.facts)} Price guard: the swap must return at least $${fmtNum(guard.minOut.value)} USDC or it fails onchain. ${isSquads ? "Signing creates a Squads proposal; nothing moves until the multisig approves it." : ""} Data provided by CoinGecko.`,
              label: isSquads ? "Propose in Squads" : "Sign guarded swap",
              disabled: !guard.ok,
              ...(guard.ok ? {} : { error: { message: guard.reason } }),
            },
            200,
            ACTION_HEADERS,
          );
        }
        if (req.method === "POST") {
          if (!guard.ok) return json({ message: guard.reason }, 400, ACTION_HEADERS);
          if (Date.now() - Date.parse(run.at) > STALE_MS) return json({ message: "This run is over 30 minutes old. Run Purser again for fresh prices." }, 400, ACTION_HEADERS);
          const body: any = await req.json().catch(() => ({}));
          const account = validAddress(body.account);
          if (!account) return json({ message: "Missing wallet account." }, 400, ACTION_HEADERS);
          const h = run.holdings.find((x) => x.mint === leg.mint)!;
          // Fresh quote, same CoinGecko floor as the run that proposed it.
          const g = await priceGuard({ mint: leg.mint, symbol: leg.symbol, decimals: h.decimals, sellAmount: leg.sellAmount.value, cgValueUsd: leg.sellUsd.value, maxDeviationPct: run.policy.maxQuoteDeviationPct });
          if (!g.ok) return json({ message: g.reason }, 400, ACTION_HEADERS);
          const connection = new Connection(rpcUrl(env), "confirmed");
          if (isSquads) {
            const p = await buildSquadsProposal({ connection, multisigAddress: run.account.input, member: account, quote: g.quote, memo: `Purser run ${run.id}: sell ${fmtNum(leg.sellAmount.value)} ${leg.symbol}` });
            return json({ type: "transaction", transaction: p.transaction, message: p.message }, 200, ACTION_HEADERS);
          }
          if (account !== run.account.vault) return json({ message: "Only the treasury wallet itself can sign this swap." }, 400, ACTION_HEADERS);
          const s = await buildWalletSwap({ wallet: account, quote: g.quote });
          return json({ type: "transaction", transaction: s.transaction, message: s.message }, 200, ACTION_HEADERS);
        }
      }

      if (url.pathname.startsWith("/api/")) return json({ error: "Not found" }, 404);
      return env.ASSETS.fetch(req);
    } catch (e) {
      const msg = e instanceof UserError ? e.message : `Purser hit an error: ${(e as Error).message}`;
      const isAction = url.pathname.startsWith("/api/actions/");
      return json(isAction ? { message: msg } : { error: msg }, e instanceof UserError ? 400 : 500, isAction ? ACTION_HEADERS : {});
    }
  },

  // The agent's own loop: re-check every watched treasury and speak up on change.
  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext) {
    const watches = await getWatches(env);
    const origin = "https://purser.alibi-line.workers.dev";
    for (const w of watches) {
      try {
        const run = finish(await runAgent(w.address, w.policy, env, "schedule"));
        await saveRun(env, run);
        if (run.status === "action" && w.lastStatus !== "action") ctx.waitUntil(alert(env, run, origin));
        w.lastStatus = run.status;
        w.lastRun = run.id;
      } catch (e) {
        console.log("watch failed", w.address, (e as Error).message);
      }
    }
    await env.JOURNAL.put("watches", JSON.stringify(watches));
  },
};

function fmtNum(v: number): string {
  if (v >= 1000) return Math.round(v).toLocaleString("en-US");
  if (v >= 1) return v.toLocaleString("en-US", { maximumFractionDigits: 2 });
  return v.toPrecision(3);
}
