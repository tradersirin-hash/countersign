// Squads v4 without the SDK: PDAs, account decoders and the instructions Countersign needs.
// Layouts follow the program's own Anchor IDL (read from chain at the IDL account
// 6i4UjrDtkc7dqEmCyNDRfoxnAhDKSrY92u96Z74nRFdX, v2.1.0 on devnet, v2.0.0 on mainnet).

import { Reader, Writer, equalBytes, utf8Encode } from "./bytes.js";
import { findProgramAddress, sha256, u64le } from "./pda.js";
import { b58decode } from "./b58.js";
import { compileKeys, compileInstructions } from "./tx.js";

export const SQUADS_PROGRAM = "SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf";
export const SYSTEM_PROGRAM = "11111111111111111111111111111111";

export const PERMISSION = { Initiate: 1, Vote: 2, Execute: 4 };

export function permissionNames(mask) {
  return Object.entries(PERMISSION)
    .filter(([, bit]) => mask & bit)
    .map(([name]) => name);
}

export const SQUADS_ERRORS = {
  6004: "Unauthorized", 6005: "NotAMember", 6007: "StaleProposal", 6008: "InvalidProposalStatus",
  6010: "AlreadyApproved", 6011: "AlreadyRejected", 6012: "AlreadyCancelled", 6021: "TimeLockNotReleased",
  6034: "ProposalForAnotherMultisig",
};

// ---- discriminators (Anchor: first 8 bytes of sha256("global:<snake_name>") / sha256("account:<Name>")) ----

const disc = new Map();
async function discriminator(preimage) {
  if (!disc.has(preimage)) disc.set(preimage, (await sha256(utf8Encode(preimage))).slice(0, 8));
  return disc.get(preimage);
}
const ix = (name) => discriminator(`global:${name}`);
const acct = (name) => discriminator(`account:${name}`);

export const ACCOUNT_KINDS = ["Multisig", "Proposal", "VaultTransaction", "ConfigTransaction", "Batch", "ProgramConfig", "SpendingLimit"];

/** Name of the Squads account type for raw account data, or null. */
export async function accountKind(data) {
  for (const name of ACCOUNT_KINDS) if (equalBytes(data.slice(0, 8), await acct(name))) return name;
  return null;
}

export const INSTRUCTION_NAMES = [
  "multisig_create_v2", "multisig_add_member", "multisig_remove_member", "multisig_change_threshold", "multisig_set_time_lock",
  "multisig_set_config_authority", "multisig_set_rent_collector", "multisig_add_spending_limit", "multisig_remove_spending_limit",
  "config_transaction_create", "config_transaction_execute", "vault_transaction_create", "vault_transaction_execute",
  "transaction_buffer_create", "vault_transaction_create_from_buffer", "batch_create", "batch_add_transaction", "batch_execute_transaction",
  "proposal_create", "proposal_activate", "proposal_approve", "proposal_reject", "proposal_cancel", "proposal_cancel_v2",
  "spending_limit_use", "vault_transaction_accounts_close", "config_transaction_accounts_close",
];

/** snake_case instruction name for Squads instruction data, or null. */
export async function instructionName(data) {
  for (const name of INSTRUCTION_NAMES) if (equalBytes(data.slice(0, 8), await ix(name))) return name;
  return null;
}

// ---- PDAs ----

const PREFIX = "multisig";

export async function multisigPda(createKey) {
  return findProgramAddress([PREFIX, PREFIX, b58decode(createKey)], SQUADS_PROGRAM);
}
export async function programConfigPda() {
  return findProgramAddress([PREFIX, "program_config"], SQUADS_PROGRAM);
}
export async function vaultPda(multisig, index = 0) {
  return findProgramAddress([PREFIX, b58decode(multisig), "vault", Uint8Array.of(index)], SQUADS_PROGRAM);
}
export async function transactionPda(multisig, index) {
  return findProgramAddress([PREFIX, b58decode(multisig), "transaction", u64le(index)], SQUADS_PROGRAM);
}
export async function proposalPda(multisig, index) {
  return findProgramAddress([PREFIX, b58decode(multisig), "transaction", u64le(index), "proposal"], SQUADS_PROGRAM);
}
export async function ephemeralSignerPda(transaction, index) {
  return findProgramAddress([PREFIX, b58decode(transaction), "ephemeral_signer", Uint8Array.of(index)], SQUADS_PROGRAM);
}

// ---- account decoders ----

const member = (r) => {
  const key = r.pubkey();
  const mask = r.u8();
  return { key, mask, permissions: permissionNames(mask) };
};

export function decodeMultisig(data) {
  const r = new Reader(data, 8);
  return {
    createKey: r.pubkey(),
    configAuthority: r.pubkey(),
    threshold: r.u16(),
    timeLock: r.u32(),
    transactionIndex: Number(r.u64()),
    staleTransactionIndex: Number(r.u64()),
    rentCollector: r.option((x) => x.pubkey()),
    bump: r.u8(),
    members: r.vec(member),
  };
}

const PROPOSAL_STATUS = ["Draft", "Active", "Rejected", "Approved", "Executing", "Executed", "Cancelled"];

