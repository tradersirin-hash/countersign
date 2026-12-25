// The analyst: reads one Squads proposal, simulates it, prices it with Coingecko data and builds a fact table.
// Every fact carries the trace references of the calls it came from ("cg3" = third Coingecko call,
// "sol2" = second Solana RPC read). Nothing here guesses: a value that cannot be sourced stays unknown.

import { PROGRAM_LABELS } from "./programs.js";
import { decodeVaultMessage, ephemeralSigners, proposerMemo, resolveMessageKeys } from "./reader.js";
import { simulateVaultTransaction } from "./simulate.js";
import { vaultPayments, walletHoldings } from "./history.js";
import { parseAmounts, announcedPowers, POWER_KIND } from "./intent.js";
import { looksAlike } from "./lookalike.js";
import { fmtAmount, fmtMoney, fmtPct, fmtUsd, short, shortLong, units } from "./format.js";
import { vaultPda, permissionNames } from "./squads.js";

export const WSOL = "So11111111111111111111111111111111111111112";
const SOL = "SOL";
const STABLE_IDS = new Set(["usd-coin", "tether", "paypal-usd", "usds", "first-digital-usd", "ethena-usde", "global-dollar"]);

class Facts {
  constructor() {
    this.list = [];
  }
  add(key, label, value, display, sources = [], extra = {}) {
    const id = `f${this.list.length + 1}`;
    this.list.push({ id, key, label, value, display, sources: sources.filter(Boolean), ...extra });
    return id;
  }
  get(key) {
    return this.list.find((f) => f.key === key);
  }
}

class SolTrace {
  constructor(network) {
    this.network = network;
    this.list = [];
  }
  add(method, why, extra = {}) {
    const ref = `sol${this.list.length + 1}`;
    this.list.push({ ref, method, why, network: this.network, at: new Date().toISOString(), ...extra });
    return ref;
  }
}

/**
 * @param o.network   "devnet" | "mainnet"
 * @param o.rpc       Rpc for that network
 * @param o.cg        Coingecko client (its trace is included in the report)
 * @param o.multisig  loadMultisig() result
 * @param o.entry     one loadProposals() entry
 * @param o.config    { aliases: { [mint]: { pricedMint, symbol, label } }, addressBook: { [address]: name }, baseUrl }
 * @param o.policy    policy.json
 */
