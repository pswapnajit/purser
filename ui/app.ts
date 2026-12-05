import { VersionedTransaction } from "@solana/web3.js";
import { fmt, type Evidence, type Fact } from "../src/evidence.ts";
import type { Run } from "../src/run.ts";

const $ = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector(s) as T;
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const short = (a: string) => (a.length > 12 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a);

const SAMPLES = [
  { label: "A 2-of-11 treasury, 90% in one token", address: "G3xMKNDoBGSAdhrJZCtytbc9jhACVLzEmhFDKXCy4a4Z", policy: { monthlyBurnUsd: 100000 } },
  { label: "A sale the price guard blocks", address: "BQsDWkL417U4tVE2sDnPks469pKdm6YzFgKH77doiEjF", policy: { monthlyBurnUsd: 100000 } },
  { label: "A 2-of-4 treasury", address: "Ac4kuPo5LBjiUDGQesW3F9cZfex6EKSFYsWocyVpEgVq", policy: { monthlyBurnUsd: 120000 } },
];

let current: Run | null = null;
let facts = new Map<string, Fact>();
let evidence = new Map<string, Evidence>();

// ---------- form ----------
function policyValues(): Record<string, number> {
  const out: Record<string, number> = {};
  document.querySelectorAll<HTMLInputElement>("#policy input").forEach((i) => (out[i.name] = Number(i.value)));
  return out;
}
function setPolicy(p: Record<string, number>) {
  for (const [k, v] of Object.entries(p)) {
    const i = document.querySelector<HTMLInputElement>(`#policy input[name="${k}"]`);
    if (i) i.value = String(v);
  }
  summarisePolicy();
}
function summarisePolicy() {
  const p = policyValues();
  $("#policy-summary").textContent = `· burn $${p.monthlyBurnUsd.toLocaleString("en-US")}/mo · ${p.minRunwayMonths} mo runway · ${p.maxAssetPct}% cap`;
}

function renderSamples() {
  const el = $("#samples");
  el.innerHTML = `<span>Try:</span>` + SAMPLES.map((s, i) => `<button type="button" data-i="${i}">${esc(s.label)}</button>`).join("");
  el.querySelectorAll("button").forEach((b) =>
    b.addEventListener("click", () => {
      const s = SAMPLES[Number(b.dataset.i)];
      ($("#address") as HTMLInputElement).value = s.address;
      setPolicy(s.policy);
      run();
    }),
  );
}

// ---------- run ----------
const LIVE_STEPS = ["Reading the multisig and its vault on Solana", "Pricing holdings with CoinGecko onchain data", "Checking token security and the stablecoin category", "Testing the policy", "Guarding sales against the CoinGecko price", "Writing and verifying the note"];

async function run() {
  const address = ($("#address") as HTMLInputElement).value.trim();
  if (!address) return;
  const btn = $<HTMLButtonElement>("#run-btn");
  btn.disabled = true;
  btn.innerHTML = `<span class="spinner"></span> Checking`;
  const status = $("#status");
  status.hidden = false;
  status.className = "status";
  let step = 0;
  const paint = () =>
    (status.innerHTML = `Purser is working. <ul class="steps-live">${LIVE_STEPS.map((s, i) => `<li class="${i < step ? "done" : i === step ? "now" : ""}">${s}</li>`).join("")}</ul>`);
  paint();
  const timer = setInterval(() => {
    if (step < LIVE_STEPS.length - 1) step++;
    paint();
  }, 1400);
  try {
    const res = await fetch("/api/run", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ address, policy: policyValues() }) });
    const body = (await res.json()) as any;
    if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
    status.hidden = true;
    show(body as Run);
    history.replaceState(null, "", `/?run=${body.id}`);
  } catch (e) {
    status.className = "status err";
    status.textContent = (e as Error).message;
  } finally {
    clearInterval(timer);
    btn.disabled = false;
    btn.textContent = "Check treasury";
  }
}

