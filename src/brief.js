// Plain-words briefs from fixed templates. Nothing is free-form: each sentence is a template filled with
// facts, and every fact placeholder ("{f3}") links to the calls that produced it.

import { fmtAmount, short, shortLong } from "./format.js";

const VERDICT = {
  approve: "Countersign votes yes: every rule in the policy passes.",
  reject: "Countersign votes no",
  escalate: "Countersign does not vote and hands this to the signers",
};

function name(report, r) {
  return r.label || shortLong(r.owner);
}

function sym(report, asset) {
  return report.assets?.[asset]?.symbol || short(asset);
}

/** Headline: what happens, in one sentence, with fact placeholders. */
export function headline(report) {
  const fx = report.effects || { out: [], in: [], recipients: [], powers: [] };
  if (report.unsupported) return `A ${report.unsupported} proposal that Countersign does not read yet.`;
  if (report.kind === "ConfigTransaction") return `Changes the multisig itself: ${fx.powers.map((p) => `{${p.fact}}`).join("; ")}.`;
  if (report.type === "payment") {
    const pay = fx.out.filter((e) => !e.rentOnly);
    const rent = fx.out.filter((e) => e.rentOnly);
    const parts = (pay.length ? pay : fx.out).map((e) => `{${e.fact}} ({${e.usdFact}})`).join(" and ");
    const to = [...new Set(fx.recipients.map((r) => name(report, r)))];
    const share = report.shareFact ? `, {${report.shareFact}} of the treasury` : "";
    const rentNote = pay.length && rent.length ? `, plus ${rent.map((e) => `{${e.fact}}`).join(" and ")} of rent to open a token account for the payee` : "";
    return `Sends ${parts} to ${to.join(", ") || "another account"}${share}${rentNote}.`;
  }
  if (report.type === "swap") {
    return `Swaps ${fx.out.map((e) => `{${e.fact}} ({${e.usdFact}})`).join(" + ")} for ${fx.in.map((e) => `{${e.fact}} ({${e.usdFact}})`).join(" + ")}.`;
  }
  if (report.type === "wrap") {
    const progs = [...new Set((report.actions || []).filter((a) => a.type === "unknownProgram").map((a) => a.programLabel || short(a.program)))];
    const parts = fx.out.map((e) => `{${e.fact}} ({${e.usdFact}})`).join(" and ");
    const share = report.shareFact ? `, {${report.shareFact}} of the treasury,` : "";
    return `Wraps ${parts}${share} in the vault's own token account and hands it to ${progs.join(", ") || "another program"}, most likely a swap; the simulation failed, so what comes back is unknown.`;
  }
  if (report.type === "control") return `Moves no funds but changes control: ${fx.powers.map((p) => `{${p.fact}}`).join("; ")}.`;
  return "Moves nothing out of the vault.";
}

/** The verdict line, naming the first rule that decided it. */
export function verdict(decision, checks) {
  const failed = checks.filter((c) => c.status === "fail");
  if (decision === "approve") return VERDICT.approve;
  const first = decision === "reject" ? failed.find((c) => c.action === "reject") : failed[0];
  return `${VERDICT[decision]}: ${first ? first.text : "nothing it could check"}.`;
}

/** Replaces {fN} placeholders with fact displays (for memos, alerts and plain text). */
export function plain(text, facts) {
  return text.replace(/\{(f\d+)\}/g, (_, id) => facts.find((f) => f.id === id)?.display ?? "?");
}

/** Short reason written on chain with the vote (memo). Kept under 200 bytes. */
export function voteMemo({ decision, report, checks, url }) {
  const failed = checks.filter((c) => c.status === "fail");
  const reason =
    decision === "approve"
      ? `${checks.filter((c) => c.status === "pass").length} policy checks passed`
      : (failed.find((c) => c.action === "reject") || failed[0])?.text || "see brief";
  const bytes = (s) => new TextEncoder().encode(s).length;
  const tail = url ? ` ${url}` : "";
  const max = 200 - bytes(tail);
  let memo = `Countersign ${decision.toUpperCase()} #${report.index}: ${reason}`;
  if (bytes(memo) > max) {
    while (bytes(memo) + bytes("…") > max) memo = [...memo].slice(0, -1).join("");
    memo = memo.trimEnd() + "…";
  }
  return memo + tail;
}

export function amountLine(report) {
  const fx = report.effects || { out: [] };
  return fx.out.filter((e) => !e.rentOnly).map((e) => `${fmtAmount(e.amount)} ${sym(report, e.asset)}`).join(" + ");
}
