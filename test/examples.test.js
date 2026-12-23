// The recorded reviews the page opens first: real ones, one for every demo scenario.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { SCENARIOS } from "../src/scenarios.js";
import { b58decode } from "../src/b58.js";

const read = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const { examples } = read("../web/recorded.json");
const { multisig } = read("../devnet.json");

test("every scenario has a recorded review with the outcome it is meant to show", () => {
  assert.deepEqual(examples.map((e) => e.scenario), Object.keys(SCENARIOS));
  for (const { scenario, title, blurb, report } of examples) {
    const s = SCENARIOS[scenario];
    assert.deepEqual([title, blurb, report.decision], [s.title, s.blurb, s.expect], scenario);
    assert.equal(report.scenario, scenario);
    assert.equal(report.multisig, multisig);
    assert.equal(report.memo, s.memo(report.index));
    assert.ok(Date.parse(report.generatedAt) > 0);
  }
});

test("recorded votes carry their transaction; a proposal handed to the signers has none", () => {
  for (const { scenario, report } of examples) {
    if (report.decision === "escalate") assert.equal(report.vote.signature, null, scenario);
    else {
      assert.equal(report.vote.vote, report.decision, scenario);
      assert.equal(b58decode(report.vote.signature).length, 64, scenario);
    }
  }
});
