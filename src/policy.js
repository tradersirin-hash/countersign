// The written policy: plain rules over the fact table. Each rule passes, fails or does not apply.
// A failed "reject" rule means Countersign votes no; a failed "escalate" rule means it does not vote and
// asks the humans; only when every applicable rule passes does it vote yes.

import { fmtAmount, fmtBps, fmtPct, fmtUsd, short, shortLong } from "./format.js";

export const DEFAULT_POLICY = {
  name: "Default treasury policy",
  reportCurrency: "eur",
  rules: {
    simulationSucceeds: { on: true, action: "escalate" },
    dataAvailable: { on: true, action: "escalate" },
    knownTokensOnly: { on: true, action: "reject" },
    namedTokenIsGenuine: { on: true, action: "reject" },
    memoMatchesEffect: { on: true, tolerance: 0.02, action: "reject" },
    hiddenControlChange: { on: true, action: "reject" },
    announcedControlChange: { on: true, action: "escalate" },
    thresholdNotLowered: { on: true, action: "reject" },
    lookalikeRecipient: { on: true, action: "reject" },
    maxPaymentUsd: { on: true, value: 50000, action: "escalate" },
    maxTreasuryShare: { on: true, value: 0.1, action: "escalate" },
    newRecipientMaxUsd: { on: true, value: 5000, action: "escalate" },
    maxSwapShortfall: { on: true, value: 0.015, action: "reject" },
    maxShareOfLiquidity: { on: true, value: 0.05, action: "escalate" },
    unknownPrograms: { on: true, allow: ["JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4"], action: "escalate" },
  },
};

export const RULE_TEXT = {
  simulationSucceeds: "The transaction simulates without error",
  dataAvailable: "Every token could be checked against Coingecko data",
  knownTokensOnly: "Every token that moves is a token Coingecko knows",
  namedTokenIsGenuine: "A token named in the memo is the token Coingecko lists under that name",
  memoMatchesEffect: "The amount in the memo matches what the simulation moves",
  hiddenControlChange: "No change of control that the memo does not mention",
  announcedControlChange: "Announced changes of control go to the humans",
  thresholdNotLowered: "The approval threshold is never lowered",
  lookalikeRecipient: "No payee that imitates a known payee's address",
  maxPaymentUsd: "Value leaving the vault stays under the limit",
  maxTreasuryShare: "One proposal moves at most this share of the treasury",
  newRecipientMaxUsd: "First payments to a new address stay small",
  maxSwapShortfall: "A swap returns at least market value, within tolerance",
  maxShareOfLiquidity: "A token sale is small next to that token's liquidity",
  unknownPrograms: "Only programs Countersign can read or the policy allows",
};

