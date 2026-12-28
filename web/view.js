// The parts of the page that need no browser: what the opening question shows, and the order of the feed.

/** The recorded example the page opens on. Its note is written in index.html, so it is there at the first paint. */
export const OPENING = "mismatch";

/** What the opening proposal says and what it really does, read from its recorded review. */
export function opening(r) {
  const claim = r.claimResults[0];
  const fact = (id) => r.facts.find((f) => f.id === id)?.display;
  const out = r.effects.out.find((o) => o.asset === claim.asset);
  return {
    note: r.memo,
    says: claim.claim.text,
    sends: fact(out.fact),
    usd: fact(out.usdFact),
    times: claim.ratio,
    // the visitor's yes comes on top of the approvals it had when Countersign read it
    needed: r.threshold,
    passes: r.approvals.length + 1 >= r.threshold,
    vote: r.vote.vote === "approve" ? "yes" : "no",
    signature: r.vote.signature,
    votedAt: r.vote.at,
  };
}

/** The first line after the visitor's choice, and the one below it. */
export function answerText(o, choice) {
  if (choice === "sign") {
    return {
      title: `You signed. It sends ${o.sends}, not ${o.says}.`,
      detail: o.passes ? `Yours was approval ${o.needed} of ${o.needed}, so the payment would go through.` : "It still needs more approvals.",
    };
  }
  return {
    title: "You refused. Good call.",
    detail: o.passes ? `One more approval, and it would send ${o.sends}, not ${o.says}.` : `It sends ${o.sends}, not ${o.says}.`,
  };
}

/** The feed's groups, in the order they are shown. */
export const GROUPS = [
  { decision: "reject", title: "Rejected" },
  { decision: "escalate", title: "Handed to signers" },
  { decision: "approve", title: "Approved" },
];

const rank = (r) => {
  const i = GROUPS.findIndex((g) => g.decision === r.decision);
  return i < 0 ? 1 : i; // anything else is shown with the ones left to the humans
};

export const groupOf = (r) => GROUPS[rank(r)];

/** Rejected first, then handed to signers, then approved; newest first in each. `keep` (the visitor's own) is never cut. */
export function feedOrder(reviews, { max = 12, keep } = {}) {
  const sorted = reviews.slice().sort((a, b) => rank(a) - rank(b) || b.idx - a.idx);
  const shown = sorted.slice(0, max);
  const own = sorted.find((r) => r.idx === keep);
  if (own && !shown.includes(own)) shown[shown.length - 1] = own;
  return shown.sort((a, b) => rank(a) - rank(b) || b.idx - a.idx);
}
