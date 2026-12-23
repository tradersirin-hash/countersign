// Saves the newest finished review of each demo scenario from the live app to web/recorded.json, so the page can
// open a real review at once. Nothing is computed here: every report is stored as the agent wrote it.
//   node scripts/record-examples.mjs [base url]
import { writeFileSync } from "node:fs";
import { SCENARIOS } from "../src/scenarios.js";

const BASE = process.argv[2] || "https://countersign.tradersirin.workers.dev";
const get = async (path) => {
  const res = await fetch(`${BASE}/api/${path}`);
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return res.json();
};

const { multisig, reviews } = await get("reviews?limit=50"); // newest first
const examples = [];
for (const [scenario, { title, blurb }] of Object.entries(SCENARIOS)) {
  const row = reviews.find((r) => r.scenario === scenario && (r.vote_sig || r.decision === "escalate"));
  if (!row) throw new Error(`no finished review of "${scenario}" in the last 50 proposals`);
  examples.push({ scenario, title, blurb, report: await get(`review/devnet/${multisig}/${row.idx}`) });
  console.log(`${scenario}: #${row.idx} ${row.decision} ${row.vote_sig || "(no vote)"}`);
}
writeFileSync(new URL("../web/recorded.json", import.meta.url), `${JSON.stringify({ source: BASE, multisig, examples })}\n`);
