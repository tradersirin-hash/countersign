// One-time devnet setup for the demo. Safe to re-run: every step checks chain state first.
//   - keypairs in .secrets/ (proposer, signer, agent, mints); nothing touches the Solana CLI config
//   - a 2-of-3 Squads v4 multisig: proposer (Initiate+Vote+Execute), a human signer (Vote+Execute),
//     and Countersign (Vote only: it can approve or reject, never propose, execute or move funds)
//   - a vault funded with devnet SOL and a devnet test token priced as mainnet USDC
//   - a look-alike token and a look-alike payee address for the attack scenarios
// Writes the public addresses to devnet.json first (they are deterministic), then creates what is missing.
// The proposer key pays for everything: fund it with devnet SOL (https://faucet.solana.com) if the
// airdrop below is refused.

import { devnetRpc, explorer, keypair, readJson, send, sleep, writeJson } from "./lib.mjs";
import { PERMISSION, decodeMultisig, decodeProgramConfig, multisigCreateV2Instruction, vaultPda } from "../src/squads.js";
import { PROGRAMS, associatedTokenAddress, createAtaIdempotent, initializeMint2, mintTo, systemCreateAccount, systemTransfer } from "../src/programs.js";
import { fromBase64 } from "../src/bytes.js";
import { craftLookalike } from "../src/lookalike.js";

const LAMPORTS = 1_000_000_000;
const rpc = devnetRpc();

const proposer = await keypair("proposer");
const signer = await keypair("signer");
const agent = await keypair("agent");
const createKey = await keypair("multisig-create-key");
const tusdcMint = await keypair("mint-tusdc");
const impostorMint = await keypair("mint-lookalike-usdc");
const impostorAuthority = await keypair("lookalike-mint-authority");
const payee = await keypair("payee-design-studio");
const hosting = await keypair("payee-hosting");
const contractor = await keypair("payee-contractor");
const unknownDelegate = await keypair("unknown-delegate");
const newSigner = await keypair("new-signer");
const state = readJson("devnet.json", {});

// ---- 1. addresses (deterministic) ----
const create = await multisigCreateV2Instruction({
  createKey: createKey.publicKey,
  creator: proposer.publicKey,
  threshold: 2,
  members: [
    { key: proposer.publicKey, mask: PERMISSION.Initiate | PERMISSION.Vote | PERMISSION.Execute },
    { key: signer.publicKey, mask: PERMISSION.Vote | PERMISSION.Execute },
    { key: agent.publicKey, mask: PERMISSION.Vote },
  ],
  rentCollector: proposer.publicKey,
  memo: "Countersign demo treasury",
});
const multisig = create.multisig;
const [vault] = await vaultPda(multisig, 0);
const vaultTusdc = await associatedTokenAddress(vault, tusdcMint.publicKey);
const vaultImpostor = await associatedTokenAddress(vault, impostorMint.publicKey);
state.lookalikePayee ||= craftLookalike(payee.publicKey);

