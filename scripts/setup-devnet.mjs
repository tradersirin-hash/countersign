// One-time devnet setup for the demo. Safe to re-run: every step checks chain state first.
//   - keypairs in .secrets/ (proposer, signer, agent, mints); nothing touches the Solana CLI config
//   - a 2-of-3 Squads v4 multisig: proposer (Initiate+Vote+Execute), a human signer (Vote+Execute),
//     and Countersign (Vote only: it can approve or reject, never propose, execute or move funds)
//   - a vault funded with devnet SOL and a devnet test token priced as mainnet USDC
//   - a look-alike token and a look-alike payee address for the attack scenarios
// Writes the public addresses to devnet.json.

import { devnetRpc, explorer, keypair, readJson, send, sleep, writeJson } from "./lib.mjs";
import { PERMISSION, decodeMultisig, decodeProgramConfig, multisigCreateV2Instruction, vaultPda } from "../src/squads.js";
import { PROGRAMS, createAtaIdempotent, initializeMint2, mintTo, systemCreateAccount, systemTransfer } from "../src/programs.js";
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
const payee = await keypair("payee-design-studio");
const state = readJson("devnet.json", {});

console.log("proposer", proposer.publicKey);
console.log("signer  ", signer.publicKey);
console.log("agent   ", agent.publicKey);

// 1. devnet SOL for the proposer, who pays for setup and scenario proposals
async function ensureSol(target, min) {
  let bal = await rpc.balance(target);
  console.log(`balance ${target}: ${bal / LAMPORTS} SOL`);
  for (let tries = 0; bal < min * LAMPORTS && tries < 6; tries++) {
    try {
      const sig = await rpc.call("requestAirdrop", [target, 2 * LAMPORTS]);
      console.log(`  airdrop requested: ${sig}`);
      for (let i = 0; i < 20; i++) {
        await sleep(2000);
        const now = await rpc.balance(target);
        if (now > bal) {
          bal = now;
          break;
        }
      }
    } catch (e) {
      console.log(`  airdrop refused: ${e.message}`);
      await sleep(5000);
    }
  }
  console.log(`balance now ${bal / LAMPORTS} SOL`);
  return bal;
}
await ensureSol(proposer.publicKey, Number(process.env.MIN_SOL || 3));

// 2. the multisig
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
if (!(await rpc.accountInfo(multisig))) {
  const cfg = decodeProgramConfig(fromBase64((await rpc.accountInfo(create.programConfig)).data[0]));
  console.log(`program config treasury ${cfg.treasury}, creation fee ${cfg.multisigCreationFee} lamports`);
  state.multisigCreatedTx = await send(rpc, [await create.build(cfg.treasury)], [proposer, createKey], "multisig create");
}
const ms = decodeMultisig(fromBase64((await rpc.accountInfo(multisig)).data[0]));
console.log(`multisig ${multisig}: threshold ${ms.threshold}, members ${ms.members.map((m) => `${m.key.slice(0, 4)}(${m.permissions.join("+")})`).join(", ")}`);
console.log(`vault ${vault}`);

// 3. SOL for the vault (fees, rent for token accounts it creates), the agent (vote fees) and the human signer
async function topUp(to, sol, label) {
  const bal = await rpc.balance(to);
  if (bal >= sol * LAMPORTS * 0.9) return;
  await send(rpc, [systemTransfer(proposer.publicKey, to, Math.round(sol * LAMPORTS - bal))], [proposer], `fund ${label}`);
}
await topUp(vault, Number(process.env.VAULT_SOL || 1.5), "vault");
await topUp(agent.publicKey, 0.1, "agent");
await topUp(signer.publicKey, 0.05, "signer");

// 4. tokens
async function ensureMint(mintKp, authority, label) {
  if (await rpc.accountInfo(mintKp.publicKey)) return;
  const rent = await rpc.call("getMinimumBalanceForRentExemption", [82]);
  await send(
    rpc,
    [systemCreateAccount(proposer.publicKey, mintKp.publicKey, rent, 82, PROGRAMS.token), initializeMint2(mintKp.publicKey, 6, authority, null)],
    [proposer, mintKp],
    `create mint ${label}`,
  );
}
async function ensureVaultBalance(mint, authorityKp, units, label) {
  const { ata, ix } = await createAtaIdempotent(proposer.publicKey, vault, mint);
  const acc = await rpc.accountInfo(ata, { encoding: "jsonParsed" });
  const have = Number(acc?.data?.parsed?.info?.tokenAmount?.amount || 0);
  const want = units * 1e6;
  if (have >= want) return ata;
  await send(rpc, [ix, mintTo(mint, ata, authorityKp.publicKey, want - have)], [proposer, authorityKp].filter((k, i, a) => a.findIndex((x) => x.publicKey === k.publicKey) === i), `mint ${label} to vault`);
  return ata;
}

await ensureMint(tusdcMint, proposer.publicKey, "tUSDC");
const vaultTusdc = await ensureVaultBalance(tusdcMint.publicKey, proposer, 250_000, "250,000 tUSDC");

// The look-alike token: its own mint authority, "airdropped" into the vault the way spam tokens arrive.
const impostorAuthority = await keypair("lookalike-mint-authority");
await ensureMint(impostorMint, impostorAuthority.publicKey, "look-alike USDC");
const vaultImpostor = await ensureVaultBalance(impostorMint.publicKey, impostorAuthority, 50_000, "50,000 look-alike USDC");

// 5. a look-alike of the design studio's address (same first and last 4 characters); nobody holds its key
state.lookalikePayee ||= craftLookalike(payee.publicKey);

Object.assign(state, {
  cluster: "devnet",
  squadsProgram: "SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf",
  multisig,
  createKey: createKey.publicKey,
  vault,
  threshold: ms.threshold,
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
      label: "devnet test token that claims to be USDC; no price mapping",
      vaultAccount: vaultImpostor,
    },
  },
  payees: { designStudio: payee.publicKey },
  lookalikePayee: state.lookalikePayee,
  updatedAt: new Date().toISOString(),
});
writeJson("devnet.json", state);
console.log(`\nwrote devnet.json\nmultisig: ${explorer(multisig, "address")}`);