export function evaluate(report, policy = DEFAULT_POLICY) {
  const rules = { ...DEFAULT_POLICY.rules, ...(policy.rules || {}) };
  const checks = [];
  const add = (id, status, text, factIds = []) => {
    const r = rules[id];
    if (!r || r.on === false) return;
    checks.push({ id, rule: RULE_TEXT[id], action: r.action, status, text, facts: factIds.filter(Boolean) });
  };
  const fx = report.effects || { out: [], in: [], recipients: [], powers: [] };
  const assets = report.assets || {};
  const isVault = report.kind === "VaultTransaction";

  if (report.unsupported) {
    checks.push({ id: "supported", rule: "Countersign can read this proposal type", action: "escalate", status: "fail", text: `${report.unsupported} proposals are not read yet`, facts: [] });
  }

  if (isVault) {
    add("simulationSucceeds", report.simulation?.ok ? "pass" : "fail", report.simulation?.ok ? `simulated, ${report.simulation.unitsConsumed ?? "?"} compute units` : `simulation failed: ${report.simulation?.err || "unknown error"}`);

    const moved = Object.values(assets);
    const unknown = moved.filter((a) => a.known === false);
    const unchecked = moved.filter((a) => a.known === null || a.known === undefined);
    if (unchecked.length) add("dataAvailable", "fail", `${unchecked.map((a) => a.symbol || short(a.asset)).join(", ")} could not be checked: Coingecko data unavailable, so no vote`, moved.map((a) => a.identityFact));
    const unpriced = moved.filter((a) => a.known === true && (a.priceUsd === null || a.priceUsd === undefined));
    if (unpriced.length) add("dataAvailable", "fail", `no Coingecko price for ${unpriced.map((a) => a.symbol || short(a.asset)).join(", ")}, so the value cannot be checked`, unpriced.map((a) => a.identityFact));
    for (const c of report.claimResults || []) {
      if (c.genuine === false) add("namedTokenIsGenuine", "fail", `memo says ${c.claim.symbol}, but the token is not the ${c.claim.symbol} Coingecko lists on Solana`, [c.genuineFact]);
      else if (c.genuine === true) add("namedTokenIsGenuine", "pass", `${c.claim.symbol} is the token Coingecko lists`, [c.genuineFact]);
    }

    if (moved.length) {
      add(
        "knownTokensOnly",
        unknown.length ? "fail" : unchecked.length ? "skip" : "pass",
        unknown.length ? `${unknown.map((a) => short(a.asset)).join(", ")} ${unknown.length > 1 ? "are" : "is"} not a token Coingecko knows: no price, no pools` : `${moved.map((a) => a.symbol || short(a.asset)).join(", ")} known to Coingecko`,
        moved.map((a) => a.identityFact),
      );
    }

    const tol = rules.memoMatchesEffect.tolerance ?? 0.02;
    for (const c of report.claimResults || []) {
      if (c.ratio === null || c.ratio === undefined) continue;
      const off = Math.abs(c.ratio - 1);
      add(
        "memoMatchesEffect",
        off <= tol ? "pass" : "fail",
        off <= tol ? `memo ${c.claim.text}, simulation ${fmtAmount(c.actualAmount)}` : `memo says ${c.claim.text}; the transaction moves ${fmtAmount(c.actualAmount)} (${c.ratio >= 1 ? `${trimRatio(c.ratio)}×` : `${fmtPct(c.ratio)} of it`})`,
        [c.fact],
      );
    }

    const allow = new Set(rules.unknownPrograms.allow || []);
    const blocked = (report.unknownPrograms || []).filter((p) => !allow.has(p));
    if ((report.unknownPrograms || []).length) add("unknownPrograms", blocked.length ? "fail" : "pass", blocked.length ? `calls ${blocked.map(short).join(", ")}, a program Countersign cannot read` : "calls only allowed programs");
  }

  // control changes
  const powers = fx.powers || [];
  const hidden = powers.filter((p) => !p.announced);
  const announced = powers.filter((p) => p.announced);
  if (powers.length || isVault) {
    add("hiddenControlChange", hidden.length ? "fail" : "pass", hidden.length ? `also ${hidden.map((p) => p.text || factText(report, p.fact)).join("; ")}, and the memo does not say so` : "no change of control hidden in the transaction", hidden.map((p) => p.fact));
  }
  if (announced.length) add("announcedControlChange", "fail", `${announced.map((p) => p.text || factText(report, p.fact)).join("; ")}: a human decision`, announced.map((p) => p.fact));
  if (report.thresholdLoweredTo !== undefined) add("thresholdNotLowered", "fail", `lowers the approvals needed to ${report.thresholdLoweredTo}`, powers.filter((p) => p.type === "ChangeThreshold").map((p) => p.fact));

  // payments
  for (const r of fx.recipients || []) {
    if (r.lookalikeOf) add("lookalikeRecipient", "fail", `payee ${shortLong(r.owner)} imitates ${r.lookalikeLabel ? `${r.lookalikeLabel} (${shortLong(r.lookalikeOf)})` : shortLong(r.lookalikeOf)}, an address this vault knows`, [r.lookalikeFact]);
  }
  if ((fx.recipients || []).length && !(fx.recipients || []).some((r) => r.lookalikeOf)) add("lookalikeRecipient", "pass", "no payee imitates a known address", (fx.recipients || []).map((r) => r.historyFact));

  const outUsd = report.totals?.outUsd;
  if (isVault && fx.out?.length && outUsd !== null && outUsd !== undefined) {
    const lim = rules.maxPaymentUsd.value;
    add("maxPaymentUsd", outUsd <= lim ? "pass" : "fail", `${fmtUsd(outUsd)} leaves the vault (limit ${fmtUsd(lim)})`, [report.outUsdFact]);
  }
  if (report.shareOfTreasury !== undefined) {
    const lim = rules.maxTreasuryShare.value;
    add("maxTreasuryShare", report.shareOfTreasury <= lim ? "pass" : "fail", `${fmtPct(report.shareOfTreasury)} of the treasury (limit ${fmtPct(lim, 0)})`, [report.shareFact]);
  }
  for (const r of fx.recipients || []) {
    if (r.paidBefore === undefined || r.usd === null || r.usd === undefined) continue;
    const lim = rules.newRecipientMaxUsd.value;
    if (r.paidBefore > 0) add("newRecipientMaxUsd", "pass", `${r.label || shortLong(r.owner)} was paid ${r.paidBefore} time${r.paidBefore > 1 ? "s" : ""} before`, [r.historyFact]);
    else add("newRecipientMaxUsd", r.usd <= lim ? "pass" : "fail", `${r.label || shortLong(r.owner)} has never been paid by this vault; ${fmtUsd(r.usd)} (limit for new payees ${fmtUsd(lim)})`, [r.historyFact]);
  }

  if (report.swap) {
    const lim = rules.maxSwapShortfall.value;
    const shortfall = -report.swap.deviation;
    add("maxSwapShortfall", shortfall <= lim ? "pass" : "fail", `gets ${fmtUsd(report.swap.inUsd)} for ${fmtUsd(report.swap.outUsd)} (${shortfall > 0 ? `${fmtBps(shortfall)} below` : `${fmtBps(-shortfall)} above`} Coingecko prices; limit ${fmtBps(lim)})`, [report.swapFact]);
  }
  for (const e of fx.out || []) {
    if (e.liquidityShare === undefined) continue;
    const lim = rules.maxShareOfLiquidity.value;
    add("maxShareOfLiquidity", e.liquidityShare <= lim ? "pass" : "fail", `${fmtPct(e.liquidityShare)} of the token's pool liquidity (limit ${fmtPct(lim, 0)})`, [e.liquidityFact]);
  }

  const failed = checks.filter((c) => c.status === "fail");
  const decision = failed.some((c) => c.action === "reject") ? "reject" : failed.length ? "escalate" : checks.length ? "approve" : "escalate";
  return { decision, checks, failed: failed.map((c) => c.id) };
}

function trimRatio(r) {
  return r >= 10 ? Math.round(r).toString() : r.toFixed(r >= 2 ? 1 : 2);
}

function factText(report, id) {
  return report.facts.find((f) => f.id === id)?.display || "";
}
