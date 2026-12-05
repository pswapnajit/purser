import Anthropic from "@anthropic-ai/sdk";
import type { Fact } from "./evidence.ts";
import { fmt } from "./evidence.ts";
import type { Snapshot } from "./treasury.ts";

// The agent's note to the signers. The model writes words; it never writes a
// number. Every figure is a {F12} placeholder that is filled from the facts
// table after a verifier has checked the draft. A draft with a typed digit, an
// unknown fact or a token the treasury doesn't hold is rejected.

export interface NoteResult {
  text: string; // with {F#} placeholders
  source: "model" | "template";
  model?: string;
  verification: Verification;
  attempts: { ok: boolean; problems: string[]; draft?: string }[];
}

export interface Verification {
  ok: boolean;
  placeholders: number;
  problems: string[];
}

export function verifyNote(text: string, snap: Pick<Snapshot, "facts" | "holdings">): Verification {
  const problems: string[] = [];
  const ids = new Set(snap.facts.map((f) => f.id));
  const used = [...text.matchAll(/\{(F\d+)\}/g)].map((m) => m[1]);
  for (const id of used) if (!ids.has(id)) problems.push(`cites ${id}, which is not in the facts table`);
  let stripped = text.replace(/\{F\d+\}/g, "");
  // Names of held tokens may contain digits (e.g. a short address like B9t9…); they are not typed figures.
  for (const h of snap.holdings) if (/\d/.test(h.symbol)) stripped = stripped.split(h.symbol).join("");
  const digits = stripped.match(/[^\s]*\d[^\s]*/g);
  if (digits) problems.push(`types numbers itself: ${digits.slice(0, 5).join(", ")}`);
  if (/[$%]/.test(stripped)) problems.push("uses $ or % outside a placeholder");
  // Upper-case tickers must be tokens the treasury holds (or common words).
  const symbols = new Set(snap.holdings.flatMap((h) => [h.symbol.toUpperCase(), ...h.symbol.toUpperCase().split(/[^A-Z0-9]+/)]));
  const allowed = new Set(["USD", "DEX", "DAO", "OK", "I", "A", "SOL", "SPL", "API", "GT"]);
  const tickers = stripped.match(/\b[A-Z][A-Z0-9]{2,9}\b/g) ?? [];
  for (const t of tickers) if (!symbols.has(t) && !allowed.has(t)) problems.push(`mentions ${t}, which the treasury doesn't hold`);
  if (stripped.length > 1400) problems.push("is too long");
  if (used.length === 0) problems.push("cites no facts");
  return { ok: problems.length === 0, placeholders: used.length, problems };
}

export function render(text: string, facts: Fact[]): string {
  const byId = new Map(facts.map((f) => [f.id, f]));
  return text.replace(/\{(F\d+)\}/g, (m, id) => (byId.has(id) ? fmt(byId.get(id)!) : m));
}

/** What the price guard decided for each planned sale (same order as the legs). */
export interface NoteGuard {
  ok: boolean;
  deviation: Fact;
  minOut: Fact;
  quoteUsd: Fact;
  noRoute: boolean;
}

/** One line per planned sale saying whether signers can propose it. Placeholders only. */
export function legStatus(snap: Snapshot, guards: NoteGuard[] | undefined, i: number, devLimit?: Fact): string {
  const g = guards?.[i];
  if (!g) return "";
  if (g.ok) return `Status: ready to propose. Best Jupiter quote {${g.quoteUsd.id}}, {${g.deviation.id}} below the CoinGecko value, onchain minimum {${g.minOut.id}}.`;
  if (g.noRoute) return "Status: blocked, not proposed. No swap route fits in one Squads transaction, so Purser does not propose it this run.";
  return `Status: blocked by the price guard, not proposed. The best route pays {${g.deviation.id}} less than the CoinGecko value${devLimit ? `, beyond the {${devLimit.id}} limit` : ""}, so Purser does not propose it this run.`;
}

