import { PublicKey } from "@solana/web3.js";
import * as multisig from "@sqds/multisig";
import type { Evidence, Ledger } from "./evidence.ts";

export const SQUADS_V4 = new PublicKey("SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf");
export const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
export const WSOL = "So11111111111111111111111111111111111111112";

export class SolanaRpc {
  constructor(private url: string, private ledger: Ledger, private fetchImpl: typeof fetch = (i, o) => fetch(i, o)) {}

  async call<T = any>(method: string, params: unknown[], label: string): Promise<{ result: T; ev: Evidence }> {
    const request = { jsonrpc: "2.0", id: 1, method, params };
    let res: Response | undefined;
    for (let attempt = 0; attempt < 4; attempt++) {
      res = await this.fetchImpl(this.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request),
      });
      if (res.status !== 429 && res.status < 500) break;
      await new Promise((r) => setTimeout(r, 700 * 2 ** attempt));
    }
    const raw = await res!.text();
    const body = JSON.parse(raw);
    // Public RPC URLs carry no key; private ones may, so only the host is kept.
    const shown = new URL(this.url);
    const ev = await this.ledger.record({
      source: "solana-rpc",
      label,
      url: `${shown.protocol}//${shown.host}`,
      method: "POST",
      request,
      status: res!.status,
      body,
      raw,
    });
    if (body.error) throw new Error(`Solana RPC ${method}: ${body.error.message}`);
    return { result: body.result as T, ev };
  }
}

export interface TreasuryAccount {
  input: string;
  kind: "squads" | "wallet";
  vault: string; // the address that actually holds the funds
  multisig?: {
    address: string;
    threshold: number;
    members: { key: string; canPropose: boolean; canVote: boolean; canExecute: boolean }[];
    transactionIndex: string;
    timeLock: number;
  };
  ev: Evidence[];
}

/** Accepts a Squads v4 multisig address (preferred) or any wallet address. */
export async function resolveTreasury(rpc: SolanaRpc, address: string): Promise<TreasuryAccount> {
  const pk = new PublicKey(address);
  const { result, ev } = await rpc.call<any>("getAccountInfo", [address, { encoding: "base64" }], `Account ${short(address)}`);
  const v = result?.value;
  if (v && v.owner === SQUADS_V4.toBase58()) {
    const data = Buffer.from(v.data[0], "base64");
    const [ms] = multisig.accounts.Multisig.fromAccountInfo({
      data,
      executable: false,
      lamports: v.lamports,
      owner: SQUADS_V4,
    } as any);
    const [vaultPda] = multisig.getVaultPda({ multisigPda: pk, index: 0 });
    const P = multisig.types.Permission;
    return {
      input: address,
      kind: "squads",
      vault: vaultPda.toBase58(),
      multisig: {
        address,
        threshold: ms.threshold,
        timeLock: ms.timeLock,
        transactionIndex: ms.transactionIndex.toString(),
        members: ms.members.map((m) => ({
          key: m.key.toBase58(),
          canPropose: (m.permissions.mask & P.Initiate) !== 0,
          canVote: (m.permissions.mask & P.Vote) !== 0,
          canExecute: (m.permissions.mask & P.Execute) !== 0,
        })),
      },
      ev: [ev],
    };
  }
  return { input: address, kind: "wallet", vault: address, ev: [ev] };
}

export interface RawHolding {
  mint: string;
  amount: number; // UI amount
  decimals: number;
  program: string;
  ev: Evidence;
  path: string;
}

export async function readHoldings(rpc: SolanaRpc, owner: string): Promise<{ sol: number; solEv: Evidence; tokens: RawHolding[] }> {
  const bal = await rpc.call<any>("getBalance", [owner], `SOL balance of ${short(owner)}`);
  const tokens: RawHolding[] = [];
  for (const programId of [TOKEN_PROGRAM, TOKEN_2022]) {
    const { result, ev } = await rpc.call<any>(
      "getTokenAccountsByOwner",
      [owner, { programId }, { encoding: "jsonParsed" }],
      `${programId === TOKEN_2022 ? "Token-2022" : "SPL token"} accounts of ${short(owner)}`,
    );
    result.value.forEach((acc: any, i: number) => {
      // An account the RPC can't parse (unusual Token-2022 extensions) comes back as raw bytes: skip it.
      const info = acc.account?.data?.parsed?.info;
      const amt = info?.tokenAmount;
      if (!info?.mint || !amt) return;
      const ui = Number(amt.uiAmountString ?? amt.uiAmount ?? 0);
      if (ui > 0) {
        tokens.push({
          mint: info.mint,
          amount: ui,
          decimals: amt.decimals,
          program: programId,
          ev,
          path: `result.value[${i}].account.data.parsed.info.tokenAmount.uiAmountString`,
        });
      }
    });
  }
  // Merge several accounts of the same mint.
  const merged = new Map<string, RawHolding>();
  for (const t of tokens) {
    const m = merged.get(t.mint);
    if (m) m.amount += t.amount;
    else merged.set(t.mint, { ...t });
  }
  return { sol: bal.result.value / 1e9, solEv: bal.ev, tokens: [...merged.values()] };
}

export function short(a: string): string {
  return a.length > 12 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a;
}
