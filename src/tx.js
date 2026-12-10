// Transaction building without an SDK: compile instructions into a legacy or v0 message, sign with Ed25519
// through WebCrypto, and serialise to the wire format. Instructions use the familiar shape
// { programId, keys: [{ pubkey, isSigner, isWritable }], data: Uint8Array }.

import { b58decode, b58encode } from "./b58.js";
import { Writer, concat, toBase64 } from "./bytes.js";

/**
 * Orders accounts the way Solana expects: writable signers (payer first), read-only signers,
 * writable non-signers, read-only non-signers. Within a group, first appearance wins.
 */
export function compileKeys(instructions, payer) {
  const meta = new Map();
  const touch = (pubkey, isSigner, isWritable) => {
    const m = meta.get(pubkey) || { pubkey, isSigner: false, isWritable: false };
    m.isSigner ||= isSigner;
    m.isWritable ||= isWritable;
    meta.set(pubkey, m);
  };
  if (payer) touch(payer, true, true);
  for (const ix of instructions) {
    for (const k of ix.keys) touch(k.pubkey, !!k.isSigner, !!k.isWritable);
    touch(ix.programId, false, false);
  }
  const all = [...meta.values()];
  const groups = [
    all.filter((m) => m.isSigner && m.isWritable),
    all.filter((m) => m.isSigner && !m.isWritable),
    all.filter((m) => !m.isSigner && m.isWritable),
    all.filter((m) => !m.isSigner && !m.isWritable),
  ];
  if (payer) {
    const i = groups[0].findIndex((m) => m.pubkey === payer);
    groups[0].unshift(...groups[0].splice(i, 1));
  }
  const keys = groups.flat();
  return {
    keys: keys.map((m) => m.pubkey),
    numSigners: groups[0].length + groups[1].length,
    numWritableSigners: groups[0].length,
    numWritableNonSigners: groups[2].length,
    numReadonlySigners: groups[1].length,
    numReadonlyNonSigners: groups[3].length,
  };
}

export function compileInstructions(instructions, keys) {
  const index = new Map(keys.map((k, i) => [k, i]));
  return instructions.map((ix) => ({
    programIdIndex: index.get(ix.programId),
    accountIndexes: ix.keys.map((k) => index.get(k.pubkey)),
    data: ix.data,
  }));
}

/** Legacy message bytes. */
export function compileLegacyMessage(instructions, payer, blockhash) {
  const c = compileKeys(instructions, payer);
  const w = new Writer();
  w.u8(c.numSigners).u8(c.numReadonlySigners).u8(c.numReadonlyNonSigners);
  w.shortvec(c.keys.length);
  for (const k of c.keys) w.pubkey(k);
  w.raw(b58decode(blockhash));
  const compiled = compileInstructions(instructions, c.keys);
  w.shortvec(compiled.length);
  for (const ix of compiled) {
    w.u8(ix.programIdIndex);
    w.shortvec(ix.accountIndexes.length);
    w.raw(Uint8Array.from(ix.accountIndexes));
    w.shortvec(ix.data.length);
    w.raw(ix.data);
  }
  return { message: w.bytes(), keys: c.keys, numSigners: c.numSigners };
}

/**
 * v0 message bytes from already-compiled parts (used to replay a Squads vault message in simulation).
 * header = [numSigners, numReadonlySigners, numReadonlyNonSigners] over the static keys.
 */
export function v0MessageFromParts({ header, keys, blockhash, instructions, lookups = [] }) {
  const w = new Writer();
  w.u8(0x80);
  w.u8(header[0]).u8(header[1]).u8(header[2]);
  w.shortvec(keys.length);
  for (const k of keys) w.pubkey(k);
  w.raw(b58decode(blockhash));
  w.shortvec(instructions.length);
  for (const ix of instructions) {
    w.u8(ix.programIdIndex);
    w.shortvec(ix.accountIndexes.length);
    w.raw(Uint8Array.from(ix.accountIndexes));
    w.shortvec(ix.data.length);
    w.raw(ix.data);
  }
  w.shortvec(lookups.length);
  for (const l of lookups) {
    w.pubkey(l.accountKey);
    w.shortvec(l.writableIndexes.length);
    w.raw(Uint8Array.from(l.writableIndexes));
    w.shortvec(l.readonlyIndexes.length);
    w.raw(Uint8Array.from(l.readonlyIndexes));
  }
  return w.bytes();
}

/** Wire transaction: compact count of signatures, the signatures, then the message. */
export function wireTransaction(message, signatures) {
  const w = new Writer();
  w.shortvec(signatures.length);
  for (const s of signatures) w.raw(s || new Uint8Array(64));
  w.raw(message);
  return w.bytes();
}

// ---- keys and signing (WebCrypto Ed25519: Workers and Node 20+) ----

const PKCS8_ED25519_PREFIX = Uint8Array.from([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20]);

/** Reads a keypair secret: solana-keygen JSON (64 numbers) or base58 of the same 64 bytes. */
export async function keypairFromSecret(secret) {
  const text = String(secret || "").trim();
  if (!text) throw new Error("Empty keypair secret");
  const bytes = text.startsWith("[") ? Uint8Array.from(JSON.parse(text)) : b58decode(text);
  if (bytes.length !== 64) throw new Error("Keypair secret must be 64 bytes");
  const key = await crypto.subtle.importKey("pkcs8", concat([PKCS8_ED25519_PREFIX, bytes.slice(0, 32)]), { name: "Ed25519" }, false, ["sign"]);
  return { publicKey: b58encode(bytes.slice(32)), key };
}

export async function generateKeypair() {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const seed = pkcs8.slice(pkcs8.length - 32);
  return { secret: [...seed, ...raw], publicKey: b58encode(raw) };
}

export async function signMessage(keypair, message) {
  return new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, keypair.key, message));
}

/**
 * Builds, signs and returns a base64 legacy transaction. `signers` are keypairs from keypairFromSecret;
 * the first one pays the fee.
 */
export async function buildSigned(instructions, signers, blockhash) {
  const payer = signers[0].publicKey;
  const { message, keys, numSigners } = compileLegacyMessage(instructions, payer, blockhash);
  const sigs = [];
  for (let i = 0; i < numSigners; i++) {
    const kp = signers.find((s) => s.publicKey === keys[i]);
    if (!kp) throw new Error(`Missing signer ${keys[i]}`);
    sigs.push(await signMessage(kp, message));
  }
  const tx = wireTransaction(message, sigs);
  return { base64: toBase64(tx), signature: b58encode(sigs[0]), size: tx.length };
}