export async function analyzeProposal({ network, rpc, cg, multisig, entry, config = {}, policy }) {
  const facts = new Facts();
  const sol = new SolTrace(network);
  const aliases = config.aliases || {};
  const book = config.addressBook || {};
  const report = {
    version: 1,
    network,
    multisig: multisig.address,
    index: entry.index,
    kind: entry.kind,
    status: entry.proposal?.status || "None",
    proposalAddress: entry.proposalAddress,
    transactionAddress: entry.transactionAddress,
    threshold: multisig.threshold,
    approvals: entry.proposal?.approved || [],
    rejections: entry.proposal?.rejected || [],
    generatedAt: new Date().toISOString(),
    dataSource: cg.label,
    facts: facts.list,
    solanaTrace: sol.list,
  };
  sol.add("getAccountInfo", "multisig account (members, threshold, transaction index)", { address: multisig.address });
  sol.add("getMultipleAccounts", "proposal and transaction accounts", { addresses: [entry.proposalAddress, entry.transactionAddress] });

  // ---- what the proposer said ----
  let memo = null;
  try {
    const m = await proposerMemo(rpc, entry.transactionAddress);
    memo = m.memo;
    report.createdTx = m.createdTx || null;
    report.createdAt = m.createdAt || null;
    report.memoRef = sol.add("getSignaturesForAddress + getTransaction", "the proposer's memo in the creating transaction", { signature: m.createdTx });
  } catch {
    report.memoRef = null;
  }
  report.memo = memo;
  report.claims = parseAmounts(memo);
  report.announced = announcedPowers(memo);

  if (entry.kind === "ConfigTransaction") return finishConfig({ report, facts, sol, multisig, entry });
  if (entry.kind !== "VaultTransaction" || !entry.transaction) {
    report.unsupported = entry.kind || "missing transaction account";
    return report;
  }

  // ---- decode and simulate ----
  const tx = entry.transaction;
  const [vault] = await vaultPda(multisig.address, tx.vaultIndex);
  report.vault = vault;
  report.vaultIndex = tx.vaultIndex;
  const keys = await resolveMessageKeys(rpc, tx.message);
  if (tx.message.addressTableLookups.length) sol.add("getMultipleAccounts", "address lookup tables of the vault message");
  report.actions = (await decodeVaultMessage(tx.message, keys)).map((a) => compactAction(a, book, vault));
  report.ephemeralSigners = await ephemeralSigners(entry.transactionAddress, tx.ephemeralSignerBumps.length);
  let sim = null;
  try {
    sim = await simulateVaultTransaction(rpc, { message: tx.message, keys, vault });
  } catch (e) {
    sim = { ok: false, err: e.message, logs: [] };
  }
  const simRef = sol.add("simulateTransaction", "replay of the vault transaction (signatures unchecked, nothing sent)", { ok: sim.ok, unitsConsumed: sim.unitsConsumed ?? null });
  report.simulation = { ok: sim.ok, err: sim.err ? JSON.stringify(sim.err) : null, unitsConsumed: sim.unitsConsumed ?? null, logsTail: (sim.logs || []).slice(-8), ref: simRef };

  // ---- effects on the vault ----
  const effects = sim.ok ? effectsFromSimulation(sim, vault) : effectsFromActions(report.actions, vault);
  report.effects = effects;

  // ---- assets: identity and price ----
  const assetKeys = [...new Set([...effects.out, ...effects.in, ...effects.powers.filter((p) => p.asset).map((p) => p.asset)].map((x) => x.asset || x))];
  const assets = {};
  for (const a of assetKeys) {
    const alias = aliases[a];
    assets[a] = {
      asset: a,
      pricedMint: a === SOL || a === WSOL ? WSOL : alias?.pricedMint || a,
      symbol: a === SOL ? "SOL" : alias?.symbol || null,
      label: a === SOL ? (network === "devnet" ? "devnet SOL, priced as SOL" : null) : alias?.label || null,
      aliased: !!alias,
    };
  }
  report.assets = assets;
  const priced = [...new Set(Object.values(assets).map((x) => x.pricedMint))];
  const prices = {};
  const meta = {};
  if (priced.length) {
    try {
      const p = await cg.tokenPrices(priced, "USD price of every token the proposal moves");
      for (const [m, v] of Object.entries(p.data?.data?.attributes?.token_prices || {})) if (v !== null) prices[m] = { usd: Number(v), ref: p.ref };
    } catch (e) {
      report.priceError = e.message;
    }
    try {
      const t = await cg.tokensMulti(priced, "name, symbol, Coingecko id and liquidity of each token");
      for (const d of t.data?.data || []) {
        const at = d.attributes;
        meta[at.address] = {
          name: at.name,
          symbol: at.symbol,
          coinId: at.coingecko_coin_id,
          reserveUsd: at.total_reserve_in_usd !== null ? Number(at.total_reserve_in_usd) : null,
          volume24hUsd: at.volume_usd?.h24 !== undefined ? Number(at.volume_usd.h24) : null,
          ref: t.ref,
        };
      }
    } catch (e) {
      report.metaError = e.message;
    }
  }
  for (const a of Object.values(assets)) {
    const m = meta[a.pricedMint];
    a.symbol ||= m?.symbol || null;
    a.name = m?.name || null;
    a.coinId = m?.coinId || null;
    a.priceUsd = prices[a.pricedMint]?.usd ?? null;
    a.priceRef = prices[a.pricedMint]?.ref || null;
    a.reserveUsd = m?.reserveUsd ?? null;
    a.volume24hUsd = m?.volume24hUsd ?? null;
    a.metaRef = m?.ref || null;
    // true: Coingecko has it; false: Coingecko answered that it does not; null: not checked (data unavailable)
    a.known = m || a.priceUsd !== null ? true : null;
  }
  // identity checks: Coingecko's onchain token info for every token that is not native SOL
  for (const a of Object.values(assets)) {
    if (a.pricedMint === WSOL) continue;
    try {
      const info = await cg.tokenInfo(a.pricedMint, `is ${short(a.asset)} a token Coingecko knows, and is it verified?`);
      a.infoRef = info.ref;
      if (info.data) {
        const at = info.data.data.attributes;
        Object.assign(a, {
          known: true,
          symbol: a.symbol || at.symbol,
          name: a.name || at.name,
          coinId: a.coinId || at.coingecko_coin_id,
          gtVerified: at.gt_verified ?? null,
          gtScore: at.gt_score ?? null,
          mintAuthority: at.mint_authority ?? null,
          freezeAuthority: at.freeze_authority ?? null,
          holders: at.holders?.count ?? null,
        });
      } else if (a.known !== true) {
        a.known = false;
      }
    } catch (e) {
      a.infoError = e.message;
    }
  }
  // tokens with a Coingecko coin page are valued at Coingecko's market price (all exchanges); the onchain
  // pool price stays as a second reading and is used only for tokens without a coin page
  const coinIds = [...new Set(Object.values(assets).map((a) => a.coinId).filter(Boolean))];
  if (coinIds.length) {
    try {
      const sp = await cg.simplePrice(coinIds, ["usd"], "market price (all exchanges) of each token with a Coingecko coin page");
      for (const a of Object.values(assets)) {
        const usd = a.coinId ? sp.data?.[a.coinId]?.usd : undefined;
        if (typeof usd !== "number") continue;
        a.poolPriceUsd = a.priceUsd;
        a.priceUsd = usd;
        a.priceRef = sp.ref;
        a.priceSource = "market";
      }
    } catch (e) {
      report.marketPriceError = e.message;
    }
  }
  for (const a of Object.values(assets)) if (a.priceUsd !== null && !a.priceSource) a.priceSource = "onchain";

  // ---- amounts in money ----
  const value = (asset, raw, decimals) => {
    const a = assets[asset];
    const amount = units(raw, decimals);
    return { amount, usd: a?.priceUsd !== null && a?.priceUsd !== undefined && amount !== null ? amount * a.priceUsd : null };
  };
  for (const list of [effects.out, effects.in]) for (const e of list) Object.assign(e, value(e.asset, e.raw, e.decimals));
  for (const r of effects.recipients) Object.assign(r, value(r.asset, r.raw, r.decimals));
  for (const p of effects.powers) if (p.asset && p.raw) Object.assign(p, value(p.asset, p.raw, p.decimals));

  const outUsd = sumUsd(effects.out);
  const inUsd = sumUsd(effects.in);
  report.totals = { outUsd, inUsd };

  // reporting currency
  const cur = (policy.reportCurrency || "usd").toLowerCase();
  if (cur !== "usd" && outUsd !== null) {
    try {
      const fx = await cg.simplePrice(["usd-coin"], ["usd", cur], `${cur.toUpperCase()} per USD for the team's reporting currency`);
      const c = fx.data?.["usd-coin"];
      if (c?.usd && c?.[cur]) report.fx = { currency: cur, perUsd: c[cur] / c.usd, ref: fx.ref };
    } catch {}
  }

  // ---- facts: what leaves and enters the vault ----
  for (const e of effects.out) {
    const a = assets[e.asset];
    e.fact = facts.add(`out:${e.asset}`, `Leaves the vault`, e.amount, `${fmtAmount(e.amount)} ${a.symbol || short(e.asset)}`, [simRef], { asset: e.asset });
    e.usdFact = facts.add(`outUsd:${e.asset}`, `Value of ${a.symbol || short(e.asset)} leaving`, e.usd, fmtUsd(e.usd), [simRef, a.priceRef], {
      note: a.priceUsd !== null ? `${fmtAmount(e.amount)} × ${fmtUsd(a.priceUsd)} (Coingecko ${a.priceSource === "market" ? "market" : "onchain pool"} price)` : "no Coingecko price for this token",
    });
  }
  for (const e of effects.in) {
    const a = assets[e.asset];
    e.fact = facts.add(`in:${e.asset}`, `Enters the vault`, e.amount, `${fmtAmount(e.amount)} ${a.symbol || short(e.asset)}`, [simRef], { asset: e.asset });
    e.usdFact = facts.add(`inUsd:${e.asset}`, `Value of ${a.symbol || short(e.asset)} entering`, e.usd, fmtUsd(e.usd), [simRef, a.priceRef]);
  }
  if (outUsd !== null) report.outUsdFact = facts.add("outUsd", "Total value leaving the vault", outUsd, fmtUsd(outUsd), [simRef, ...Object.values(assets).map((a) => a.priceRef)]);
  if (report.fx && outUsd !== null) {
    report.outLocalFact = facts.add("outLocal", `Value in ${cur.toUpperCase()}`, outUsd * report.fx.perUsd, fmtMoney(outUsd * report.fx.perUsd, cur), [report.outUsdFact && facts.list.find((f) => f.id === report.outUsdFact)?.sources?.[0], report.fx.ref]);
  }

  // ---- the treasury ----
  try {
    report.treasury = await treasury({ network, rpc, cg, vault, assets, aliases, sol });
  } catch (e) {
    report.treasury = { usd: null, refs: [], source: "error", note: `treasury not read: ${e.message}` };
  }
  if (report.treasury.usd !== null) {
    report.treasuryFact = facts.add("treasuryUsd", "Treasury value before this proposal", report.treasury.usd, fmtUsd(report.treasury.usd), report.treasury.refs, { note: report.treasury.note });
    if (outUsd !== null && report.treasury.usd > 0) {
      report.shareOfTreasury = outUsd / report.treasury.usd;
      report.shareFact = facts.add("treasuryShare", "Share of the treasury leaving", report.shareOfTreasury, fmtPct(report.shareOfTreasury), [report.outUsdFact, report.treasuryFact].map((id) => `fact:${id}`));
    }
  }

  // ---- recipients: history and look-alikes ----
  const type =
    effects.in.length && effects.out.length
      ? "swap"
      : effects.wraps?.length && !effects.recipients.length
        ? "wrap" // swap whose result is unknown: the simulation failed
        : effects.out.length
          ? "payment"
          : effects.powers.length
            ? "control"
            : "other";
  report.type = type;
  if (type === "payment" && effects.recipients.length) {
    let hist;
    try {
      hist = await recipientHistory({ network, rpc, cg, vault, sol });
    } catch (e) {
      hist = { source: "error", window: "unavailable", payments: [], known: [], ref: null, scanned: 0, note: `history not read: ${e.message}` };
    }
    report.history = { source: hist.source, window: hist.window, scanned: hist.scanned, ref: hist.ref, knownPayees: hist.known.length };
    // only payments made before this proposal was created count (an executed proposal is not its own history)
    const before = (p) => !report.createdAt || !p.time || p.time < report.createdAt;
    for (const r of effects.recipients) {
      const past = hist.payments.filter((p) => p.to === r.owner && before(p));
      r.label = book[r.owner] || null;
      r.paidBefore = past.length;
      r.historyFact = facts.add(`paid:${r.owner}`, `Earlier payments from this vault to ${r.label || shortLong(r.owner)}`, past.length, `${past.length} in ${hist.window}`, [hist.ref], {
        note: hist.note,
        signatures: past.slice(0, 5).map((p) => p.signature),
      });
      const twin = [...new Set([...hist.known, ...Object.keys(book)])].find((k) => looksAlike(k, r.owner));
      if (twin) {
        r.lookalikeOf = twin;
        r.lookalikeLabel = book[twin] || null;
        r.lookalikeFact = facts.add(`lookalike:${r.owner}`, "Look-alike of a known payee", twin, `${shortLong(r.owner)} looks like ${book[twin] ? `${book[twin]} (${shortLong(twin)})` : shortLong(twin)}: same first and last 4 characters, a different address`, [hist.ref]);
      }
    }
  }

  // ---- swap fairness ----
  if (type === "swap" && outUsd !== null && inUsd !== null && outUsd > 0) {
    report.swap = { outUsd, inUsd, deviation: (inUsd - outUsd) / outUsd };
    report.swapFact = facts.add("swapDeviation", "Received vs market value", report.swap.deviation, `${report.swap.deviation >= 0 ? "+" : ""}${(report.swap.deviation * 100).toFixed(2)}% vs Coingecko prices`, [simRef, ...Object.values(assets).map((a) => a.priceRef)], {
      note: `gets ${fmtUsd(inUsd)} for ${fmtUsd(outUsd)}`,
    });
  }

  // ---- liquidity of non-stable tokens leaving the vault ----
  for (const e of effects.out) {
    const a = assets[e.asset];
    if (!a || a.pricedMint === WSOL || STABLE_IDS.has(a.coinId) || !a.reserveUsd || e.usd === null) continue;
    e.liquidityShare = e.usd / a.reserveUsd;
    e.liquidityFact = facts.add(`liq:${e.asset}`, `Size vs ${a.symbol} liquidity on Solana`, e.liquidityShare, `${fmtPct(e.liquidityShare)} of ${fmtUsd(a.reserveUsd)} in pools`, [a.metaRef]);
  }

  // ---- identity facts ----
  for (const a of Object.values(assets)) {
    if (a.pricedMint === WSOL) continue;
    a.identityFact = facts.add(`id:${a.asset}`, `Token ${short(a.asset)}`, a.known, a.known ? `${a.name || a.symbol || short(a.pricedMint)} on Coingecko${a.gtVerified ? ", verified" : ""}${a.coinId ? ` (${a.coinId})` : ""}` : a.known === false ? "not a token Coingecko knows" : "could not be checked (Coingecko data unavailable)", [a.infoRef, a.metaRef], { note: a.label || null });
  }

  // ---- what the memo claims vs what happens ----
  await claimChecks({ report, facts, cg, assets, effects });

  // ---- control changes ----
  for (const p of effects.powers) {
    p.kind = POWER_KIND[p.type] || "authority";
    p.announced = report.announced.includes(p.kind);
    p.fact = facts.add(`power:${p.type}:${p.target || ""}`, "Change of control", p.type, describePower(p, assets, book), [p.fromSimulation ? simRef : null].filter(Boolean), { note: p.announced ? "announced in the memo" : "not mentioned in the memo" });
  }
  report.unknownPrograms = [...new Set(report.actions.filter((a) => a.type === "unknownProgram").map((a) => a.program))];
  return report;
}

