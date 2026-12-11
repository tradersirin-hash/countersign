import { test } from "node:test";
import assert from "node:assert/strict";
import { announcedPowers, parseAmounts } from "../src/intent.js";
import { evaluate, DEFAULT_POLICY } from "../src/policy.js";

test("amounts named in a memo", () => {
  assert.deepEqual(parseAmounts("Pay design invoice #4: 2,000 USDC to Design studio").map((a) => [a.amount, a.symbol]), [[2000, "USDC"]]);
  assert.deepEqual(parseAmounts("Swap $25k of SOL").map((a) => [a.amount, a.symbol]), [[25000, "USD"]]);
  assert.deepEqual(parseAmounts("Send 1.5 SOL and 300 USDC").map((a) => [a.amount, a.symbol]), [[1.5, "SOL"], [300, "USDC"]]);
  assert.deepEqual(parseAmounts("Rotate 2 signers in 3 days"), []);
});

test("announced changes of control", () => {
  assert.deepEqual(announcedPowers("Proposal #8: add a new member as signer (Vote + Execute)"), ["member"]);
  assert.deepEqual(announcedPowers("Pay hosting bill #5: 300 USDC"), []);
  assert.ok(announcedPowers("Lower the threshold to 1").includes("threshold"));
  assert.ok(announcedPowers("Give the market maker an allowance of 10k USDC").includes("delegate"));
});

function report(over = {}) {
  return {
    kind: "VaultTransaction",
    type: "payment",
    simulation: { ok: true, unitsConsumed: 5000 },
    assets: { usdc: { asset: "usdc", symbol: "USDC", known: true, priceUsd: 1 } },
    effects: { out: [{ asset: "usdc", amount: 2000, usd: 2000 }], in: [], recipients: [{ owner: "x", paidBefore: 2 }], powers: [] },
    totals: { outUsd: 2000 },
    outUsd: 2000,
    shareOfTreasury: 0.01,
    claimResults: [{ claim: { amount: 2000, symbol: "USDC", text: "2,000 USDC" }, ratio: 1, actualAmount: 2000, genuine: true }],
    unknownPrograms: [],
    facts: [],
    ...over,
  };
}

test("policy: a clean payment is approved", () => {
  assert.equal(evaluate(report(), DEFAULT_POLICY).decision, "approve");
});

test("policy: a memo that understates the amount is rejected", () => {
  const r = report({ claimResults: [{ claim: { amount: 2000, symbol: "USDC", text: "2,000 USDC" }, ratio: 10, actualAmount: 20000, genuine: true }] });
  const { decision, checks } = evaluate(r, DEFAULT_POLICY);
  assert.equal(decision, "reject");
  assert.equal(checks.find((c) => c.status === "fail").id, "memoMatchesEffect");
});

test("policy: a hidden spending approval is rejected, an announced one goes to the humans", () => {
  const power = { type: "tokenApprove", text: "x may spend all of the vault's USDC" };
  assert.equal(evaluate(report({ effects: { ...report().effects, powers: [{ ...power, announced: false }] } }), DEFAULT_POLICY).decision, "reject");
  assert.equal(evaluate(report({ effects: { ...report().effects, powers: [{ ...power, announced: true }] } }), DEFAULT_POLICY).decision, "escalate");
});

test("policy: missing Coingecko data never turns into a no vote", () => {
  const r = report({ assets: { usdc: { asset: "usdc", symbol: "USDC", known: null, priceUsd: null } }, claimResults: [] });
  assert.equal(evaluate(r, DEFAULT_POLICY).decision, "escalate");
});

test("policy: a failed simulation is handed to the signers", () => {
  assert.equal(evaluate(report({ simulation: { ok: false, err: "InstructionError" } }), DEFAULT_POLICY).decision, "escalate");
});
