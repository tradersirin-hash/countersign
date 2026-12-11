// No keys, no wallet, no network: replays the demo treasury's real devnet proposals from recorded Solana RPC
// and Coingecko answers (test/fixtures/devnet-replay.json) through the full review, and prints what
// Countersign tells the signers and how it votes.
//   npm run demo:offline              the recorded policy
//   npm run demo:offline -- --strict  the same proposals under a stricter policy (new payees above $1,000)

import { loadFixture, replay } from "./replay.mjs";
import { plain } from "../src/brief.js";

const fixture = loadFixture();
let policy = fixture.policy;
if (process.argv.includes("--strict")) {
  policy = structuredClone(policy);
  policy.name = "Strict treasury policy";
  policy.rules.newRecipientMaxUsd = { ...policy.rules.newRecipientMaxUsd, value: 1000 };
  policy.rules.maxPaymentUsd = { ...policy.rules.maxPaymentUsd, value: 1500 };
}
const { reports } = await replay(fixture, { policy });
const mark = { pass: "✓", fail: "✗", skip: "·" };
console.log(`Countersign offline replay: ${reports.length} real devnet proposals, recorded ${fixture.recordedAt.slice(0, 10)}`);
console.log(`multisig ${fixture.devnet.multisig} · policy "${policy.name}" · Data by Coingecko API (recorded answers)\n`);
for (const r of reports) {
  console.log(`#${r.index} ${r.kind} → ${r.decision.toUpperCase()}`);
  if (r.memo) console.log(`  proposer wrote: "${r.memo}"`);
  console.log(`  ${plain(r.headline, r.facts)}`);
  console.log(`  ${r.verdict}`);
  for (const c of r.checks) {
    const src = c.facts.flatMap((f) => r.facts.find((x) => x.id === f)?.sources || []);
    console.log(`    ${mark[c.status] || "?"} ${c.rule}: ${c.text}${src.length ? `  [${[...new Set(src)].join(" ")}]` : ""}`);
  }
  console.log(`  calls: ${r.coingeckoTrace.length} Coingecko (${[...new Set(r.coingeckoTrace.map((t) => t.endpoint || t.tpl))].join(", ")}), ${r.solanaTrace.length} Solana\n`);
}
const count = (d) => reports.filter((r) => r.decision === d).length;
console.log(`${count("approve")} yes · ${count("reject")} no · ${count("escalate")} handed to the signers`);