function sumUsd(list) {
  if (!list.length) return 0;
  let total = 0;
  for (const e of list) {
    if (e.usd === null || e.usd === undefined) return null;
    total += e.usd;
  }
  return total;
}

function compactAction(a, book, vault) {
  const out = { ...a };
  delete out.accounts;
  out.programLabel = a.programLabel || PROGRAM_LABELS[a.program] || null;
  const name = (x) => (x === vault ? "vault" : book[x] || null);
  for (const k of ["to", "from", "destination", "delegate", "newAuthority", "owner"]) if (out[k]) out[`${k}Label`] = name(out[k]);
  return out;
}

/** Effects from the simulated post-state. */
function effectsFromSimulation(sim, vault) {
  const out = [];
  const inn = [];
  const recipients = [];
  const powers = [];
  const vaultSol = sim.sol.find((s) => s.address === vault);
  const rent = sim.tokens.filter((t) => t.created).reduce((n, t) => n + BigInt(t.rentLamports || 0), 0n);
  if (vaultSol) {
    const d = BigInt(vaultSol.delta);
    // SOL that only pays rent for token accounts the transaction opens (for a payee, usually) is marked so the
    // brief can say so instead of calling it a payment
    if (d < 0n) out.push({ asset: SOL, raw: (-d).toString(), decimals: 9, rentLamports: rent.toString(), rentOnly: rent > 0n && -d <= rent });
    if (d > 0n) inn.push({ asset: SOL, raw: d.toString(), decimals: 9 });
  }
  for (const t of sim.tokens) {
    if (t.owner !== vault) continue;
    const d = BigInt(t.delta);
    const asset = t.mint === WSOL ? SOL : t.mint;
    if (d < 0n) mergeInto(out, asset, -d, t.decimals);
    if (d > 0n) mergeInto(inn, asset, d, t.decimals);
  }
  // net SOL and wrapped SOL against each other (wrapping is not a payment)
  netSol(out, inn);
  if (!inn.length) {
    for (const t of sim.tokens) if (t.owner !== vault && BigInt(t.delta) > 0n) recipients.push({ owner: t.owner, account: t.account, asset: t.mint === WSOL ? SOL : t.mint, raw: t.delta, decimals: t.decimals, created: t.created });
    for (const s of sim.sol) if (s.address !== vault && BigInt(s.delta) > 0n && s.owner === "11111111111111111111111111111111") recipients.push({ owner: s.address, account: s.address, asset: SOL, raw: s.delta, decimals: 9 });
  }
  for (const d of sim.delegates) if (d.owner === vault) powers.push({ type: "delegateChange", fromSimulation: true, target: d.account, to: d.delegate, asset: d.mint === WSOL ? SOL : d.mint, raw: unlimitedCap(d.allowance, d.balance), decimals: d.decimals, unlimited: BigInt(d.allowance) >= 2n ** 63n, allowance: d.allowance });
  for (const c of sim.ownerChanges) if (c.from === vault) powers.push({ type: "ownerChange", fromSimulation: true, target: c.account, to: c.to, asset: c.mint, raw: c.balance, decimals: c.decimals });
  return { source: "simulation", out, in: inn, recipients, powers };
}

