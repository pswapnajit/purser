import type { Evidence, Ledger } from "./evidence.ts";

// CoinGecko API client. Every response is recorded in the run's Ledger, so a
// number on screen can always be traced to the exact response it came from.

export type Plan = "pro" | "demo" | "public";

export interface CgConfig {
  key?: string;
  plan: Plan;
  fetchImpl?: typeof fetch;
}

const BASE: Record<Plan, string> = {
  pro: "https://pro-api.coingecko.com/api/v3",
  demo: "https://api.coingecko.com/api/v3",
  // Keyless GeckoTerminal API: the same onchain data and shapes, for local
  // development before a key arrives. Not used in the deployed app.
  public: "https://api.geckoterminal.com/api/v2",
};

export class CoinGecko {
  constructor(private cfg: CgConfig, private ledger: Ledger) {}

  private url(path: string): string {
    // Onchain paths are /onchain/... on the CoinGecko API and /... on GeckoTerminal.
    const p = this.cfg.plan === "public" ? path.replace(/^\/onchain/, "") : path;
    return BASE[this.cfg.plan] + p;
  }

  async get<T = any>(path: string, label: string): Promise<{ data: T; ev: Evidence }> {
    const url = this.url(path);
    const headers: Record<string, string> = { accept: "application/json" };
    if (this.cfg.plan === "pro" && this.cfg.key) headers["x-cg-pro-api-key"] = this.cfg.key;
    if (this.cfg.plan === "demo" && this.cfg.key) headers["x-cg-demo-api-key"] = this.cfg.key;
    const f = this.cfg.fetchImpl ?? fetch;
    let res: Response | undefined;
    for (let attempt = 0; attempt < 4; attempt++) {
      res = await f(url, { headers });
      if (res.status !== 429 && res.status < 500) break;
      await new Promise((r) => setTimeout(r, 800 * 2 ** attempt));
    }
    const raw = await res!.text();
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      body = { nonJson: raw.slice(0, 500) };
    }
    const ev = await this.ledger.record({ source: "coingecko", label, url, method: "GET", status: res!.status, body, raw });
    if (!res!.ok) throw new CgError(res!.status, label, body);
    return { data: body as T, ev };
  }

  /** Price, liquidity, volume and CoinGecko ID for up to 30 Solana tokens per call. */
  async tokensMulti(addresses: string[]) {
    const out: { address: string; attrs: any; ev: Evidence; index: number }[] = [];
    for (let i = 0; i < addresses.length; i += 30) {
      const chunk = addresses.slice(i, i + 30);
      const { data, ev } = await this.get<any>(
        `/onchain/networks/solana/tokens/multi/${chunk.join(",")}`,
        `Onchain token data for ${chunk.length} Solana token${chunk.length > 1 ? "s" : ""}`,
      );
      (data.data ?? []).forEach((t: any, index: number) => out.push({ address: t.attributes.address, attrs: t.attributes, ev, index }));
    }
    return out;
  }

  /** Security and holder data: mint/freeze authority, GT score, holder concentration. */
  async tokenInfo(address: string, symbol: string) {
    return this.get<any>(`/onchain/networks/solana/tokens/${address}/info`, `Token info and security for ${symbol}`);
  }

  /** Top pools for a token, used to size a sale against real liquidity. */
  async tokenPools(address: string, symbol: string) {
    return this.get<any>(`/onchain/networks/solana/tokens/${address}/pools?page=1`, `Top DEX pools for ${symbol}`);
  }

  /** CoinGecko's stablecoin category (CoinGecko API only, not GeckoTerminal). */
  async stablecoinIds(): Promise<{ ids: Set<string>; ev?: Evidence }> {
    if (this.cfg.plan === "public") return { ids: new Set(FALLBACK_STABLE_IDS) };
    const { data, ev } = await this.get<any[]>(
      `/coins/markets?vs_currency=usd&category=stablecoins&per_page=250&page=1`,
      "CoinGecko stablecoins category",
    );
    return { ids: new Set(data.map((c) => c.id)), ev };
  }
}

export class CgError extends Error {
  constructor(public status: number, public label: string, public body: unknown) {
    super(`CoinGecko ${status} on ${label}`);
  }
}

// Used only in keyless development mode, where the category endpoint is unavailable.
const FALLBACK_STABLE_IDS = ["usd-coin", "tether", "paypal-usd", "usds", "global-dollar", "first-digital-usd", "ethena-usde", "dai"];
