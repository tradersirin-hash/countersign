// Shared helpers for the Node scripts (devnet setup, scenarios, local agent runs).
// Keypairs live in .secrets/ (gitignored) as solana-keygen JSON arrays. Every write goes to devnet.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Rpc, confirm } from "../src/rpc.js";
import { buildSigned, generateKeypair, keypairFromSecret } from "../src/tx.js";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const SECRETS = resolve(ROOT, ".secrets");
export const DEVNET_URL = process.env.SOLANA_RPC_DEVNET_LOCAL || "https://api.devnet.solana.com,https://solana-devnet.api.onfinality.io/public";

export function devnetRpc() {
  return new Rpc(DEVNET_URL, { log: (m) => console.log(`  ${m}`) });
}

/** Loads .secrets/<name>.json, creating a fresh keypair file when it does not exist. */
export async function keypair(name, { create = true } = {}) {
  const file = resolve(SECRETS, `${name}.json`);
  if (!existsSync(file)) {
    if (!create) throw new Error(`Missing ${file}`);
    mkdirSync(SECRETS, { recursive: true });
    const { secret } = await generateKeypair();
    writeFileSync(file, JSON.stringify(secret));
  }
  return keypairFromSecret(readFileSync(file, "utf8"));
}

export function readJson(file, fallback = null) {
  const p = resolve(ROOT, file);
  return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : fallback;
}

export function writeJson(file, data) {
  const p = resolve(ROOT, file);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(data, null, 2) + "\n");
}

/** Signs, sends and confirms a transaction on devnet. Returns the signature. */
export async function send(rpc, instructions, signers, label = "tx") {
  const { blockhash } = await rpc.latestBlockhash();
  const { base64, signature, size } = await buildSigned(instructions, signers, blockhash);
  await rpc.sendBase64(base64);
  const res = await confirm(rpc, signature, { timeoutMs: 60000 });
  if (!res.ok) throw new Error(`${label} failed: ${JSON.stringify(res.err)} (${signature})`);
  console.log(`  ${label}: ${explorer(signature)} (${size} bytes)`);
  return signature;
}

export function explorer(sigOrAddress, kind = "tx") {
  return `https://explorer.solana.com/${kind}/${sigOrAddress}?cluster=devnet`;
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