function unlimitedCap(allowance, balance) {
  return BigInt(allowance) > BigInt(balance) ? balance : allowance;
}

function mergeInto(list, asset, raw, decimals) {
  const e = list.find((x) => x.asset === asset);
  if (e) e.raw = (BigInt(e.raw) + raw).toString();
  else list.push({ asset, raw: raw.toString(), decimals });
}

function netSol(out, inn) {
  const o = out.findIndex((x) => x.asset === SOL);
  const i = inn.findIndex((x) => x.asset === SOL);
  if (o < 0 || i < 0) return;
  const d = BigInt(out[o].raw) - BigInt(inn[i].raw);
  if (d > 0n) {
    out[o].raw = d.toString();
    inn.splice(i, 1);
  } else if (d < 0n) {
    inn[i].raw = (-d).toString();
    out.splice(o, 1);
  } else {
    out.splice(o, 1);
    inn.splice(inn.findIndex((x) => x.asset === SOL), 1);
  }
}

/** Fallback when simulation fails: transfers and control changes read from the instructions themselves. */
export function effectsFromActions(actions, vault) {
  const out = [];
  const recipients = [];
  const powers = [];
  const wraps = [];
  // SOL sent to a token account that the same transaction syncs as wrapped SOL and closes back to the vault is the
  // vault's own wrapped-SOL account (the first step of a swap), not a payment to someone else
  const synced = new Set(actions.filter((a) => a.type === "syncNative").map((a) => a.account));
  const ownTemp = new Set(actions.filter((a) => a.type === "closeTokenAccount" && a.destination === vault && a.authority === vault).map((a) => a.account));
  for (const a of actions) {
    if (a.type === "solTransfer" && a.from === vault) {
      mergeInto(out, SOL, BigInt(a.lamports), 9);
      if (synced.has(a.to) && ownTemp.has(a.to)) wraps.push({ account: a.to, asset: SOL, raw: a.lamports, decimals: 9 });
      else recipients.push({ owner: a.to, account: a.to, asset: SOL, raw: a.lamports, decimals: 9 });
    }
    if (a.type === "tokenTransfer" && a.authority === vault && a.mint && a.decimals !== undefined) {
      mergeInto(out, a.mint, BigInt(a.amount), a.decimals);
      recipients.push({ owner: null, account: a.destination, asset: a.mint, raw: a.amount, decimals: a.decimals });
    }
    if (a.power) powers.push({ type: a.type, target: a.source || a.target || a.programId || a.stakeAccount || null, to: a.delegate || a.newAuthority || null, unlimited: a.unlimited || false });
  }
  return { source: "instructions", out, in: [], recipients: recipients.filter((r) => r.owner), powers, wraps };
}

