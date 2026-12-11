// Replays real devnet proposals from recorded Solana RPC and Coingecko answers, with no network:
// decode, simulate, value, apply the policy, write the brief. The decisions must match the recording.
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadFixture, replay } from "../scripts/replay.mjs";
import { plain } from "../src/brief.js";

test("recorded devnet proposals replay offline to the same decisions and briefs", async () => {
  const fixture = loadFixture();
  const { reports, misses } = await replay(fixture);
  assert.deepEqual(misses.filter((m) => !m.startsWith("POST [")), [], "every single call was recorded");
  assert.equal(reports.length, fixture.expected.length);
  for (const [i, r] of reports.entries()) {
    const want = fixture.expected[i];
    assert.equal(r.decision, want.decision, `#${r.index}`);
    assert.equal(plain(r.headline, r.facts), want.headline, `#${r.index} headline`);
    assert.equal(r.verdict, want.verdict, `#${r.index} verdict`);
  }
  const decisions = reports.map((r) => r.decision);
  assert.ok(decisions.includes("approve") && decisions.includes("reject") && decisions.includes("escalate"));
});

test("every number in a brief points to the call that produced it", async () => {
  const { reports } = await replay();
  for (const r of reports) {
    const refs = new Set([...(r.coingeckoTrace || []).map((t) => t.ref), ...(r.solanaTrace || []).map((t) => t.ref), ...r.facts.map((f) => `fact:${f.id}`)]);
    for (const id of r.headline.match(/\{(f\d+)\}/g) || []) {
      const fact = r.facts.find((f) => `{${f.id}}` === id);
      assert.ok(fact, `#${r.index}: ${id} exists`);
      for (const s of fact.sources) assert.ok(refs.has(s), `#${r.index}: source ${s} of ${id} is in the trace`);
    }
  }
});
