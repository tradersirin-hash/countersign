// The agent: review a proposal (analyse, apply the policy, write the brief) and, on devnet, cast its vote
// on chain. It holds only a Vote permission in the multisig, so it can approve or reject; it cannot
// propose, execute or move funds.

import { analyzeProposal } from "./analyze.js";
import { evaluate, DEFAULT_POLICY } from "./policy.js";
import { headline, verdict, voteMemo } from "./brief.js";
import { voteInstruction } from "./squads.js";
import { memoInstruction } from "./programs.js";
import { buildSigned } from "./tx.js";
import { confirm } from "./rpc.js";

export async function reviewProposal({ network, rpc, cg, multisig, entry, config, policy }) {
  policy ||= DEFAULT_POLICY;
  const report = await analyzeProposal({ network, rpc, cg, multisig, entry, config, policy });
  const { decision, checks } = evaluate(report, policy);
  report.decision = decision;
  report.checks = checks;
  report.headline = headline(report);
  report.verdict = verdict(decision, checks);
  report.policyName = policy.name;
  report.coingeckoTrace = cg.trace;
  report.dataSource = cg.label; // the source may have changed on the way (a refused key)
  return report;
}

/**
 * Votes approve or reject as `agent` (a keypair with Vote permission). Escalations cast no vote.
 * Idempotent: if the agent already voted this way, nothing is sent.
 * Returns { sent, signature, vote, memo, skipped }.
 */
export async function castVote({ rpc, agent, report, url }) {
  const vote = report.decision === "approve" ? "approve" : report.decision === "reject" ? "reject" : null;
  if (!vote) return { sent: false, skipped: "escalated: no vote" };
  if (report.status !== "Active") return { sent: false, skipped: `proposal is ${report.status}` };
  const already = vote === "approve" ? report.approvals : report.rejections;
  if (already.includes(agent.publicKey)) return { sent: false, skipped: `already voted ${vote}` };
  const memo = voteMemo({ decision: report.decision, report, checks: report.checks, url });
  const ixs = [
    await voteInstruction({ vote, multisig: report.multisig, member: agent.publicKey, proposal: report.proposalAddress, memo }),
    memoInstruction(memo, [agent.publicKey]),
  ];
  const { blockhash } = await rpc.latestBlockhash();
  const { base64, signature } = await buildSigned(ixs, [agent], blockhash);
  await rpc.sendBase64(base64);
  const res = await confirm(rpc, signature, { timeoutMs: 40000 });
  return { sent: true, confirmed: res.ok, error: res.ok ? null : JSON.stringify(res.err), signature, vote, memo };
}