// ---------- render ----------
function factChip(id: string): string {
  const f = facts.get(id);
  return f ? `<button class="fact" data-f="${id}" title="${esc(f.label)}">${esc(fmt(f))}</button>` : esc(`{${id}}`);
}
function withFacts(text: string): string {
  return esc(text).replace(/\{(F\d+)\}/g, (_, id) => factChip(id));
}

function show(r: Run) {
  current = r;
  facts = new Map(r.facts.map((f) => [f.id, f]));
  evidence = new Map(r.evidence.map((e) => [e.id, e]));
  $("#result").hidden = false;
  const a = r.assessment;
  const seal = r.status === "action" ? ["action", "Action needed"] : r.status === "warn" ? ["warn", "Watch"] : ["ok", "All clear"];
  $("#banner").innerHTML = `
    <div class="seal ${seal[0]}">${seal[1]}</div>
    <div class="figs">
      <div><div class="lbl">Treasury</div><div class="big">${factChip(a.total.id)}</div></div>
      <div><div class="lbl">Stablecoins</div><div class="big">${factChip(a.stable.id)}</div></div>
      <div><div class="lbl">Runway</div><div class="big">${factChip(a.runway.id)}</div></div>
      ${a.after ? `<div><div class="lbl">Runway after plan</div><div class="big">${factChip(a.after.runway.id)}</div></div>` : ""}
    </div>
    <div class="fine" style="margin-left:auto">Run <code>${r.id}</code> · ${new Date(r.at).toLocaleString()} · ${(r.ms / 1000).toFixed(1)} s · ${r.trigger === "schedule" ? "scheduled" : "on demand"}</div>`;

  // Note
  $("#note").innerHTML = withFacts(r.note.text);
  const v = r.note.verification;
  const badge = $("#note-badge");
  badge.className = "badge" + (v.ok ? "" : " bad");
  badge.textContent = v.ok ? `✓ ${v.placeholders} figures, all from data` : `Verifier: ${v.problems[0]}`;
  const rejected = r.note.attempts.filter((x) => !x.ok).length;
  $("#note-meta").textContent =
    (r.note.source === "model" ? `Written by ${r.note.model}; numbers filled in from the facts table.` : "Written from Purser's template (no model key set, or the model's drafts failed verification).") +
    (rejected ? ` The verifier rejected ${rejected} draft${rejected > 1 ? "s" : ""} first: ${r.note.attempts.find((x) => !x.ok)!.problems.join("; ")}.` : "") +
    " Click any number to see where it came from.";

  // Legs
  const legs = $("#legs");
  if (!a.legs.length) legs.innerHTML = `<p class="empty">No sale needed: nothing breaks a rule that selling would fix.</p>`;
  else
    legs.innerHTML = a.legs
      .map((l, i) => {
        const g = r.guards[i];
        const actionUrl = `${location.origin}/api/actions/propose/${r.id}/${i}`;
        const blink = `https://dial.to/?action=${encodeURIComponent("solana-action:" + actionUrl)}`;
        return `<div class="leg">
          <h3>Sell ${factChip(l.sellAmount.id)} ${esc(l.symbol)} <span class="fine">≈ ${factChip(l.sellUsd.id)} → USDC</span></h3>
          <p class="reason">${withFacts(l.reason)}</p>
          ${
            g
              ? `<div class="guard">
            <div><div class="lbl">Best quote</div><div class="val">${factChip(g.quoteUsd.id)}</div></div>
            <div><div class="lbl">vs CoinGecko</div><div class="val">${factChip(g.deviation.id)} short</div></div>
            <div><div class="lbl">Onchain minimum</div><div class="val">${factChip(g.minOut.id)}</div></div>
            <div><div class="lbl">Dry run from vault</div><div class="val">${g.dryRun ? (g.dryRun.ok ? `✓ ${g.dryRun.units?.toLocaleString()} CU` : `✗ ${esc(g.dryRun.error ?? "")}`) : "—"}</div></div>
          </div>
          <p class="fine">Route: ${esc(g.route || "none")} · slippage set to ${g.slippageBps} bps so the minimum stays at or above the CoinGecko floor.</p>
          ${
            g.ok
              ? `<div class="actions">
              <button class="btn small" data-propose="${i}">${r.account.kind === "squads" ? "Propose in Squads" : "Sign guarded swap"}</button>
              <a class="btn small ghost" href="${blink}" target="_blank" rel="noopener">Open as Blink</a>
              <button class="btn small ghost" data-copy="${esc(actionUrl)}">Copy action URL</button>
              <span class="fine" id="leg-msg-${i}"></span></div>`
              : `<p class="blocked">Blocked by the price guard: ${esc(g.reason)}</p>`
          }`
              : ""
          }
        </div>`;
      })
      .join("");
  legs.querySelectorAll<HTMLButtonElement>("[data-propose]").forEach((b) => b.addEventListener("click", () => propose(Number(b.dataset.propose))));
  legs.querySelectorAll<HTMLButtonElement>("[data-copy]").forEach((b) =>
    b.addEventListener("click", async () => {
      await navigator.clipboard.writeText(b.dataset.copy!);
      b.textContent = "Copied";
    }),
  );

  // Holdings
  const maxPct = r.policy.maxAssetPct;
  $("#holdings").innerHTML =
    `<thead><tr><th>Asset</th><th class="num">Amount</th><th class="num">Price</th><th class="num">Value</th><th class="num">Share</th><th class="num">DEX liquidity</th></tr></thead><tbody>` +
    r.holdings
      .map((h) => {
        const flags = [h.isStable ? `<span class="tag">stable</span>` : "", h.mintAuthority === "yes" && !h.isStable ? `<span class="tag risk">mint live</span>` : "", h.freezeAuthority === "yes" && !h.isStable ? `<span class="tag risk">freezable</span>` : ""].join(" ");
        const share = h.share ? `<div class="share">${factChip(h.share.id)}<span class="bar"><i class="${!h.isStable && h.share.value > maxPct ? "over" : ""}" style="width:${Math.min(100, h.share.value)}%"></i></span></div>` : "—";
        return `<tr><td><div class="asset">${esc(h.symbol)} <small>${esc(h.name)}</small> ${flags}</div></td>
          <td class="num">${factChip(h.amount.id)}</td>
          <td class="num">${h.price ? factChip(h.price.id) : "no price"}</td>
          <td class="num">${h.value ? factChip(h.value.id) : "—"}</td>
          <td class="num">${share}</td>
          <td class="num">${h.liquidity ? factChip(h.liquidity.id) : "—"}</td></tr>`;
      })
      .join("") +
    `</tbody>`;
  $("#dust").textContent = r.hiddenDust ? `${r.hiddenDust} dust or spam token account${r.hiddenDust > 1 ? "s" : ""} hidden (under $1, or unpriced beyond the first ten).` : "";

  // Checks
  const order = { breach: 0, warn: 1, pass: 2 } as const;
  $("#checks").innerHTML = [...a.checks]
    .sort((x, y) => order[x.status] - order[y.status])
    .map((c) => `<li><span class="chip ${c.status}">${c.status}</span><div><span class="rule">${esc(c.rule)}.</span> ${withFacts(c.text)}</div></li>`)
    .join("");

  // Account
  const ms = r.account.multisig;
  $("#account").innerHTML =
    (ms
      ? `<dt>Type</dt><dd>Squads v4 multisig</dd><dt>Multisig</dt><dd><a href="https://solscan.io/account/${ms.address}" target="_blank" rel="noopener">${short(ms.address)}</a></dd><dt>Vault</dt><dd><a href="https://solscan.io/account/${r.account.vault}" target="_blank" rel="noopener">${short(r.account.vault)}</a></dd><dt>Threshold</dt><dd>${ms.threshold} of ${ms.members.length}</dd><dt>Can propose</dt><dd>${ms.members.filter((m) => m.canPropose).length} members</dd><dt>Time lock</dt><dd>${ms.timeLock ? ms.timeLock + " s" : "none"}</dd>`
      : `<dt>Type</dt><dd>Wallet (not a Squads multisig)</dd><dt>Address</dt><dd><a href="https://solscan.io/account/${r.account.vault}" target="_blank" rel="noopener">${short(r.account.vault)}</a></dd>`);

  // Evidence
  $("#ev-count").textContent = `${r.evidence.length} responses · ${r.facts.length} facts`;
  $("#evidence").innerHTML = r.evidence
    .map((e) => `<li><button data-e="${e.id}"><span class="eid">${e.id}</span><span><span class="src">${e.source} · HTTP ${e.status}</span><br>${esc(e.label)}</span></button></li>`)
    .join("");
  $("#evidence").querySelectorAll<HTMLButtonElement>("[data-e]").forEach((b) => b.addEventListener("click", () => openEvidence(b.dataset.e!)));

  document.querySelectorAll<HTMLButtonElement>("#result .fact").forEach((b) => b.addEventListener("click", () => openFact(b.dataset.f!)));
  loadJournal(r.account.input);
  $("#result").scrollIntoView({ behavior: "smooth", block: "start" });
}