async function treasury({ network, rpc, cg, vault, assets, aliases, sol }) {
  // Coingecko wallet balances: one call, whole portfolio, mainnet only, Analyst plan
  if (network === "mainnet" && cg.analyst) {
    try {
      const b = await cg.walletBalances(vault, "the vault's whole portfolio in USD (Coingecko Solana wallet data)");
      const at = b.data?.data?.attributes;
      if (at) {
        return {
          usd: Number(at.total_value_usd),
          holdings: at.total_holdings,
          refs: [b.ref],
          source: "coingecko",
          note: `Coingecko wallet balances: ${at.total_holdings} holdings`,
          top: (at.balances || []).slice(0, 5).map((x) => ({ symbol: x.symbol, usd: x.value_usd !== null ? Number(x.value_usd) : null })),
        };
      }
    } catch {}
  }
  // RPC holdings priced with Coingecko onchain prices
  const ref = sol.add("getBalance + getTokenAccountsByOwner", "the vault's holdings (Solana RPC)", { address: vault });
  const holdings = await walletHoldings(rpc, vault);
  const mapped = holdings.map((h) => ({ ...h, priced: h.asset === SOL ? WSOL : aliases[h.asset]?.pricedMint || (network === "mainnet" ? h.asset : null) }));
  const need = [...new Set(mapped.map((h) => h.priced).filter(Boolean))].filter((m) => !Object.values(assets).some((a) => a.pricedMint === m && a.priceUsd !== null)).slice(0, 25);
  const px = {};
  for (const a of Object.values(assets)) if (a.priceUsd !== null) px[a.pricedMint] = { usd: a.priceUsd, ref: a.priceRef };
  const refs = [ref];
  if (need.length) {
    try {
      const p = await cg.tokenPrices(need, "prices of the vault's other holdings");
      for (const [m, v] of Object.entries(p.data?.data?.attributes?.token_prices || {})) if (v !== null) px[m] = { usd: Number(v), ref: p.ref };
    } catch {}
  }
  let usd = 0;
  let unpriced = 0;
  for (const h of mapped) {
    const p = h.priced ? px[h.priced] : null;
    if (p) {
      usd += units(h.raw, h.decimals) * p.usd;
      refs.push(p.ref);
    } else unpriced++;
  }
  return {
    usd,
    holdings: holdings.length,
    unpriced,
    refs: [...new Set(refs)],
    source: "rpc",
    note: `${holdings.length} holdings read from Solana RPC, priced with Coingecko onchain prices${unpriced ? `; ${unpriced} unpriced holding${unpriced > 1 ? "s" : ""} not counted` : ""}`,
  };
}

