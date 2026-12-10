// Read-only review of a mainnet (or devnet) Squads multisig from the command line. Sends nothing.
//   node scripts/check.mjs <multisig> [--network mainnet|devnet] [--count 3] [--json out.json]
import { loadEnv } from "./env.mjs";
import { Rpc, RPC_DEFAULTS } from "../src/rpc.js";
import { Coingecko, MemoryCache } from "../src/coingecko.js";
import { loadMultisig, loadProposals } from "../src/reader.js";
import { reviewProposal } from "../src/agent.js";
import { plain } from "../src/brief.js";
import { readJson, writeJson } from "./lib.mjs";

loadEnv();
const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : def;
};
const address = args.find((a) => !a.startsWith("--") && !args[args.indexOf(a) - 1]?.startsWith("--"));
const network = opt("network", "mainnet");
const count = Number(opt("count", 3));
const rpc = new Rpc(process.env[`SOLANA_RPC_${network.toUpperCase()}`] || (network === "mainnet" ? RPC_DEFAULTS.mainnet : "https://api.devnet.solana.com,https://solana-devnet.api.onfinality.io/public"));
const cg = new Coingecko({ key: process.env.COINGECKO_API_KEY, plan: process.env.COINGECKO_PLAN, cache: new MemoryCache() });
const config = network === "devnet" ? (await import("../src/config.js")).devnetConfig(readJson("devnet.json", {})) : {};
const policy = readJson("policy.json", undefined);

const ms = await loadMultisig(rpc, address);
if (ms.error) throw new Error(`${address}: ${ms.error}`);
console.log(`${network} multisig ${address}: ${ms.threshold} of ${ms.members.length}, ${ms.transactionIndex} proposals so far (${cg.label})`);
const entries = (await loadProposals(rpc, ms, { count: 12 })).filter((e) => e.proposal?.status === "Active").slice(0, count);
if (!entries.length) console.log("no active proposals");
const out = [];
for (const entry of entries) {
  const r = await reviewProposal({ network, rpc, cg, multisig: ms, entry, config, policy });
  out.push(r);
  console.log(`\n#${r.index} ${r.kind} [${r.decision.toUpperCase()}]`);
  console.log(`  ${plain(r.headline, r.facts)}`);
  console.log(`  ${r.verdict}`);
  for (const c of r.checks) console.log(`   ${c.status === "pass" ? "✓" : "✗"} ${c.rule}: ${c.text} ${c.facts.length ? `[${c.facts.map((f) => r.facts.find((x) => x.id === f)?.sources.join(",")).join(" ")}]` : ""}`);
  cg.trace = [];
}
if (opt("json")) writeJson(opt("json"), out);
