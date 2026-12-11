// Records the RPC and Coingecko answers behind the demo treasury's proposals into test/fixtures, so the
// whole review can be replayed offline (`npm run demo:offline`, `npm test`). Read-only: sends nothing.
//   node scripts/record-fixtures.mjs [first] [last]

import { DEVNET_URL, readJson, sleep, writeJson } from "./lib.mjs";
import { recorder } from "./fixture-fetch.mjs";
import { Rpc } from "../src/rpc.js";
import { Coingecko, MemoryCache } from "../src/coingecko.js";
import { loadMultisig, loadProposals } from "../src/reader.js";
import { reviewProposal } from "../src/agent.js";
import { devnetConfig } from "../src/config.js";
import { DEFAULT_POLICY } from "../src/policy.js";
import { plain } from "../src/brief.js";
import { replay } from "./replay.mjs";

const devnet = readJson("devnet.json");
const policy = readJson("policy.json") || DEFAULT_POLICY;
const { fetchImpl, calls } = recorder();
const rpc = new Rpc(DEVNET_URL, { fetchImpl, retries: 4 });
const ms = await loadMultisig(rpc, devnet.multisig);
const first = Number(process.argv[2] || 1);
const last = Number(process.argv[3] || ms.transactionIndex);
const cache = new MemoryCache();
const expected = [];
const indexes = [];
for (let index = first; index <= last; index++) {
  const [entry] = await loadProposals(rpc, ms, { count: 1, fromIndex: index });
  if (!entry || entry.index !== index) continue;
  if (indexes.length) await sleep(Number(process.env.RECORD_GAP_MS || 20000)); // the keyless Coingecko API allows a few calls a minute
  const cg = new Coingecko({ key: "", fetchImpl, cache });
  const r = await reviewProposal({ network: "devnet", rpc, cg, multisig: ms, entry, config: devnetConfig(devnet), policy });
  if (r.checks.some((c) => c.id === "dataAvailable" && c.status === "fail")) throw new Error(`#${index}: Coingecko data was unavailable while recording; run again`);
  indexes.push(index);
  expected.push({ index, decision: r.decision, headline: plain(r.headline, r.facts), verdict: r.verdict });
  console.log(`#${index} ${r.decision}: ${plain(r.headline, r.facts)}`);
}
const devnetSnapshot = { ...devnet };
delete devnetSnapshot.updatedAt;
const fixture = { recordedAt: new Date().toISOString(), note: "Real devnet answers (Solana RPC) and real Coingecko public API answers, recorded for offline replay.", devnet: devnetSnapshot, policy, indexes, expected, calls };
// what the tests expect is what an offline replay of these exact answers gives
const { reports, misses } = await replay(fixture);
const singleMisses = misses.filter((m) => !m.startsWith("POST ["));
if (singleMisses.length) throw new Error(`replay needs calls that were not recorded: ${singleMisses.slice(0, 3).join(" | ")}`);
fixture.expected = reports.map((r) => ({ index: r.index, decision: r.decision, headline: plain(r.headline, r.facts), verdict: r.verdict }));
writeJson("test/fixtures/devnet-replay.json", fixture);
console.log(`recorded ${Object.keys(calls).length} calls for ${indexes.length} proposals`);