async function recipientHistory({ network, rpc, cg, vault, sol }) {
  if (network === "mainnet" && cg.analyst) {
    try {
      const to = new Date();
      const from = new Date(to.getTime() - 30 * 864e5);
      const t = await cg.walletTransfers(vault, { direction: "out", from: from.toISOString().slice(0, 16), to: to.toISOString().slice(0, 16) }, "who this vault paid in the last 30 days (Coingecko Solana wallet transfers)");
      const rows = t.data?.data || [];
      // native SOL is not covered by the endpoint yet: add the RPC view of recent SOL payments
      const rpcView = await vaultPayments(rpc, vault, { limit: 20 });
      const ref2 = sol.add("getSignaturesForAddress + getTransaction (batch)", "recent native SOL payments (not covered by the Coingecko transfers endpoint)");
      const payments = [
        ...rows.map((r) => ({ to: r.attributes.to_address, asset: r.attributes.token_address, raw: r.attributes.amount_raw, decimals: r.attributes.decimals, signature: r.attributes.tx_hash, time: Date.parse(r.attributes.block_timestamp) })),
        ...rpcView.payments.filter((p) => p.asset === SOL),
      ];
      return { source: "coingecko", window: "30 days", payments, known: [...new Set(payments.map((p) => p.to))], ref: t.ref, ref2, scanned: rows.length, note: "SPL transfers from Coingecko wallet data; native SOL from Solana RPC" };
    } catch {}
  }
  const ref = sol.add("getSignaturesForAddress + getTransaction (batch)", "the vault's recent outgoing payments (Solana RPC)", { address: vault });
  const v = await vaultPayments(rpc, vault, { limit: network === "devnet" ? 40 : 20 }); // a free Worker may send 50 requests per check
  const days = v.oldest ? Math.max(1, Math.round((Date.now() - v.oldest) / 864e5)) : null;
  return {
    source: "rpc",
    window: `the vault's last ${v.scanned} transactions${days ? ` (${days} day${days > 1 ? "s" : ""})` : ""}`,
    payments: v.payments,
    known: [...new Set(v.payments.map((p) => p.to))],
    ref,
    scanned: v.scanned,
    note: network === "devnet" ? "devnet history comes from Solana RPC (Coingecko indexes mainnet)" : "Solana RPC fallback (Coingecko wallet transfers need an Analyst key)",
  };
}

