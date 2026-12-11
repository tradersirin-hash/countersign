// Simulates a Squads vault transaction as the vault would run it, and reports what actually changes:
// SOL and token balances of every writable account, new delegates and owners of token accounts.
// The vault message is replayed as a v0 transaction with the vault as fee payer, signatures unchecked
// and the blockhash replaced by the node, so nothing needs to be signed and nothing is sent.


import { Reader, fromBase64, toBase64 } from "./bytes.js";
import { PROGRAMS } from "./programs.js";
import { v0MessageFromParts, wireTransaction } from "./tx.js";

const ZERO_HASH = "11111111111111111111111111111111";
const MAX_WATCH = 10; // public endpoints cap the accounts returned by simulateTransaction

export function parseTokenAccount(bytes) {
  if (!bytes || bytes.length < 165) return null;
  const r = new Reader(bytes);
  const mint = r.pubkey();
  const owner = r.pubkey();
  const amount = r.u64();
  const hasDelegate = r.u32();
  const delegate = r.pubkey();
  const state = r.u8();
  r.u32();
  r.u64();
  const delegatedAmount = r.u64();
  const hasClose = r.u32();
  const closeAuthority = r.pubkey();
  return {
    mint,
    owner,
    amount,
    delegate: hasDelegate ? delegate : null,
    delegatedAmount: hasDelegate ? delegatedAmount : 0n,
    state,
    closeAuthority: hasClose ? closeAuthority : null,
  };
}

export function parseMintDecimals(bytes) {
  return bytes && bytes.length >= 45 ? bytes[44] : null;
}

const isTokenOwner = (o) => o === PROGRAMS.token || o === PROGRAMS.token2022;

function snapshot(acc) {
  if (!acc) return { exists: false, lamports: 0n, owner: null, token: null };
  const bytes = fromBase64(Array.isArray(acc.data) ? acc.data[0] : acc.data);
  return {
    exists: true,
    lamports: BigInt(acc.lamports),
    owner: acc.owner,
    token: isTokenOwner(acc.owner) ? parseTokenAccount(bytes) : null,
  };
}

/** Network fee the executor would pay; the replay charges it to the vault, so it is added back. */
function feeLamports(message, keys) {
  let price = 0n;
  let limit = null;
  let other = 0;
  for (const ix of message.instructions) {
    if (keys.all[ix.programIdIndex] === PROGRAMS.computeBudget) {
      const r = new Reader(ix.data);
      const tag = r.u8();
      if (tag === 2) limit = BigInt(r.u32());
      if (tag === 3) price = r.u64();
    } else other++;
  }
  const units = limit ?? BigInt(Math.min(1_400_000, 200_000 * Math.max(1, other)));
  return 5000n * BigInt(message.numSigners) + (price * units + 999_999n) / 1_000_000n;
}

/**
 * @param rpc      Rpc for the multisig's network
 * @param message  decoded VaultTransactionMessage
 * @param keys     resolveMessageKeys() result
 * @param vault    vault address (account 0 of the message, the fee payer in the replay)
 * @returns { ok, err, logs, unitsConsumed, sol: [...], tokens: [...], delegates: [...], ownerChanges: [...] }
 */
/**
 * Squads lets a vault message load program ids from lookup tables (it executes by CPI), but a v0 transaction
 * must list every invoked program among its static keys. Programs found in lookup tables are moved to the end
 * of the static keys (read-only, unsigned), removed from their tables, and every index is remapped.
 */
export function prepareForSimulation(message, keys) {
  const nStatic = message.accountKeys.length;
  const promoted = [...new Set(message.instructions.filter((ix) => ix.programIdIndex >= nStatic).map((ix) => keys.all[ix.programIdIndex]))];
  const staticKeys = [...message.accountKeys, ...promoted];
  const header = [message.numSigners, message.numSigners - message.numWritableSigners, staticKeys.length - message.numSigners - message.numWritableNonSigners];
  // walk the tables in order, as the runtime does, keeping entries that were not promoted
  let cursorW = nStatic;
  const writableTotal = keys.all.length - nStatic - keys.readonlyLookupCount;
  let cursorR = nStatic + writableTotal;
  const lookups = [];
  const writableOut = [];
  const readonlyOut = [];
  for (const l of message.addressTableLookups) {
    const w = [];
    const r = [];
    l.writableIndexes.forEach((idx) => {
      const addr = keys.all[cursorW++];
      if (!promoted.includes(addr)) {
        w.push(idx);
        writableOut.push(addr);
      }
    });
    l.readonlyIndexes.forEach((idx) => {
      const addr = keys.all[cursorR++];
      if (!promoted.includes(addr)) {
        r.push(idx);
        readonlyOut.push(addr);
      }
    });
    if (w.length || r.length) lookups.push({ accountKey: l.accountKey, writableIndexes: w, readonlyIndexes: r });
  }
  const order = [...staticKeys, ...writableOut, ...readonlyOut];
  const pos = new Map(order.map((a, i) => [a, i]));
  const instructions = message.instructions.map((ix) => ({
    programIdIndex: pos.get(keys.all[ix.programIdIndex]),
    accountIndexes: ix.accountIndexes.map((i) => pos.get(keys.all[i])),
    data: ix.data,
  }));
  return { header, staticKeys, lookups, instructions, promoted };
}

