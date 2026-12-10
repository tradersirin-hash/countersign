// Known Solana programs: builders for the instructions the demo needs, and a decoder that turns any
// instruction of a known program into a plain "action" the policy can reason about. Anything else is
// reported as an unrecognised program call and left to simulation.

import { Reader, Writer, utf8Decode, utf8Encode } from "./bytes.js";
import { findProgramAddress } from "./pda.js";
import { b58decode } from "./b58.js";
import { SQUADS_PROGRAM, decodeSquadsInstruction } from "./squads.js";

export const PROGRAMS = {
  system: "11111111111111111111111111111111",
  token: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  token2022: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
  ata: "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
  memo: "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
  memoV1: "Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo",
  computeBudget: "ComputeBudget111111111111111111111111111111",
  upgradeableLoader: "BPFLoaderUpgradeab1e11111111111111111111111",
  stake: "Stake11111111111111111111111111111111111111",
  squads: SQUADS_PROGRAM,
};

export const PROGRAM_LABELS = {
  [PROGRAMS.system]: "System Program",
  [PROGRAMS.token]: "SPL Token",
  [PROGRAMS.token2022]: "Token-2022",
  [PROGRAMS.ata]: "Associated Token Account",
  [PROGRAMS.memo]: "Memo",
  [PROGRAMS.memoV1]: "Memo (v1)",
  [PROGRAMS.computeBudget]: "Compute Budget",
  [PROGRAMS.upgradeableLoader]: "BPF Upgradeable Loader",
  [PROGRAMS.stake]: "Stake Program",
  [PROGRAMS.squads]: "Squads v4",
  JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4: "Jupiter Aggregator v6",
};

const key = (pubkey, isSigner, isWritable) => ({ pubkey, isSigner, isWritable });
const isTokenProgram = (p) => p === PROGRAMS.token || p === PROGRAMS.token2022;

// ---- builders ----

export function systemTransfer(from, to, lamports) {
  return { programId: PROGRAMS.system, keys: [key(from, true, true), key(to, false, true)], data: new Writer().u32(2).u64(lamports).bytes() };
}

export function systemCreateAccount(from, account, lamports, space, owner) {
  return {
    programId: PROGRAMS.system,
    keys: [key(from, true, true), key(account, true, true)],
    data: new Writer().u32(0).u64(lamports).u64(space).pubkey(owner).bytes(),
  };
}

export function initializeMint2(mint, decimals, mintAuthority, freezeAuthority = null, tokenProgram = PROGRAMS.token) {
  const w = new Writer().u8(20).u8(decimals).pubkey(mintAuthority);
  if (freezeAuthority) w.u8(1).pubkey(freezeAuthority);
  else w.u8(0);
  return { programId: tokenProgram, keys: [key(mint, false, true)], data: w.bytes() };
}

export async function associatedTokenAddress(owner, mint, tokenProgram = PROGRAMS.token) {
  const [addr] = await findProgramAddress([b58decode(owner), b58decode(tokenProgram), b58decode(mint)], PROGRAMS.ata);
  return addr;
}

export async function createAtaIdempotent(payer, owner, mint, tokenProgram = PROGRAMS.token) {
  const ata = await associatedTokenAddress(owner, mint, tokenProgram);
  return {
    ata,
    ix: {
      programId: PROGRAMS.ata,
      keys: [key(payer, true, true), key(ata, false, true), key(owner, false, false), key(mint, false, false), key(PROGRAMS.system, false, false), key(tokenProgram, false, false)],
      data: Uint8Array.of(1),
    },
  };
}

export function mintTo(mint, destination, authority, amount, tokenProgram = PROGRAMS.token) {
  return { programId: tokenProgram, keys: [key(mint, false, true), key(destination, false, true), key(authority, true, false)], data: new Writer().u8(7).u64(amount).bytes() };
}

export function transferChecked(source, mint, destination, owner, amount, decimals, tokenProgram = PROGRAMS.token) {
  return {
    programId: tokenProgram,
    keys: [key(source, false, true), key(mint, false, false), key(destination, false, true), key(owner, true, false)],
    data: new Writer().u8(12).u64(amount).u8(decimals).bytes(),
  };
}

export function tokenApprove(source, delegate, owner, amount, tokenProgram = PROGRAMS.token) {
  return { programId: tokenProgram, keys: [key(source, false, true), key(delegate, false, false), key(owner, true, false)], data: new Writer().u8(4).u64(amount).bytes() };
}

export function memoInstruction(text, signers = []) {
  return { programId: PROGRAMS.memo, keys: signers.map((s) => key(s, true, false)), data: utf8Encode(text) };
}

// ---- decoder ----

const U64_MAX = 18446744073709551615n;
const TOKEN_AUTHORITY_TYPES = ["MintTokens", "FreezeAccount", "AccountOwner", "CloseAccount", "TransferFeeConfig", "WithheldWithdraw", "CloseMint", "InterestRate", "PermanentDelegate", "ConfidentialTransferMint", "TransferHookProgramId", "ConfidentialTransferFeeConfig", "MetadataPointer", "GroupPointer", "GroupMemberPointer", "ScaledUiAmount", "Pause"];
const STAKE_AUTHORIZE = ["Staker", "Withdrawer"];

/**
 * Turns one instruction into an action: { program, programLabel, type, power, accounts, ... }.
 * `power` marks anything that changes who controls funds, code or the multisig itself.
 * `accounts` are the instruction's account addresses in order.
 */