/** Memo claims: the amount matches what moves, and a named token is the token Coingecko lists under that symbol. */
async function claimChecks({ report, facts, cg, assets, effects }) {
  report.claimResults = [];
  for (const c of report.claims) {
    // match the claim to an outflow: same symbol, or USD for "$" claims
    let matched = null;
    if (c.symbol === "USD") {
      const total = sumUsd(effects.out);
      matched = total !== null ? { amount: total, usd: total, symbol: "USD" } : null;
    } else {
      const candidates = effects.out.filter((e) => (assets[e.asset]?.symbol || "").toUpperCase() === c.symbol);
      const payments = effects.out.filter((e) => !e.rentOnly);
      if (candidates.length) matched = candidates[0];
      else if (payments.length === 1) matched = payments[0];
    }
    const res = { claim: c, actualAmount: matched?.amount ?? null, asset: matched?.asset || null };
    if (matched && matched.amount !== null) {
      res.ratio = c.amount > 0 ? matched.amount / c.amount : null;
      res.fact = facts.add(`claim:${c.text}`, "Memo vs simulation", res.ratio, `memo: ${c.text}; simulation: ${fmtAmount(matched.amount)} ${c.symbol === "USD" ? "USD" : assets[matched.asset]?.symbol || short(matched.asset)}`, [report.memoRef, report.simulation?.ref]);
    }
    // a named token must be the token Coingecko lists for that symbol on Solana
    if (matched?.asset && c.symbol !== "USD" && c.symbol !== "SOL") {
      const a = assets[matched.asset];
      try {
        const s = await cg.search(c.symbol, `which coin is "${c.symbol}"?`);
        const coin = (s.data?.coins || []).filter((x) => x.symbol?.toUpperCase() === c.symbol).sort((x, y) => (x.market_cap_rank || 1e9) - (y.market_cap_rank || 1e9))[0];
        if (coin) {
          const d = await cg.coin(coin.id, `where does Coingecko list ${coin.name} on Solana?`);
          const listed = d.data?.platforms?.solana || null;
          res.listedMint = listed;
          res.coinId = coin.id;
          res.genuine = listed ? listed === a.pricedMint : null;
          res.genuineFact = facts.add(`genuine:${c.symbol}`, `Is it the real ${c.symbol}?`, res.genuine, res.genuine ? `yes: Coingecko lists ${coin.name} on Solana as ${short(listed)}${a.aliased ? ` (devnet alias ${short(a.asset)})` : ""}` : listed ? `no: Coingecko lists ${coin.name} on Solana as ${short(listed)}; this token is ${short(a.asset)}` : `Coingecko lists no Solana address for ${coin.name}`, [s.ref, d.ref]);
        }
      } catch {}
    }
    report.claimResults.push(res);
  }
}