export function decodeProposal(data) {
  const r = new Reader(data, 8);
  const multisig = r.pubkey();
  const transactionIndex = Number(r.u64());
  const tag = r.u8();
  const status = PROPOSAL_STATUS[tag] || `Unknown(${tag})`;
  const timestamp = status === "Executing" ? null : Number(r.i64());
  return {
    multisig,
    transactionIndex,
    status,
    statusTimestamp: timestamp,
    bump: r.u8(),
    approved: r.vec((x) => x.pubkey()),
    rejected: r.vec((x) => x.pubkey()),
    cancelled: r.vec((x) => x.pubkey()),
  };
}

function vaultMessage(r) {
  return {
    numSigners: r.u8(),
    numWritableSigners: r.u8(),
    numWritableNonSigners: r.u8(),
    accountKeys: r.vec((x) => x.pubkey()),
    instructions: r.vec((x) => ({ programIdIndex: x.u8(), accountIndexes: [...x.bytesVec()], data: x.bytesVec() })),
    addressTableLookups: r.vec((x) => ({ accountKey: x.pubkey(), writableIndexes: [...x.bytesVec()], readonlyIndexes: [...x.bytesVec()] })),
  };
}

export function decodeVaultTransaction(data) {
  const r = new Reader(data, 8);
  return {
    multisig: r.pubkey(),
    creator: r.pubkey(),
    index: Number(r.u64()),
    bump: r.u8(),
    vaultIndex: r.u8(),
    vaultBump: r.u8(),
    ephemeralSignerBumps: [...r.bytesVec()],
    message: vaultMessage(r),
  };
}

const PERIODS = ["OneTime", "Day", "Week", "Month"];

function configAction(r) {
  const tag = r.u8();
  switch (tag) {
    case 0:
      return { type: "AddMember", member: member(r) };
    case 1:
      return { type: "RemoveMember", member: r.pubkey() };
    case 2:
      return { type: "ChangeThreshold", threshold: r.u16() };
    case 3:
      return { type: "SetTimeLock", timeLock: r.u32() };
    case 4:
      return {
        type: "AddSpendingLimit",
        createKey: r.pubkey(),
        vaultIndex: r.u8(),
        mint: r.pubkey(),
        amount: r.u64().toString(),
        period: PERIODS[r.u8()],
        members: r.vec((x) => x.pubkey()),
        destinations: r.vec((x) => x.pubkey()),
      };
    case 5:
      return { type: "RemoveSpendingLimit", spendingLimit: r.pubkey() };
    case 6:
      return { type: "SetRentCollector", rentCollector: r.option((x) => x.pubkey()) };
    default:
      throw new Error(`Unknown config action ${tag}`);
  }
}

export function decodeConfigTransaction(data) {
  const r = new Reader(data, 8);
  return { multisig: r.pubkey(), creator: r.pubkey(), index: Number(r.u64()), bump: r.u8(), actions: r.vec(configAction) };
}

export function decodeBatch(data) {
  const r = new Reader(data, 8);
  return {
    multisig: r.pubkey(),
    creator: r.pubkey(),
    index: Number(r.u64()),
    bump: r.u8(),
    vaultIndex: r.u8(),
    vaultBump: r.u8(),
    size: r.u32(),
    executedTransactionIndex: r.u32(),
  };
}

export function decodeProgramConfig(data) {
  const r = new Reader(data, 8);
  return { authority: r.pubkey(), multisigCreationFee: r.u64(), treasury: r.pubkey() };
}

// ---- instruction args (for reading the memo a proposer attached) ----

/** Decodes the args of the Squads instructions that carry a memo. Returns { name, memo, ... } or null. */
export async function decodeSquadsInstruction(data) {
  const name = await instructionName(data);
  if (!name) return null;
  const r = new Reader(data, 8);
  try {
    switch (name) {
      case "vault_transaction_create": {
        const vaultIndex = r.u8();
        const ephemeralSigners = r.u8();
        const message = r.bytesVec();
        return { name, vaultIndex, ephemeralSigners, messageLength: message.length, memo: r.option((x) => x.string()) };
      }
      case "config_transaction_create": {
        const actions = r.vec(configAction);
        return { name, actions, memo: r.option((x) => x.string()) };
      }
      case "batch_create":
        return { name, vaultIndex: r.u8(), memo: r.option((x) => x.string()) };
      case "proposal_create":
        return { name, transactionIndex: Number(r.u64()), draft: r.bool() };
      case "proposal_approve":
      case "proposal_reject":
      case "proposal_cancel":
      case "proposal_cancel_v2":
        return { name, memo: r.option((x) => x.string()) };
      default:
        return { name };
    }
  } catch {
    return { name };
  }
}

// ---- instructions ----

const key = (pubkey, isSigner, isWritable) => ({ pubkey, isSigner, isWritable });

async function data(name, write) {
  const w = new Writer();
  w.raw(await ix(name));
  write?.(w);
  return w.bytes();
}

const optString = (w, s) => w.option(s, (x, v) => x.string(v));

