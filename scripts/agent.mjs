// Runs the agent loop (src/loop.js) on this machine against devnet: the same code the Cloudflare cron runs.
//
//   node scripts/agent.mjs              one pass (reviews up to 5 proposals, votes where the policy decides)
//   node scripts/agent.mjs --loop       keep running, one pass every 20 s, until Ctrl+C
//   node scripts/agent.mjs --dry        review and print, but do not vote
//   node scripts/agent.mjs --sync       after each pass, copy new rows to the deployed D1 database
//                                       (needs `wrangler login` on the Cloudflare account that hosts the Worker)
//
// State goes to cache/agent.sqlite. Countersign's devnet key is .secrets/agent.json (see setup-devnet.mjs).
// Coingecko: COINGECKO_API_KEY and COINGECKO_PLAN from .env if set, otherwise the keyless public API.

import { resolve } from "node:path";
import { ROOT, devnetRpc, keypair, readJson, sleep } from "./lib.mjs";
import { loadEnv } from "./env.mjs";
import { openLocalDb, syncToRemote } from "./local-db.mjs";
import { runAgent } from "../src/loop.js";
import { Coingecko } from "../src/coingecko.js";
import { devnetConfig } from "../src/config.js";
import { DEFAULT_POLICY } from "../src/policy.js";

loadEnv(resolve(ROOT, ".env"));
const args = process.argv.slice(2);
const devnet = readJson("devnet.json");
if (!devnet?.multisig) throw new Error("devnet.json has no multisig yet: run `npm run setup:devnet` first");
const policy = readJson("policy.json") || DEFAULT_POLICY;
const db = await openLocalDb();
const rpc = devnetRpc();
const agent = args.includes("--dry") ? null : await keypair("agent", { create: false });
const publicUrl = (process.env.PUBLIC_URL || "https://countersign.tradersirin.workers.dev").replace(/\/$/, "");

async function pass() {
  const since = Date.now() - 1;
  const r = await runAgent({
    db,
    rpc,
    makeCg: () => new Coingecko({ key: process.env.COINGECKO_API_KEY, plan: process.env.COINGECKO_PLAN || "demo" }),
    agent,
    devnet,
    config: devnetConfig(devnet),
    policy,
    link: (path) => `${publicUrl}${path}`,
    runner: "local",
    maxReviews: Number(process.env.MAX_REVIEWS || 5),
    log: (m) => console.log(`  ${m}`),
  });
  console.log(`${new Date().toISOString()} scanned ${r.scanned}, reviewed ${r.reviewed}, voted ${r.voted}${r.notes.length ? `, notes: ${r.notes.join("; ")}` : ""}`);
  if (args.includes("--sync") && (r.reviewed || r.voted)) {
    const s = await syncToRemote(db, since - 10 * 60e3);
    console.log(`  synced ${s.statements} statements to the deployed database`);
  }
  return r;
}

if (args.includes("--loop")) {
  for (;;) {
    await pass().catch((e) => console.log(`pass failed: ${e.message}`));
    await sleep(20000);
  }
} else {
  const r = await pass();
  for (const d of r.done) {
    console.log(`  #${d.index} ${d.decision}${d.vote.signature ? ` https://explorer.solana.com/tx/${d.vote.signature}?cluster=devnet` : ""}`);
  }
}
