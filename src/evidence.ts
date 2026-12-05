// Every number Purser shows comes from a recorded response (Evidence) or is
// computed from recorded numbers by a named formula (Fact). Nothing else.

export type Source = "coingecko" | "solana-rpc" | "jupiter";

export interface Evidence {
  id: string; // E1, E2, ...
  source: Source;
  label: string;
  url: string; // never contains an API key
  method: "GET" | "POST";
  request?: unknown;
  fetchedAt: string;
  sha256: string;
  status: number;
  body: unknown;
}

export type Unit = "usd" | "pct" | "months" | "tokens" | "count" | "usd_price" | "score";

export interface Fact {
  id: string; // F1, F2, ...
  label: string;
  value: number;
  unit: Unit;
  evidence: string[]; // Evidence ids the value was read from
  from?: string[]; // Fact ids it was computed from
  formula?: string; // human-readable derivation, e.g. "F3 × F5"
  path?: string; // JSON path inside the evidence body
}

async function sha256(text: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export class Ledger {
  evidence: Evidence[] = [];
  facts: Fact[] = [];
  private factByKey = new Map<string, Fact>();
  // Ids only ever grow, so a dropped fact's id is never reused by a new one.
  private nextFact = 1;

  async record(e: Omit<Evidence, "id" | "sha256" | "fetchedAt"> & { raw: string }): Promise<Evidence> {
    const { raw, ...rest } = e;
    const ev: Evidence = {
      ...rest,
      id: `E${this.evidence.length + 1}`,
      fetchedAt: new Date().toISOString(),
      sha256: await sha256(raw),
    };
    this.evidence.push(ev);
    return ev;
  }

  /** Read a number straight out of a recorded response. */
  read(key: string, label: string, value: number, unit: Unit, ev: Evidence, path: string): Fact {
    return this.add(key, { label, value, unit, evidence: [ev.id], path });
  }

  /** A number computed from other facts. */
  derive(key: string, label: string, unit: Unit, from: Fact[], formula: string, fn: (...v: number[]) => number): Fact {
    const value = fn(...from.map((f) => f.value));
    const ids = from.map((f) => f.id);
    let text = formula;
    from.forEach((f, i) => (text = text.replaceAll(`$${i + 1}`, f.id)));
    const evidence = [...new Set(from.flatMap((f) => f.evidence))];
    return this.add(key, { label, value, unit, evidence, from: ids, formula: text });
  }

  /** A number the user set (policy). Has no evidence, only provenance "policy". */
  policy(key: string, label: string, value: number, unit: Unit): Fact {
    return this.add(key, { label, value, unit, evidence: [], formula: "set in policy" });
  }

  /** Take out facts nothing cites any more (superseded by a re-plan). */
  drop(keys: string[]) {
    for (const k of keys) {
      const f = this.factByKey.get(k);
      if (!f) continue;
      this.factByKey.delete(k);
      this.facts = this.facts.filter((x) => x !== f);
    }
  }

  get(key: string): Fact | undefined {
    return this.factByKey.get(key);
  }

  private add(key: string, f: Omit<Fact, "id">): Fact {
    if (!Number.isFinite(f.value)) throw new Error(`Fact ${key} (${f.label}) is not a finite number`);
    const existing = this.factByKey.get(key);
    if (existing) return existing;
    const fact: Fact = { id: `F${this.nextFact++}`, ...f };
    this.facts.push(fact);
    this.factByKey.set(key, fact);
    return fact;
  }
}

export function fmt(f: Pick<Fact, "value" | "unit">): string {
  const v = f.value;
  switch (f.unit) {
    case "usd":
      return "$" + compact(v);
    case "usd_price":
      return "$" + price(v);
    case "pct":
      return (Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(2)).replace(/\.0+$/, "") + "%";
    case "months":
      return v.toFixed(1) + " months";
    case "tokens":
      return compact(v);
    case "count":
      return Math.round(v).toLocaleString("en-US");
    case "score":
      return v.toFixed(0);
  }
}

function compact(v: number): string {
  const a = Math.abs(v);
  if (a >= 1e9) return (v / 1e9).toFixed(2) + "B";
  if (a >= 1e6) return (v / 1e6).toFixed(2) + "M";
  if (a >= 1e4) return Math.round(v).toLocaleString("en-US");
  if (a >= 1) return v.toLocaleString("en-US", { maximumFractionDigits: 2 });
  return price(v);
}

function price(v: number): string {
  if (v === 0) return "0";
  const a = Math.abs(v);
  if (a >= 1) return v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 });
  const digits = Math.min(12, Math.max(2, 3 - Math.floor(Math.log10(a))));
  let out = v.toFixed(digits).replace(/0+$/, "");
  const decimals = out.split(".")[1]?.length ?? 0;
  if (decimals < 2) out = v.toFixed(2);
  return out;
}