// ---------- drawer ----------
function openDrawer(html: string) {
  $("#drawer-body").innerHTML = html;
  $("#drawer").hidden = false;
  $("#drawer-body").querySelectorAll<HTMLButtonElement>("[data-f]").forEach((b) => b.addEventListener("click", () => openFact(b.dataset.f!)));
  $("#drawer-body").querySelectorAll<HTMLButtonElement>("[data-e]").forEach((b) => b.addEventListener("click", () => openEvidence(b.dataset.e!)));
}
$("#drawer-close").addEventListener("click", () => ($("#drawer").hidden = true));
$("#drawer").addEventListener("click", (e) => {
  if (e.target === $("#drawer")) $("#drawer").hidden = true;
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") $("#drawer").hidden = true;
});

function openFact(id: string) {
  const f = facts.get(id);
  if (!f) return;
  const from = (f.from ?? []).map((x) => `<button class="fact" data-f="${x}">${x} · ${esc(facts.get(x)?.label ?? "")}</button>`).join("");
  const evs = f.evidence.map((x) => `<button class="fact" data-e="${x}">${x} · ${esc(evidence.get(x)?.label ?? "")}</button>`).join("");
  openDrawer(`<p class="eyebrow">Fact ${f.id}</p><h3>${esc(f.label)}</h3><div class="value">${esc(fmt(f))}</div>
    <dl>
      <dt>Exact value</dt><dd><code>${f.value}</code></dd>
      ${f.formula ? `<dt>How</dt><dd>${esc(f.formula)}</dd>` : ""}
      ${f.path ? `<dt>Read from</dt><dd><code>${esc(f.path)}</code></dd>` : ""}
      ${from ? `<dt>Computed from</dt><dd><div class="chain">${from}</div></dd>` : ""}
      <dt>Evidence</dt><dd>${evs ? `<div class="chain">${evs}</div>` : "Set in your policy"}</dd>
    </dl>`);
}