function describePower(p, assets, book) {
  const sym = p.asset ? assets[p.asset]?.symbol || short(p.asset) : "";
  const who = p.to ? book[p.to] || short(p.to) : "?";
  switch (p.type) {
    case "delegateChange":
    case "tokenApprove":
      return `${who} may spend ${p.unlimited ? `all of the vault's ${sym}` : `${fmtAmount(p.amount)} ${sym}`}${p.usd !== undefined && p.usd !== null ? ` (${fmtUsd(p.usd)})` : ""} without another vote`;
    case "ownerChange":
    case "tokenSetAuthority":
      return `ownership of the vault's ${sym || "token account"} moves to ${who}${p.usd !== undefined && p.usd !== null ? ` (${fmtUsd(p.usd)})` : ""}`;
    case "programUpgrade":
      return `replaces the code of program ${short(p.target)}`;
    case "programSetAuthority":
      return `upgrade authority of ${short(p.target)} moves to ${who}`;
    default:
      return `${p.type} on ${short(p.target)}`;
  }
}

/** Config transactions change the multisig itself: members, threshold, time lock, spending limits. */
function finishConfig({ report, facts, multisig, entry }) {
  report.type = "control";
  report.actions = entry.transaction.actions;
  const memberKeys = new Set(multisig.members.map((m) => m.key));
  const powers = entry.transaction.actions.map((a) => {
    const p = { type: a.type, kind: POWER_KIND[a.type] || "member" };
    if (a.type === "AddMember") p.text = `adds ${short(a.member.key)} as a member (${permissionNames(a.member.mask).join(", ")})`;
    else if (a.type === "RemoveMember") p.text = `removes member ${short(a.member)}${memberKeys.has(a.member) ? "" : " (not a current member)"}`;
    else if (a.type === "ChangeThreshold") p.text = `changes approvals needed from ${multisig.threshold} to ${a.threshold} of ${multisig.members.length}`;
    else if (a.type === "SetTimeLock") p.text = `sets the time lock to ${a.timeLock} s`;
    else if (a.type === "AddSpendingLimit") p.text = `adds a spending limit on ${short(a.mint)}`;
    else if (a.type === "RemoveSpendingLimit") p.text = `removes spending limit ${short(a.spendingLimit)}`;
    else p.text = a.type;
    p.announced = report.announced.includes(p.kind);
    p.fact = facts.add(`config:${a.type}`, "Change of control", a.type, p.text, ["sol2"], { note: p.announced ? "announced in the memo" : "not mentioned in the memo" });
    return p;
  });
  const lowered = entry.transaction.actions.find((a) => a.type === "ChangeThreshold" && a.threshold < multisig.threshold);
  if (lowered) report.thresholdLoweredTo = lowered.threshold;
  report.effects = { source: "config", out: [], in: [], recipients: [], powers };
  report.totals = { outUsd: 0, inUsd: 0 };
  report.unknownPrograms = [];
  report.assets = {};
  return report;
}
