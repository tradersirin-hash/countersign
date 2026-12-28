// The first screen: one recorded, dangerous proposal and the question about it; and the order of the feed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { GROUPS, OPENING, answerText, feedOrder, groupOf, opening } from "../web/view.js";
import { b58decode } from "../src/b58.js";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const html = read("../web/index.html");
const { report } = JSON.parse(read("../web/recorded.json")).examples.find((e) => e.scenario === OPENING);
const section = (id) => html.slice(html.indexOf(`id="${id}"`), html.indexOf("</section>", html.indexOf(`id="${id}"`)));

test("the page opens on the question: the recorded note, Sign and Refuse, labelled as a devnet example", () => {
  const first = html.slice(html.indexOf("<main>"), html.indexOf("</section>"));
  assert.match(first, /id="decide"/);
  assert.match(first, /<h1>Would you sign this\?<\/h1>/);
  assert.match(first, /devnet example/);
  assert.match(first, /Test tokens, no real money/);
  assert.equal(first.match(/id="ask-note">([^<]*)</)[1], report.memo);
  assert.match(first, new RegExp(`Proposal #${report.index}\\.`));
  assert.deepEqual([...first.matchAll(/data-choice="(\w+)">(\w+)</g)].map((m) => m.slice(1)), [["sign", "Sign"], ["refuse", "Refuse"]]);
  // what the question says about the vault is what the review recorded
  assert.match(first, new RegExp(`${report.threshold} of its 3 members approve\\. The proposer already has`));
  assert.equal(report.approvals.length, 1);
});

test("the question does not give the answer away", () => {
  assert.doesNotMatch(section("decide"), /20,000|voted|reject/i);
});

test("the treasury table and the technical notes come after the examples, the votes and the checker", () => {
  const at = (id) => html.indexOf(`id="${id}"`);
  const order = ["decide", "agent-status", "try", "feed", "mainnet", "policy", "treasury"].map(at);
  assert.ok(order.every((x) => x > 0));
  assert.deepEqual(order, order.slice().sort((a, b) => a - b));
});

test("the answer comes from the recorded review: ten times the note, a no vote and its transaction", () => {
  const o = opening(report);
  assert.equal(report.decision, "reject");
  assert.deepEqual([o.note, o.says, o.sends, o.times, o.vote], [report.memo, "2,000 USDC", "20,000 USDC", 10, "no"]);
  assert.equal(o.usd, report.facts.find((f) => f.key === "outUsd").display);
  assert.equal(b58decode(o.signature).length, 64);
  assert.equal(o.votedAt, report.vote.at);
});

test("either choice says what the transaction does; signing would have been the last approval needed", () => {
  const o = opening(report);
  const sign = answerText(o, "sign");
  const refuse = answerText(o, "refuse");
  assert.equal(sign.title, "You signed. It sends 20,000 USDC, not 2,000 USDC.");
  assert.equal(sign.detail, "Yours was approval 2 of 2, so the payment would go through.");
  assert.equal(refuse.title, "You refused. Good call.");
  assert.match(refuse.detail, /One more approval, and it would send 20,000 USDC, not 2,000 USDC/);
  // a vault that needs more signatures: no claim that the payment goes through
  const more = opening({ ...report, threshold: 3 });
  assert.equal(answerText(more, "sign").detail, "It still needs more approvals.");
  assert.doesNotMatch(answerText(more, "refuse").detail, /One more approval/);
});

test("the feed shows rejected proposals first, then those handed to signers, then approved; newest first in each", () => {
  const rows = [
    [13, "approve"], [12, "approve"], [10, "reject"], [9, "approve"], [8, "escalate"], [7, "reject"], [4, "reject"],
  ].map(([idx, decision]) => ({ idx, decision }));
  const before = structuredClone(rows);
  assert.deepEqual(feedOrder(rows).map((r) => r.idx), [10, 7, 4, 8, 13, 12, 9]);
  assert.deepEqual(rows, before, "the answer from the API is left as it was");
  assert.deepEqual([...new Set(feedOrder(rows).map((r) => groupOf(r).title))], GROUPS.map((g) => g.title));
  assert.equal(groupOf({ decision: "something new" }).decision, "escalate");
  assert.match(section("feed"), /Sorted by vote, not by date: rejected first, then handed to signers, then approved/);
});

test("a full feed still shows the visitor's own new proposal", () => {
  const rows = Array.from({ length: 14 }, (_, i) => ({ idx: i + 1, decision: "reject" })).concat({ idx: 15, decision: "approve" });
  assert.equal(feedOrder(rows).length, 12);
  assert.ok(!feedOrder(rows).some((r) => r.idx === 15));
  const kept = feedOrder(rows, { keep: 15 }).map((r) => r.idx);
  assert.equal(kept.length, 12);
  assert.equal(kept.at(-1), 15);
  assert.equal(kept[0], 14);
});
