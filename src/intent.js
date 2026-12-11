// What the proposer says the transaction does, read from the memo with plain rules (no model):
// amounts with a token symbol ("2,000 USDC", "1.5 SOL", "$2,000"), and whether the memo openly announces
// a change of control (an authority, a delegate, a member, the threshold, a program upgrade).

const AMOUNT = /(?:\$\s?(\d[\d,]*(?:\.\d+)?)\s*([km])?\b)|(?:\b(\d[\d,]*(?:\.\d+)?)\s*([km])?\s+(?:of\s+)?\$?([A-Za-z][A-Za-z0-9]{1,9})\b)/gi;
const STOP_WORDS = new Set(["to", "for", "of", "per", "and", "or", "the", "a", "an", "in", "on", "at", "from", "by", "with", "x", "times", "days", "day", "hours", "months", "month", "weeks", "week", "years", "year", "members", "member", "signers", "signer", "bps", "percent", "pct"]);

const POWER_WORDS = {
  delegate: /\b(delegate|delegation|allowance|approve spending|spending approval)\b/i,
  authority: /\b(authority|authorities|owner(ship)?|set ?authority|transfer control)\b/i,
  upgrade: /\b(upgrade|deploy|program update|redeploy)\b/i,
  member: /\b(add|adds|adding|remove|removes|removing|rotate|replace)\b(?:\s+[\w-]+){0,3}?\s+(member|signer|owner)s?\b/i,
  threshold: /\b(threshold|quorum)\b/i,
  timeLock: /\btime ?lock\b/i,
  close: /\bclose\b/i,
};

function scale(num, suffix) {
  const n = Number(String(num).replace(/,/g, ""));
  if (!Number.isFinite(n)) return null;
  if (!suffix) return n;
  return suffix.toLowerCase() === "k" ? n * 1e3 : n * 1e6;
}

/** Amounts named in the memo: [{ amount, symbol }] where symbol is upper-case, or "USD" for "$2,000". */
export function parseAmounts(memo) {
  if (!memo) return [];
  const out = [];
  for (const m of String(memo).matchAll(AMOUNT)) {
    if (m[1] !== undefined) {
      const amount = scale(m[1], m[2]);
      if (amount !== null) out.push({ amount, symbol: "USD", text: m[0].trim() });
    } else {
      const symbol = m[5];
      if (STOP_WORDS.has(symbol.toLowerCase())) continue;
      if (/^#?\d/.test(symbol)) continue;
      const amount = scale(m[3], m[4]);
      if (amount !== null) out.push({ amount, symbol: symbol.toUpperCase(), text: m[0].trim() });
    }
  }
  return out;
}

/** Kinds of control change the memo announces, e.g. ["delegate", "threshold"]. */
export function announcedPowers(memo) {
  if (!memo) return [];
  return Object.entries(POWER_WORDS)
    .filter(([, re]) => re.test(memo))
    .map(([k]) => k);
}

/** Which announcement word covers a power action type. */
export const POWER_KIND = {
  tokenApprove: "delegate",
  tokenSetAuthority: "authority",
  assign: "authority",
  stakeAuthorize: "authority",
  programSetAuthority: "authority",
  programUpgrade: "upgrade",
  programClose: "close",
  mintTo: "authority",
  freeze: "authority",
  thaw: "authority",
  squads: "member",
  AddMember: "member",
  RemoveMember: "member",
  ChangeThreshold: "threshold",
  SetTimeLock: "timeLock",
  AddSpendingLimit: "delegate",
  RemoveSpendingLimit: "delegate",
  SetRentCollector: "authority",
  delegateChange: "delegate",
  ownerChange: "authority",
};