export function templateNote(snap: Snapshot, guards?: NoteGuard[], devLimit?: Fact): string {
  const a = snap.assessment;
  const breaches = a.checks.filter((c) => c.status === "breach");
  const warns = a.checks.filter((c) => c.status === "warn" && c.rule === "Token risk");
  const parts: string[] = [];
  parts.push(`The treasury holds {${a.total.id}} in priced assets, {${a.stable.id}} of it in stablecoins.`);
  if (!breaches.length) parts.push("Every policy check passes, so no action is proposed.");
  else {
    parts.push(`${breaches.length === 1 ? "One check fails" : "Several checks fail"}: ${breaches.map((b) => b.text).join(" ")}`);
    const sale = (i: number) => `sell {${a.legs[i].sellAmount.id}} ${a.legs[i].symbol} (about {${a.legs[i].sellUsd.id}}) for USDC`;
    const idx = a.legs.map((_, i) => i);
    const ready = guards ? idx.filter((i) => guards[i]?.ok) : idx;
    const blocked = guards ? idx.filter((i) => !guards[i]?.ok) : [];
    if (ready.length) parts.push("Proposed for your approval in Squads: " + ready.map(sale).join("; ") + ".");
    for (const i of blocked) parts.push(`Not proposed: ${sale(i)}. ${legStatus(snap, guards, i, devLimit).replace(/^Status: blocked by the price guard, not proposed\. /, "").replace(/^Status: blocked, not proposed\. /, "")}`);
    if (a.after && ready.length && !a.checks.some((c) => c.id === "runway.after")) parts.push(`That takes runway to {${a.after.runway.id}}.`);
  }
  if (warns.length) parts.push("Also note: " + warns.map((w) => w.text).join(" "));
  return parts.join(" ");
}

export function promptFor(snap: Snapshot, guards?: NoteGuard[], devLimit?: Fact): string {
  const a = snap.assessment;
  const factLines = snap.facts.map((f) => `${f.id} | ${f.label} | ${fmt(f)}`).join("\n");
  const checks = a.checks.map((c) => `- [${c.status}] ${c.rule}: ${c.text}`).join("\n");
  const legs = a.legs.map((l, i) => `- sell {${l.sellAmount.id}} ${l.symbol} ≈ {${l.sellUsd.id}} for USDC. ${l.reason} ${legStatus(snap, guards, i, devLimit)}`).join("\n") || "- none";
  return `You are Purser, the treasury officer for a team whose money sits in a ${snap.account.kind === "squads" ? "Squads multisig" : "Solana wallet"}.
Write a short note (60 to 130 words) to the signers about the treasury right now.

Hard rules:
- Never type a number, digit, $ or %. Write every figure as its placeholder from the facts table, exactly like {F7}. The placeholder is replaced with the formatted value, units included, so don't add units after it.
- Use only facts from the table, checks and plan below. Don't speculate about prices or news.
- Mention only tokens that appear below.
- Lead with what needs a decision. If nothing fails, say so plainly.
- Only a sale whose status is ready is proposed for approval. Say plainly that a blocked sale is not proposed, and why.
- Plain sentences, no headings, no bullet points, no greeting or sign-off.

Facts table (id | meaning | value shown):
${factLines}

Policy checks:
${checks}

Planned sales (ready ones go to the signers in Squads; blocked ones do not):
${legs}`;
}

export async function writeNote(snap: Snapshot, opts: { apiKey?: string; model: string; fetchImpl?: typeof fetch; guards?: NoteGuard[]; devLimit?: Fact }): Promise<NoteResult> {
  const attempts: NoteResult["attempts"] = [];
  if (opts.apiKey) {
    const client = new Anthropic({ apiKey: opts.apiKey, fetch: opts.fetchImpl, maxRetries: 1, timeout: 45_000 });
    let messages: Anthropic.MessageParam[] = [{ role: "user", content: promptFor(snap, opts.guards, opts.devLimit) }];
    for (let i = 0; i < 2; i++) {
      try {
        // Haiku 5.5 thinks by default; low effort plus headroom keeps the note fast and complete.
        const res = await client.messages.create({ model: opts.model, max_tokens: 4000, output_config: { effort: "low" }, messages });
        if (res.stop_reason === "refusal") {
          attempts.push({ ok: false, problems: ["the model declined"] });
          break;
        }
        const text = res.content
          .filter((b): b is Anthropic.TextBlock => b.type === "text")
          .map((b) => b.text)
          .join("")
          .trim();
        const v = verifyNote(text, snap);
        attempts.push({ ok: v.ok, problems: v.problems, draft: text.slice(0, 1500) });
        if (v.ok) return { text, source: "model", model: opts.model, verification: v, attempts };
        messages = [
          ...messages,
          { role: "assistant", content: res.content },
          { role: "user", content: `The verifier rejected that draft because it ${v.problems.join("; ")}. Rewrite it following the hard rules.` },
        ];
      } catch (e) {
        const msg = e instanceof Anthropic.APIError ? `HTTP ${e.status}` : (e as Error).message;
        attempts.push({ ok: false, problems: [`model call failed: ${msg}`] });
        break;
      }
    }
  }
  const text = templateNote(snap, opts.guards, opts.devLimit);
  return { text, source: "template", verification: verifyNote(text, snap), attempts };
}