/** Vote on a proposal. `vote` is "approve" or "reject". The memo is stored in the instruction data. */
export async function voteInstruction({ vote, multisig, member: voter, proposal, memo = null }) {
  const name = vote === "approve" ? "proposal_approve" : vote === "reject" ? "proposal_reject" : null;
  if (!name) throw new Error(`Unknown vote ${vote}`);
  return {
    programId: SQUADS_PROGRAM,
    keys: [key(multisig, false, false), key(voter, true, true), key(proposal, false, true)],
    data: await data(name, (w) => optString(w, memo)),
  };
}

export async function multisigCreateV2Instruction({ createKey, creator, threshold, members, timeLock = 0, configAuthority = null, rentCollector = null, memo = null }) {
  const [programConfig] = await programConfigPda();
  const [multisig] = await multisigPda(createKey);
  return {
    programConfig,
    multisig,
    build: async (treasury) => ({
      programId: SQUADS_PROGRAM,
      keys: [
        key(programConfig, false, false),
        key(treasury, false, true),
        key(multisig, false, true),
        key(createKey, true, false),
        key(creator, true, true),
        key(SYSTEM_PROGRAM, false, false),
      ],
      data: await data("multisig_create_v2", (w) => {
        w.option(configAuthority, (x, v) => x.pubkey(v));
        w.u16(threshold);
        w.vec(members, (x, m) => x.pubkey(m.key).u8(m.mask));
        w.u32(timeLock);
        w.option(rentCollector, (x, v) => x.pubkey(v));
        optString(w, memo);
      }),
    }),
  };
}

/**
 * Serialises inner instructions as a Squads TransactionMessage (u8-prefixed SmallVecs, u16 data length),
 * with the vault as the paying signer, as the official SDK does.
 */
export function transactionMessageBytes(instructions, vault) {
  const c = compileKeys(instructions, vault);
  const compiled = compileInstructions(instructions, c.keys);
  const w = new Writer();
  w.u8(c.numSigners).u8(c.numWritableSigners).u8(c.numWritableNonSigners);
  w.u8(c.keys.length);
  for (const k of c.keys) w.pubkey(k);
  w.u8(compiled.length);
  for (const i of compiled) {
    w.u8(i.programIdIndex);
    w.u8(i.accountIndexes.length);
    w.raw(Uint8Array.from(i.accountIndexes));
    w.u16(i.data.length);
    w.raw(i.data);
  }
  w.u8(0); // no address table lookups
  return w.bytes();
}

export async function vaultTransactionCreateInstruction({ multisig, transaction, creator, rentPayer, vaultIndex = 0, ephemeralSigners = 0, message, memo = null }) {
  return {
    programId: SQUADS_PROGRAM,
    keys: [key(multisig, false, true), key(transaction, false, true), key(creator, true, false), key(rentPayer, true, true), key(SYSTEM_PROGRAM, false, false)],
    data: await data("vault_transaction_create", (w) => {
      w.u8(vaultIndex).u8(ephemeralSigners).bytesVec(message);
      optString(w, memo);
    }),
  };
}

export async function configTransactionCreateInstruction({ multisig, transaction, creator, rentPayer, actions, memo = null }) {
  return {
    programId: SQUADS_PROGRAM,
    keys: [key(multisig, false, true), key(transaction, false, true), key(creator, true, false), key(rentPayer, true, true), key(SYSTEM_PROGRAM, false, false)],
    data: await data("config_transaction_create", (w) => {
      w.vec(actions, (x, a) => {
        switch (a.type) {
          case "AddMember":
            x.u8(0).pubkey(a.member.key).u8(a.member.mask);
            break;
          case "RemoveMember":
            x.u8(1).pubkey(a.member);
            break;
          case "ChangeThreshold":
            x.u8(2).u16(a.threshold);
            break;
          case "SetTimeLock":
            x.u8(3).u32(a.timeLock);
            break;
          default:
            throw new Error(`Config action ${a.type} is not supported by this builder`);
        }
      });
      optString(w, memo);
    }),
  };
}

export async function proposalCreateInstruction({ multisig, proposal, creator, rentPayer, transactionIndex, draft = false }) {
  return {
    programId: SQUADS_PROGRAM,
    keys: [key(multisig, false, false), key(proposal, false, true), key(creator, true, false), key(rentPayer, true, true), key(SYSTEM_PROGRAM, false, false)],
    data: await data("proposal_create", (w) => w.u64(transactionIndex).bool(draft)),
  };
}

/**
 * Execute an approved vault transaction. Remaining accounts: lookup tables, then the message's static keys,
 * with the vault and ephemeral signers marked as non-signers (the program signs for them).
 */
export async function vaultTransactionExecuteInstruction({ multisig, proposal, transaction, member: executor, message }) {
  const remaining = message.accountKeys.map((k, i) => {
    const isWritable = i < message.numWritableSigners || (i >= message.numSigners && i < message.numSigners + message.numWritableNonSigners);
    return key(k, false, isWritable);
  });
  return {
    programId: SQUADS_PROGRAM,
    keys: [key(multisig, false, false), key(proposal, false, true), key(transaction, false, false), key(executor, true, false), ...remaining],
    data: await data("vault_transaction_execute"),
  };
}
