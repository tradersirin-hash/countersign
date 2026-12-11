// Demo proposals for the devnet treasury, from the command line (the web page has the same buttons).
//
//   node scripts/scenario.mjs list
//   node scripts/scenario.mjs <name>               create proposal <name> with the proposer key (it also approves)
//   node scripts/scenario.mjs execute <index>      execute an approved vault proposal with the proposer key
//
// Countersign then reviews the proposal on its next pass (Cloudflare cron, or `node scripts/agent.mjs`).

import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { devnetRpc, explorer, keypair, readJson, send } from "./lib.mjs";
import { openLocalDb } from "./local-db.mjs";
import { proposeScenario } from "../src/loop.js";
import { SCENARIOS } from "../src/scenarios.js";
import { confirm } from "../src/rpc.js";
import { decodeProposal, decodeVaultTransaction, proposalPda, transactionPda, vaultTransactionExecuteInstruction } from "../src/squads.js";
import { fromBase64 } from "../src/bytes.js";

export async function executeProposal(rpc, devnet, proposer, index) {
  const [transaction] = await transactionPda(devnet.multisig, index);
  const [proposal] = await proposalPda(devnet.multisig, index);
  const pAcc = await rpc.accountInfo(proposal);
  if (!pAcc) throw new Error(`no proposal #${index}`);
  const p = decodeProposal(fromBase64(pAcc.data[0]));
  if (p.status !== "Approved") throw new Error(`proposal #${index} is ${p.status}, not Approved`);
  const tx = decodeVaultTransaction(fromBase64((await rpc.accountInfo(transaction)).data[0]));
  if (tx.message.addressTableLookups.length) throw new Error("lookup tables are not supported by this helper");
  const ix = await vaultTransactionExecuteInstruction({ multisig: devnet.multisig, proposal, transaction, member: proposer.publicKey, message: tx.message });
  return send(rpc, [ix], [proposer], `execute #${index}`);
}

if (fileURLToPath(import.meta.url) === resolve(process.argv[1] || "")) {
  const [cmd, arg] = process.argv.slice(2);
  const devnet = readJson("devnet.json");
  const rpc = devnetRpc();
  const proposer = await keypair("proposer", { create: false });
  if (!cmd || cmd === "list") {
    for (const [k, s] of Object.entries(SCENARIOS)) console.log(`${k.padEnd(15)} expect ${s.expect.padEnd(8)} ${s.title}`);
  } else if (cmd === "execute") {
    await executeProposal(rpc, devnet, proposer, Number(arg));
  } else {
    if (!SCENARIOS[cmd]) throw new Error(`unknown scenario ${cmd}; try: ${Object.keys(SCENARIOS).join(", ")}`);
    const db = await openLocalDb();
    const r = await proposeScenario({ db, rpc, devnet, proposer, name: cmd });
    const c = await confirm(rpc, r.signature, { timeoutMs: 60000 });
    console.log(`#${r.index} ${cmd}: "${r.memo}" ${c.ok ? "confirmed" : `NOT confirmed (${JSON.stringify(c.err)})`}\n  ${explorer(r.signature)}`);
  }
}