export async function simulateVaultTransaction(rpc, { message, keys, vault }) {
  const prepared = prepareForSimulation(message, keys);
  const msgBytes = v0MessageFromParts({
    header: prepared.header,
    keys: prepared.staticKeys,
    blockhash: ZERO_HASH,
    instructions: prepared.instructions,
    lookups: prepared.lookups,
  });
  const tx = wireTransaction(msgBytes, new Array(message.numSigners).fill(null));

  // Read every writable account first, then watch the ones that can hold value for someone: the vault, token
  // accounts (the vault's first), wallets, and accounts the transaction creates. Program state (pools, markets)
  // is left out; its owners' balances show up in their token accounts.
  const writable = [...new Set([vault, ...keys.all.filter((_, i) => keys.isWritable(i))])];
  const preAll = await rpc.multipleAccounts(writable);
  const rank = (addr, acc) => {
    if (addr === vault) return 0;
    if (!acc) return 2;
    if (isTokenOwner(acc.owner)) return snapshot(acc).token?.owner === vault ? 1 : 3;
    if (acc.owner === PROGRAMS.system) return 3;
    return 9;
  };
  const ranked = writable.map((a, i) => ({ a, acc: preAll[i], r: rank(a, preAll[i]) })).filter((x) => x.r < 9);
  ranked.sort((x, y) => x.r - y.r);
  const chosen = ranked.slice(0, MAX_WATCH);
  const watch = chosen.map((x) => x.a);
  const pre = chosen.map((x) => x.acc);
  const sim = await rpc.call("simulateTransaction", [
    toBase64(tx),
    { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed", accounts: { encoding: "base64", addresses: watch } },
  ]);
  const v = sim?.value || {};
  const result = { ok: !v.err, err: v.err || null, logs: v.logs || [], unitsConsumed: v.unitsConsumed ?? null, watched: watch.length, writable: writable.length, sol: [], tokens: [], delegates: [], ownerChanges: [] };
  if (v.err || !v.accounts) return result;

  const fee = feeLamports(message, keys);
  const before = pre.map(snapshot);
  const after = v.accounts.map(snapshot);

  // decimals for every mint involved
  const mints = [...new Set([...before, ...after].map((s) => s.token?.mint).filter(Boolean))];
  const mintAccs = mints.length ? await rpc.multipleAccounts(mints) : [];
  const decimals = new Map(mints.map((m, i) => [m, parseMintDecimals(mintAccs[i] ? fromBase64(mintAccs[i].data[0]) : null)]));

  watch.forEach((address, i) => {
    const b = before[i];
    const a = after[i];
    let dLamports = a.lamports - b.lamports;
    if (address === vault) dLamports += fee;
    const tokenSide = a.token || b.token;
    if (dLamports !== 0n && !tokenSide) {
      result.sol.push({ address, owner: a.owner || b.owner, before: b.lamports.toString(), after: a.lamports.toString(), delta: dLamports.toString(), created: !b.exists && a.exists, closed: b.exists && !a.exists });
    }
    if (tokenSide) {
      const mint = tokenSide.mint;
      const dec = decimals.get(mint);
      const delta = (a.token?.amount ?? 0n) - (b.token?.amount ?? 0n);
      if (delta !== 0n || (!b.exists && a.exists) || (b.exists && !a.exists)) {
        result.tokens.push({
          account: address,
          owner: tokenSide.owner,
          mint,
          decimals: dec,
          before: (b.token?.amount ?? 0n).toString(),
          after: (a.token?.amount ?? 0n).toString(),
          delta: delta.toString(),
          created: !b.exists && a.exists,
          closed: b.exists && !a.exists,
          rentLamports: (a.lamports - b.lamports).toString(),
        });
      }
      if (a.token && a.token.delegate && a.token.delegate !== b.token?.delegate) {
        result.delegates.push({ account: address, owner: a.token.owner, mint, decimals: dec, delegate: a.token.delegate, allowance: a.token.delegatedAmount.toString(), balance: a.token.amount.toString() });
      }
      if (a.token && b.token && a.token.owner !== b.token.owner) {
        result.ownerChanges.push({ account: address, mint, decimals: dec, from: b.token.owner, to: a.token.owner, balance: a.token.amount.toString() });
      }
    }
  });
  return result;
}