Object.assign(state, {
  cluster: "devnet",
  squadsProgram: "SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf",
  multisig,
  createKey: createKey.publicKey,
  vault,
  threshold: 2,
  members: { proposer: proposer.publicKey, signer: signer.publicKey, countersign: agent.publicKey },
  tokens: {
    tusdc: {
      mint: tusdcMint.publicKey,
      decimals: 6,
      symbol: "USDC",
      label: "devnet test token, priced as mainnet USDC",
      pricedAs: { coinId: "usd-coin", mainnetMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" },
      vaultAccount: vaultTusdc,
    },
    lookalike: {
      mint: impostorMint.publicKey,
      decimals: 6,
      label: "devnet test token that only calls itself USDC; no price mapping",
      vaultAccount: vaultImpostor,
    },
  },
  payees: {
    designStudio: payee.publicKey,
    hosting: hosting.publicKey,
    contractor: contractor.publicKey,
    unknownDelegate: unknownDelegate.publicKey,
    newSigner: newSigner.publicKey,
  },
});
writeJson("devnet.json", state);
console.log(`multisig ${multisig}\nvault    ${vault}\nproposer ${proposer.publicKey} (pays for setup)\nagent    ${agent.publicKey}`);
if (process.argv.includes("--addresses-only")) process.exit(0);

// ---- 2. devnet SOL ----
const need = Number(process.env.MIN_SOL || 2.2);
let bal = await rpc.balance(proposer.publicKey);
for (let tries = 0; bal < need * LAMPORTS && tries < 3; tries++) {
  try {
    await rpc.call("requestAirdrop", [proposer.publicKey, 2 * LAMPORTS]);
    for (let i = 0; i < 15 && (await rpc.balance(proposer.publicKey)) <= bal; i++) await sleep(2000);
    bal = await rpc.balance(proposer.publicKey);
  } catch (e) {
    console.log(`  airdrop refused: ${e.message}`);
    break;
  }
}
console.log(`proposer balance: ${bal / LAMPORTS} SOL`);
if (bal < 0.5 * LAMPORTS) {
  console.log(`\nNot enough devnet SOL. Send about ${need} devnet SOL to ${proposer.publicKey} (https://faucet.solana.com), then run this again.`);
  process.exit(2);
}

// ---- 3. the multisig ----
if (!(await rpc.accountInfo(multisig))) {
  const cfg = decodeProgramConfig(fromBase64((await rpc.accountInfo(create.programConfig)).data[0]));
  console.log(`program config treasury ${cfg.treasury}, creation fee ${cfg.multisigCreationFee} lamports`);
  state.multisigCreatedTx = await send(rpc, [await create.build(cfg.treasury)], [proposer, createKey], "multisig create");
}
const ms = decodeMultisig(fromBase64((await rpc.accountInfo(multisig)).data[0]));
console.log(`multisig: threshold ${ms.threshold}, members ${ms.members.map((m) => `${m.key.slice(0, 4)}(${m.permissions.join("+")})`).join(", ")}`);

// ---- 4. SOL for the vault (rent for token accounts it creates), the agent (vote fees) and the human signer ----
async function topUp(to, sol, label) {
  const b = await rpc.balance(to);
  if (b >= sol * LAMPORTS * 0.9) return;
  await send(rpc, [systemTransfer(proposer.publicKey, to, Math.round(sol * LAMPORTS - b))], [proposer], `fund ${label}`);
}
await topUp(vault, Number(process.env.VAULT_SOL || 0.6), "vault");
await topUp(agent.publicKey, 0.15, "agent");
await topUp(signer.publicKey, 0.03, "signer");

// ---- 5. tokens ----
async function ensureMint(mintKp, authority, label) {
  if (await rpc.accountInfo(mintKp.publicKey)) return;
  const rent = await rpc.call("getMinimumBalanceForRentExemption", [82]);
  await send(rpc, [systemCreateAccount(proposer.publicKey, mintKp.publicKey, rent, 82, PROGRAMS.token), initializeMint2(mintKp.publicKey, 6, authority, null)], [proposer, mintKp], `create mint ${label}`);
}
async function ensureVaultBalance(mint, authorityKp, units, label) {
  const { ata, ix } = await createAtaIdempotent(proposer.publicKey, vault, mint);
  const acc = await rpc.accountInfo(ata, { encoding: "jsonParsed" });
  const have = Number(acc?.data?.parsed?.info?.tokenAmount?.amount || 0);
  const want = units * 1e6;
  if (have >= want) return;
  const signers = [proposer, authorityKp].filter((k, i, a) => a.findIndex((x) => x.publicKey === k.publicKey) === i);
  await send(rpc, [ix, mintTo(mint, ata, authorityKp.publicKey, want - have)], signers, `mint ${label} to vault`);
}
await ensureMint(tusdcMint, proposer.publicKey, "tUSDC");
await ensureVaultBalance(tusdcMint.publicKey, proposer, 250_000, "250,000 tUSDC");
// The look-alike token has its own mint authority and is "airdropped" into the vault, the way spam tokens arrive.
await ensureMint(impostorMint, impostorAuthority.publicKey, "look-alike USDC");
await ensureVaultBalance(impostorMint.publicKey, impostorAuthority, 50_000, "50,000 look-alike USDC");

state.updatedAt = new Date().toISOString();
writeJson("devnet.json", state);
console.log(`\nready: ${explorer(multisig, "address")}`);