function openEvidence(id: string) {
  const e = evidence.get(id);
  if (!e) return;
  const body = JSON.stringify(e.body, null, 2);
  openDrawer(`<p class="eyebrow">Evidence ${e.id} · ${e.source}</p><h3>${esc(e.label)}</h3>
    <dl>
      <dt>Request</dt><dd><code>${e.method} ${esc(e.url)}</code></dd>
      ${e.request ? `<dt>Body</dt><dd><code>${esc(JSON.stringify(e.request))}</code></dd>` : ""}
      <dt>Fetched</dt><dd>${new Date(e.fetchedAt).toLocaleString()}</dd>
      <dt>Status</dt><dd>HTTP ${e.status}</dd>
      <dt>SHA-256</dt><dd><code>${e.sha256}</code></dd>
    </dl>
    <p class="fine">The raw response, exactly as received${e.source === "coingecko" ? " · Data provided by CoinGecko" : ""}:</p>
    <pre><code>${esc(body.length > 60000 ? body.slice(0, 60000) + "\n…(truncated for display)" : body)}</code></pre>`);
}

// ---------- journal & watch ----------
async function loadJournal(address: string) {
  const list: any[] = await fetch(`/api/journal?address=${address}`).then((r) => r.json() as Promise<any>).catch(() => []);
  $("#journal").innerHTML = list.length
    ? list
        .slice(0, 12)
        .map((j) => `<li><span class="chip ${j.status === "action" ? "breach" : j.status === "warn" ? "warn" : "pass"}" style="padding:4px 8px">${j.status}</span><a href="/?run=${j.id}">${new Date(j.at).toLocaleString()}</a><span class="fine">${j.trigger === "schedule" ? "scheduled" : "on demand"}</span></li>`)
        .join("")
    : `<li class="fine">This is the first run for this treasury.</li>`;
}

