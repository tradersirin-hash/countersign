// Gives the demo treasury a short, real payment history, so "has this vault paid this address before?" has
// an answer: three design invoices, each proposed and approved by the proposer, reviewed and approved on
// chain by Countersign (run locally through the same loop as the cron), then executed by the proposer.
// Safe to re-run: stops once three invoices have been executed.

import { devnetRpc, keypair, readJson, sleep } from "./lib.mjs";
import { openLocalDb } from "./local-db.mjs";
import { executeProposal } from "./scenario.mjs";
import { proposeScenario, runAgent } from "../src/loop.js";
import { confirm } from "../src/rpc.js";
import { Coingecko } from "../src/coingecko.js";
import { devnetConfig } from "../src/config.js";
import { DEFAULT_POLICY } from "../src/policy.js";

const devnet = readJson("devnet.json");
const policy = readJson("policy.json") || DEFAULT_POLICY;
const rpc = devnetRpc();
const db = await openLocalDb();
const proposer = await keypair("proposer", { create: false });
const agent = await keypair("agent", { create: false });
const WANT = Number(process.env.SEED_INVOICES || 3);

const executed = async () =>
  (await db.prepare("SELECT COUNT(*) AS n FROM reviews WHERE multisig = ? AND scenario = 'invoice' AND status = 'Executed'").bind(devnet.multisig).first()).n;

while ((await executed()) < WANT) {
  const created = await proposeScenario({ db, rpc, devnet, proposer, name: "invoice" });
  const c = await confirm(rpc, created.signature, { timeoutMs: 60000 });
  if (!c.ok) throw new Error(`invoice #${created.index} not confirmed: ${JSON.stringify(c.err)}`);
  console.log(`#${created.index} proposed: ${created.memo}`);
  await sleep(3000);
  const r = await runAgent({
    db,
    rpc,
    makeCg: () => new Coingecko({ key: "", plan: "demo" }),
    agent,
    devnet,
    config: devnetConfig(devnet),
    policy,
    link: (path) => `https://countersign.tradersirin.workers.dev${path}`,
    runner: "local",
    maxReviews: 1,
    log: (m) => console.log(`  ${m}`),
  });
  const mine = r.done.find((d) => d.index === created.index);
  if (!mine || mine.decision !== "approve" || !mine.vote.confirmed) {
    console.log(`Countersign did not approve #${created.index} (${mine?.decision || "not reviewed"}); stopping so you can look.`);
    process.exit(1);
  }
  await sleep(2000);
  await executeProposal(rpc, devnet, proposer, created.index);
  await db.prepare("UPDATE reviews SET status = 'Executed' WHERE multisig = ? AND idx = ?").bind(devnet.multisig, created.index).run();
  await sleep(2000);
}
console.log(`history ready: ${await executed()} executed invoices`);