export async function decodeInstruction({ programId, accounts, data }) {
  const base = { program: programId, programLabel: PROGRAM_LABELS[programId] || null, accounts, power: false };
  try {
    if (programId === PROGRAMS.system) return { ...base, ...decodeSystem(accounts, data) };
    if (isTokenProgram(programId)) return { ...base, ...decodeToken(accounts, data) };
    if (programId === PROGRAMS.ata) return { ...base, type: "createTokenAccount", payer: accounts[0], tokenAccount: accounts[1], owner: accounts[2], mint: accounts[3] };
    if (programId === PROGRAMS.memo || programId === PROGRAMS.memoV1) return { ...base, type: "memo", text: utf8Decode(data) };
    if (programId === PROGRAMS.computeBudget) return { ...base, type: "computeBudget" };
    if (programId === PROGRAMS.upgradeableLoader) return { ...base, ...decodeLoader(accounts, data) };
    if (programId === PROGRAMS.stake) return { ...base, ...decodeStake(accounts, data) };
    if (programId === PROGRAMS.squads) {
      const d = await decodeSquadsInstruction(data);
      return { ...base, type: "squads", squads: d?.name || "unknown", power: true };
    }
  } catch (e) {
    return { ...base, type: "undecodable", error: e.message };
  }
  return { ...base, type: "unknownProgram" };
}

function decodeSystem(a, data) {
  const r = new Reader(data);
  const tag = r.u32();
  switch (tag) {
    case 0:
      return { type: "createAccount", from: a[0], account: a[1], lamports: r.u64().toString(), space: Number(r.u64()), owner: r.pubkey() };
    case 1:
      return { type: "assign", account: a[0], owner: r.pubkey(), power: true };
    case 2:
      return { type: "solTransfer", from: a[0], to: a[1], lamports: r.u64().toString() };
    case 8:
      return { type: "allocate", account: a[0] };
    default:
      return { type: "system", tag };
  }
}

function decodeToken(a, data) {
  const r = new Reader(data);
  const tag = r.u8();
  switch (tag) {
    case 3:
      return { type: "tokenTransfer", source: a[0], destination: a[1], authority: a[2], amount: r.u64().toString() };
    case 12:
      return { type: "tokenTransfer", source: a[0], mint: a[1], destination: a[2], authority: a[3], amount: r.u64().toString(), decimals: r.u8() };
    case 4: {
      const amount = r.u64();
      return { type: "tokenApprove", source: a[0], delegate: a[1], authority: a[2], amount: amount.toString(), unlimited: amount === U64_MAX, power: true };
    }
    case 13: {
      const amount = r.u64();
      return { type: "tokenApprove", source: a[0], mint: a[1], delegate: a[2], authority: a[3], amount: amount.toString(), decimals: r.u8(), unlimited: amount === U64_MAX, power: true };
    }
    case 5:
      return { type: "tokenRevoke", source: a[0], authority: a[1] };
    case 6: {
      const authorityType = TOKEN_AUTHORITY_TYPES[r.u8()] || "Unknown";
      const newAuthority = r.u8() ? r.pubkey() : null;
      return { type: "tokenSetAuthority", target: a[0], authority: a[1], authorityType, newAuthority, power: true };
    }
    case 7:
    case 14:
      return { type: "mintTo", mint: a[0], destination: a[1], authority: a[2], amount: r.u64().toString(), power: true };
    case 8:
    case 15:
      return { type: "burn", source: a[0], mint: a[1], authority: a[2], amount: r.u64().toString() };
    case 9:
      return { type: "closeTokenAccount", account: a[0], destination: a[1], authority: a[2] };
    case 10:
    case 11:
      return { type: tag === 10 ? "freeze" : "thaw", account: a[0], mint: a[1], authority: a[2], power: true };
    case 17:
      return { type: "syncNative", account: a[0] };
    case 1:
    case 16:
    case 18:
      return { type: "initTokenAccount", account: a[0], mint: a[1] };
    case 0:
    case 20:
      return { type: "initMint", mint: a[0] };
    default:
      return { type: "token", tag };
  }
}

function decodeLoader(a, data) {
  const tag = new Reader(data).u32();
  switch (tag) {
    case 3:
      return { type: "programUpgrade", programData: a[0], programId: a[1], buffer: a[2], spill: a[3], authority: a[6], power: true };
    case 4:
      return { type: "programSetAuthority", target: a[0], authority: a[1], newAuthority: a[2] || null, power: true };
    case 7:
      return { type: "programSetAuthority", target: a[0], authority: a[1], newAuthority: a[2] || null, power: true };
    case 5:
      return { type: "programClose", target: a[0], recipient: a[1], power: true };
    case 6:
      return { type: "programExtend", programData: a[0] };
    default:
      return { type: "loader", tag, power: true };
  }
}

function decodeStake(a, data) {
  const r = new Reader(data);
  const tag = r.u32();
  switch (tag) {
    case 1: {
      const newAuthority = r.pubkey();
      return { type: "stakeAuthorize", stakeAccount: a[0], newAuthority, role: STAKE_AUTHORIZE[r.u32()] || "Unknown", power: true };
    }
    case 2:
      return { type: "stakeDelegate", stakeAccount: a[0], vote: a[1] };
    case 4:
      return { type: "stakeWithdraw", stakeAccount: a[0], to: a[1], lamports: r.u64().toString() };
    case 5:
      return { type: "stakeDeactivate", stakeAccount: a[0] };
    default:
      return { type: "stake", tag };
  }
}
