import {
  AddressLookupTableAccount,
  ComputeBudgetProgram,
  Connection,
  PublicKey,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import * as multisig from "@sqds/multisig";
import { fmt, type Ledger } from "./evidence.ts";

export const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const JUP = "https://lite-api.jup.ag/swap/v1";

export interface GuardInput {
  mint: string;
  symbol: string;
  decimals: number;
  sellAmount: number; // tokens (UI units)
  cgValueUsd: number; // sellAmount × CoinGecko price
  maxDeviationPct: number;
}

export interface GuardResult {
  ok: boolean;
  quoteUsd: number;
  deviationPct: number; // positive = quote is worse than the CoinGecko price
  minOutUsd: number; // what the onchain swap must return, or it fails
  slippageBps: number;
  quote: any;
  reason: string;
}

/**
 * The price guard. Gets a Jupiter quote, compares it with the CoinGecko price,
 * and sets the swap's onchain minimum output so the trade can never fill more
 * than maxDeviationPct below the CoinGecko value, whatever happens between
 * proposal and execution.
 */
export async function priceGuard(g: GuardInput, ledger?: Ledger, f: typeof fetch = fetch): Promise<GuardResult> {
  const raw = BigInt(Math.floor(g.sellAmount * 10 ** g.decimals));
  if (raw <= 0n) throw new Error("Nothing to sell");
  const floorUsd = g.cgValueUsd * (1 - g.maxDeviationPct / 100);
  const q1 = await quote(g.mint, raw, 50, f, ledger, `Jupiter quote: ${g.symbol} → USDC`);
  const quoteUsd = Number(q1.outAmount) / 1e6;
  const deviationPct = ((g.cgValueUsd - quoteUsd) / g.cgValueUsd) * 100;
  if (quoteUsd < floorUsd) {
    return {
      ok: false,
      quoteUsd,
      deviationPct,
      minOutUsd: floorUsd,
      slippageBps: 0,
      quote: q1,
      reason: `The best route pays ${deviationPct.toFixed(2)}% less than the CoinGecko price, beyond the ${g.maxDeviationPct}% limit. Purser won't propose this sale.`,
    };
  }
  // Slippage that keeps the onchain minimum at or above the CoinGecko floor.
  const slippageBps = Math.max(1, Math.min(300, Math.floor(((quoteUsd - floorUsd) / quoteUsd) * 10_000)));
  const q2 = await quote(g.mint, raw, slippageBps, f, ledger, `Jupiter quote with guard slippage: ${g.symbol} → USDC`);
  const minOutUsd = Number(q2.otherAmountThreshold) / 1e6;
  return {
    ok: minOutUsd >= floorUsd * 0.9999,
    quoteUsd: Number(q2.outAmount) / 1e6,
    deviationPct: ((g.cgValueUsd - Number(q2.outAmount) / 1e6) / g.cgValueUsd) * 100,
    minOutUsd,
    slippageBps,
    quote: q2,
    reason: "",
  };
}

async function quote(mint: string, raw: bigint, slippageBps: number, f: typeof fetch, ledger: Ledger | undefined, label: string) {
  // maxAccounts keeps the route small enough to fit inside a Squads vault transaction.
  const url = `${JUP}/quote?inputMint=${mint}&outputMint=${USDC}&amount=${raw}&slippageBps=${slippageBps}&maxAccounts=24`;
  const res = await f(url);
  const raw_ = await res.text();
  const body = JSON.parse(raw_);
  if (ledger) await ledger.record({ source: "jupiter", label, url, method: "GET", status: res.status, body, raw: raw_ });
  if (!res.ok || body.error) throw new Error(`Jupiter quote failed: ${body.error ?? res.status}`);
  return body;
}

function toIx(i: any): TransactionInstruction {
  return new TransactionInstruction({
    programId: new PublicKey(i.programId),
    keys: i.accounts.map((a: any) => ({ pubkey: new PublicKey(a.pubkey), isSigner: a.isSigner, isWritable: a.isWritable })),
    data: Buffer.from(i.data, "base64"),
  });
}

export interface ProposalTx {
  transaction: string; // base64, unsigned, for the member's wallet
  transactionIndex: string;
  vault: string;
  message: string;
}

/**
 * Builds one transaction that a multisig member signs: it creates a Squads
 * vault transaction holding the guarded Jupiter swap, plus a proposal for it.
 * Nothing moves until the multisig's threshold of members approve and execute.
 */
export async function buildSquadsProposal(opts: {
  connection: Connection;
  multisigAddress: string;
  member: string;
  quote: any;
  memo: string;
  f?: typeof fetch;
}): Promise<ProposalTx> {
  const f = opts.f ?? fetch;
  const multisigPda = new PublicKey(opts.multisigAddress);
  const member = new PublicKey(opts.member);
  const ms = await multisig.accounts.Multisig.fromAccountAddress(opts.connection, multisigPda);
  const m = ms.members.find((x) => x.key.equals(member));
  if (!m) throw new UserError("This wallet isn't a member of the multisig.");
  if ((m.permissions.mask & multisig.types.Permission.Initiate) === 0) throw new UserError("This member can't create proposals (no Initiate permission).");
  const [vaultPda] = multisig.getVaultPda({ multisigPda, index: 0 });

  const res = await f(`${JUP}/swap-instructions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ quoteResponse: opts.quote, userPublicKey: vaultPda.toBase58(), wrapAndUnwrapSol: true, dynamicComputeUnitLimit: false }),
  });
  const si: any = await res.json();
  if (!res.ok || si.error) throw new Error(`Jupiter swap-instructions failed: ${si.error ?? res.status}`);

  const altKeys: string[] = si.addressLookupTableAddresses ?? [];
  const alts: AddressLookupTableAccount[] = [];
  if (altKeys.length) {
    const infos = await opts.connection.getMultipleAccountsInfo(altKeys.map((k) => new PublicKey(k)));
    infos.forEach((info, i) => {
      if (info) alts.push(new AddressLookupTableAccount({ key: new PublicKey(altKeys[i]), state: AddressLookupTableAccount.deserialize(info.data) }));
    });
  }
  const inner = [...(si.setupInstructions ?? []), si.swapInstruction, ...(si.cleanupInstruction ? [si.cleanupInstruction] : [])].map(toIx);
  const { blockhash } = await opts.connection.getLatestBlockhash("confirmed");
  const transactionIndex = BigInt(ms.transactionIndex.toString()) + 1n;
  const vaultMessage = new TransactionMessage({ payerKey: vaultPda, recentBlockhash: blockhash, instructions: inner });

  const ixs = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }),
    multisig.instructions.vaultTransactionCreate({
      multisigPda,
      transactionIndex,
      creator: member,
      vaultIndex: 0,
      ephemeralSigners: 0,
      transactionMessage: vaultMessage,
      addressLookupTableAccounts: alts,
      memo: opts.memo.slice(0, 120),
    }),
    multisig.instructions.proposalCreate({ multisigPda, transactionIndex, creator: member }),
  ];
  const msg = new TransactionMessage({ payerKey: member, recentBlockhash: blockhash, instructions: ixs }).compileToV0Message();
  const tx = new VersionedTransaction(msg);
  const bytes = tx.serialize();
  if (bytes.length > 1232) throw new UserError(`The proposal is ${bytes.length} bytes, over Solana's 1,232-byte limit. Try a smaller sale.`);
  return {
    transaction: Buffer.from(bytes).toString("base64"),
    transactionIndex: transactionIndex.toString(),
    vault: vaultPda.toBase58(),
    message: `Creates Squads proposal #${transactionIndex} in this multisig. Nothing moves until the threshold approves and executes it.`,
  };
}

/** For a plain wallet treasury: the guarded swap itself, signed by the wallet. */
export async function buildWalletSwap(opts: { wallet: string; quote: any; f?: typeof fetch }): Promise<{ transaction: string; message: string }> {
  const f = opts.f ?? fetch;
  const res = await f(`${JUP}/swap`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ quoteResponse: opts.quote, userPublicKey: opts.wallet, wrapAndUnwrapSol: true, dynamicComputeUnitLimit: true }),
  });
  const body: any = await res.json();
  if (!res.ok || body.error) throw new Error(`Jupiter swap failed: ${body.error ?? res.status}`);
  return { transaction: body.swapTransaction, message: "Guarded swap: the onchain minimum output is tied to the CoinGecko price." };
}

export class UserError extends Error {}

export { fmt };
