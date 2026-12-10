// Reads a Squads v4 multisig and its proposals straight from chain: the multisig account, the last proposals,
// each proposal's transaction (vault, config or batch), lookup tables, and the memo the proposer attached.

import { b58decode, b58encode } from "./b58.js";
import { fromBase64, utf8Decode } from "./bytes.js";
import { PROGRAMS, decodeInstruction } from "./programs.js";
import {
  SQUADS_PROGRAM,
  accountKind,
  decodeBatch,
  decodeConfigTransaction,
  decodeMultisig,
  decodeProposal,
  decodeSquadsInstruction,
  decodeVaultTransaction,
  ephemeralSignerPda,
  proposalPda,
  transactionPda,
  vaultPda,
} from "./squads.js";

const data = (acc) => (acc ? fromBase64(acc.data[0]) : null);

export async function loadMultisig(rpc, address) {
  const acc = await rpc.accountInfo(address);
  if (!acc) return { error: "not-found" };
  if (acc.owner !== SQUADS_PROGRAM) return { error: "not-squads", owner: acc.owner };
  const bytes = data(acc);
  const kind = await accountKind(bytes);
  if (kind !== "Multisig") return { error: "not-multisig", kind };
  const ms = decodeMultisig(bytes);
  const [vault] = await vaultPda(address, 0);
  return { address, vault, ...ms };
}

/**
 * The newest `count` proposals (by transaction index), with their transaction accounts.
 * Returns [{ index, proposal, proposalAddress, transactionAddress, kind, transaction }].
 */
export async function loadProposals(rpc, multisig, { count = 10, fromIndex } = {}) {
  const top = fromIndex ?? multisig.transactionIndex;
  const indexes = [];
  for (let i = top; i >= 1 && indexes.length < count; i--) indexes.push(i);
  if (!indexes.length) return [];
  const pdas = [];
  for (const i of indexes) {
    pdas.push((await proposalPda(multisig.address, i))[0], (await transactionPda(multisig.address, i))[0]);
  }
  const accs = await rpc.multipleAccounts(pdas);
  const out = [];
  for (let k = 0; k < indexes.length; k++) {
    const pAcc = accs[2 * k];
    const tAcc = accs[2 * k + 1];
    const entry = { index: indexes[k], proposalAddress: pdas[2 * k], transactionAddress: pdas[2 * k + 1], proposal: null, kind: null, transaction: null };
    if (pAcc && pAcc.owner === SQUADS_PROGRAM) entry.proposal = decodeProposal(data(pAcc));
    if (tAcc && tAcc.owner === SQUADS_PROGRAM) {
      const bytes = data(tAcc);
      entry.kind = await accountKind(bytes);
      try {
        if (entry.kind === "VaultTransaction") entry.transaction = decodeVaultTransaction(bytes);
        else if (entry.kind === "ConfigTransaction") entry.transaction = decodeConfigTransaction(bytes);
        else if (entry.kind === "Batch") entry.transaction = decodeBatch(bytes);
      } catch (e) {
        entry.decodeError = e.message;
      }
    }
    out.push(entry);
  }
  return out;
}

/** Full account list of a vault message: static keys, then writable and read-only keys loaded from lookup tables. */
export async function resolveMessageKeys(rpc, message) {
  const keys = [...message.accountKeys];
  const writable = [];
  const readonly = [];
  if (message.addressTableLookups.length) {
    const tables = await rpc.multipleAccounts(message.addressTableLookups.map((l) => l.accountKey));
    message.addressTableLookups.forEach((l, i) => {
      const bytes = data(tables[i]);
      if (!bytes) throw new Error(`Lookup table ${l.accountKey} not found`);
      const addr = (j) => {
        const off = 56 + 32 * j;
        return bytesToAddress(bytes.slice(off, off + 32));
      };
      for (const j of l.writableIndexes) writable.push(addr(j));
      for (const j of l.readonlyIndexes) readonly.push(addr(j));
    });
  }
  const all = [...keys, ...writable, ...readonly];
  const nStatic = keys.length;
  const isWritable = (i) =>
    i < nStatic
      ? i < message.numWritableSigners || (i >= message.numSigners && i < message.numSigners + message.numWritableNonSigners)
      : i < nStatic + writable.length;
  return { all, isWritable, isSigner: (i) => i < message.numSigners, readonlyLookupCount: readonly.length };
}

function bytesToAddress(b) {
  return b58encode(b);
}

/** Decodes every instruction of a vault message into actions (see programs.js). */
export async function decodeVaultMessage(message, keys) {
  const actions = [];
  for (const ix of message.instructions) {
    actions.push(
      await decodeInstruction({
        programId: keys.all[ix.programIdIndex],
        accounts: ix.accountIndexes.map((i) => keys.all[i]),
        data: ix.data,
      }),
    );
  }
  return actions;
}

export async function ephemeralSigners(transactionAddress, count) {
  const out = [];
  for (let i = 0; i < count; i++) out.push((await ephemeralSignerPda(transactionAddress, i))[0]);
  return out;
}

/**
 * What the proposer wrote: the memo of the Squads create instruction and any Memo-program text in the same
 * transaction. Reads the oldest signature of the transaction account. Returns { memo, createdTx, creator, createdAt }.
 */
export async function proposerMemo(rpc, transactionAddress) {
  const sigs = await rpc.signatures(transactionAddress, { limit: 50 });
  if (!sigs?.length) return { memo: null };
  const first = sigs[sigs.length - 1];
  const tx = await rpc.transaction(first.signature);
  if (!tx) return { memo: null, createdTx: first.signature };
  const msg = tx.transaction.message;
  const keys = [...msg.accountKeys, ...(tx.meta?.loadedAddresses?.writable || []), ...(tx.meta?.loadedAddresses?.readonly || [])];
  const texts = [];
  for (const ix of msg.instructions) {
    const program = keys[ix.programIdIndex];
    const bytes = b58decode(ix.data);
    if (program === SQUADS_PROGRAM) {
      const d = await decodeSquadsInstruction(bytes);
      if (d?.memo) texts.push(d.memo);
    } else if (program === PROGRAMS.memo || program === PROGRAMS.memoV1) {
      texts.push(utf8Decode(bytes));
    }
  }
  return { memo: texts.length ? [...new Set(texts)].join(" | ") : null, createdTx: first.signature, createdAt: tx.blockTime ? tx.blockTime * 1000 : null };
}