$("#watch-btn").addEventListener("click", async () => {
  if (!current) return;
  const res = await fetch("/api/watch", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ address: current.account.input, policy: current.policy }) });
  const body = (await res.json()) as any;
  $("#watch-msg").textContent = res.ok ? `Purser will re-check this treasury every 30 minutes (watching ${body.watching}).` : body.error;
  loadWatches();
});

async function loadWatches() {
  const list: any[] = await fetch("/api/watches").then((r) => r.json() as Promise<any>).catch(() => []);
  $("#watches").innerHTML = list.length
    ? list.map((w) => `<li><span class="chip ${w.lastStatus === "action" ? "breach" : w.lastStatus === "warn" ? "warn" : "pass"}" style="padding:4px 8px">${w.lastStatus ?? "new"}</span>${short(w.address)} ${w.lastRun ? `<a href="/?run=${w.lastRun}">latest run</a>` : `<span class="fine">first run within 30 min</span>`}</li>`).join("")
    : `<li class="fine">Nothing yet.</li>`;
}

// ---------- propose with a wallet ----------
function getProvider(): any {
  const w = window as any;
  return w.phantom?.solana ?? w.backpack?.solana ?? w.solflare ?? w.solana ?? null;
}

async function propose(i: number) {
  if (!current) return;
  const msg = $(`#leg-msg-${i}`);
  const provider = getProvider();
  if (!provider) {
    msg.textContent = "No Solana wallet found in this browser. Use Open as Blink, or install Phantom, Backpack or Solflare.";
    return;
  }
  try {
    msg.textContent = "Connecting wallet…";
    const { publicKey } = await provider.connect();
    msg.textContent = "Building the transaction…";
    const res = await fetch(`/api/actions/propose/${current.id}/${i}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ account: publicKey.toString() }) });
    const body = (await res.json()) as any;
    if (!res.ok) throw new Error(body.message ?? `HTTP ${res.status}`);
    const tx = VersionedTransaction.deserialize(Uint8Array.from(atob(body.transaction), (c) => c.charCodeAt(0)));
    msg.textContent = "Approve it in your wallet…";
    const { signature } = await provider.signAndSendTransaction(tx);
    msg.innerHTML = `Sent. ${esc(body.message)} <a href="https://solscan.io/tx/${signature}" target="_blank" rel="noopener">View on Solscan</a>`;
  } catch (e) {
    msg.textContent = (e as Error).message;
  }
}

// ---------- boot ----------
document.querySelectorAll<HTMLInputElement>("#policy input").forEach((i) => i.addEventListener("input", summarisePolicy));
$("#run-form").addEventListener("submit", (e) => {
  e.preventDefault();
  run();
});
renderSamples();
summarisePolicy();
loadWatches();
const runId = new URLSearchParams(location.search).get("run");
if (runId)
  fetch(`/api/run?id=${runId}`)
    .then((r) => r.json() as Promise<any>)
    .then((r) => {
      if (r.id) {
        ($("#address") as HTMLInputElement).value = r.account.input;
        setPolicy(r.policy);
        show(r);
      }
    });
