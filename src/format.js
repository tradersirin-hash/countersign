// Number and amount formatting shared by the agent, the briefs and the web page.

export function units(raw, decimals) {
  if (raw === null || raw === undefined || decimals === null || decimals === undefined) return null;
  const big = BigInt(raw);
  const neg = big < 0n;
  const abs = neg ? -big : big;
  const base = 10n ** BigInt(decimals);
  const whole = abs / base;
  const frac = abs % base;
  const value = Number(whole) + Number(frac) / Number(base);
  return neg ? -value : value;
}

export function fmtAmount(n, { max = 4 } = {}) {
  if (n === null || n === undefined || !Number.isFinite(n)) return "?";
  const a = Math.abs(n);
  const digits = a >= 1000 ? 0 : a >= 1 ? 2 : Math.min(max, 6);
  return n.toLocaleString("en-US", { maximumFractionDigits: digits, minimumFractionDigits: 0 });
}

export function fmtUsd(n) {
  if (n === null || n === undefined || !Number.isFinite(n)) return "unpriced";
  const a = Math.abs(n);
  const digits = a >= 100 ? 0 : 2;
  return `$${n.toLocaleString("en-US", { maximumFractionDigits: digits, minimumFractionDigits: digits })}`;
}

export function fmtMoney(n, currency) {
  if (n === null || n === undefined || !Number.isFinite(n)) return "unpriced";
  const code = currency.toUpperCase();
  const symbols = { USD: "$", EUR: "€", GBP: "£", TRY: "₺", JPY: "¥" };
  const s = symbols[code];
  const body = n.toLocaleString("en-US", { maximumFractionDigits: Math.abs(n) >= 100 ? 0 : 2 });
  return s ? `${s}${body}` : `${body} ${code}`;
}

export function fmtPct(x, digits = 1) {
  if (x === null || x === undefined || !Number.isFinite(x)) return "?";
  const p = x * 100;
  if (p !== 0 && Math.abs(p) < 0.1) return `${p < 0 ? "-" : ""}<0.1%`;
  return `${p.toFixed(digits)}%`;
}

export function fmtBps(x) {
  if (!Number.isFinite(x)) return "?";
  return `${Math.round(x * 10000)} bps`;
}

export function short(address) {
  return address ? `${address.slice(0, 4)}…${address.slice(-4)}` : "";
}

/** Longer form for addresses that may imitate each other: look-alikes share their first and last 4 characters. */
export function shortLong(address) {
  return address ? `${address.slice(0, 8)}…${address.slice(-4)}` : "";
}
