// Countersign on Cloudflare Workers: the web page (static assets), a small JSON API, and the agent loop,
// which a cron trigger runs every 10 minutes. The loop watches the devnet treasury, reviews every new proposal,
// and votes on chain with its own Vote-only key. Mainnet multisigs can be checked read-only from the page.
//
// The configured RPC endpoints (secrets) share one provider allowance with other apps, so every request to them
// is counted in D1 (rpc_daily) against RPC_DAILY_CREDITS; the read-only mainnet checker may use at most part of
// it, so the agent can always read. Their URLs never reach a response or a log (redact() in src/rpc.js).

import devnet from "../devnet.json";
import policyFile from "../policy.json";
import { Rpc, RPC_DEFAULTS, redact } from "./rpc.js";
import { spender, creditsToday, dailyLimit } from "./budget.js";
import { demoSpender, demoCreditsToday, demoLimit, readSource, saveSource, checkSource } from "./cg-state.js";
import { Coingecko } from "./coingecko.js";
import { loadMultisig, loadProposals } from "./reader.js";
import { reviewProposal } from "./agent.js";
import { runAgent, proposeScenario } from "./loop.js";
import { devnetConfig } from "./config.js";
import { SCENARIOS } from "./scenarios.js";
import { keypairFromSecret } from "./tx.js";
import { parseAddress } from "./b58.js";
import { PERMISSION, SQUADS_PROGRAM } from "./squads.js";

const policy = policyFile;
const CONFIG = devnetConfig(devnet);
const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };

const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
const fail = (message, status = 400, extra = {}) => json({ error: message, ...extra }, status);
const today = () => new Date().toISOString().slice(0, 10);

const SCAN_EVERY_MINUTES = 10; // keep in step with the cron in wrangler.toml

const secretUrls = (env) => [env.SOLANA_RPC_DEVNET, env.SOLANA_RPC_MAINNET].filter(Boolean);
const clean = (env, text) => redact(text, secretUrls(env));

function rpcFor(env, network) {
  // a configured endpoint (secret) goes first; the keyless defaults stay behind it as fallbacks
  const own = network === "mainnet" ? env.SOLANA_RPC_MAINNET : env.SOLANA_RPC_DEVNET;
  return new Rpc([own, RPC_DEFAULTS[network]].filter(Boolean).join(","), {
    retries: 1,
    keyed: own ? [own] : [],
    spend: own ? spender(env.DB, { limit: dailyLimit(env), network }) : null,
    publicBatch: network !== "mainnet", // a visitor waits for mainnet checks
  });
}

/** The Coingecko client: the main key, then the Demo key, then keyless. `from` skips sources known to refuse. */
function coingecko(env, from = null) {
  return new Coingecko({
    key: env.COINGECKO_API_KEY,
    plan: env.COINGECKO_PLAN || "pro",
    demoKey: env.COINGECKO_DEMO_KEY,
    from,
    spend: demoSpender(env.DB, { limit: demoLimit(env) }),
    onRefused: (mode) => saveSource(env.DB, mode),
  });
}

const currentCoingecko = async (env) => coingecko(env, (await readSource(env.DB))?.mode);

function publicUrl(env, path = "") {
  return `${(env.PUBLIC_URL || "https://countersign.tradersirin.workers.dev").replace(/\/$/, "")}${path}`;
}

// ---- rate limits ----

async function take(env, key, { perDay, minGapMs = 0 }) {
  const now = Date.now();
  const day = today();
  const row = await env.DB.prepare("SELECT day, count, last_at FROM quota WHERE key = ?").bind(key).first();
  const count = row && row.day === day ? row.count : 0;
  if (count >= perDay) return { ok: false, reason: "daily limit reached", retryAfter: null };
  if (row && minGapMs && now - row.last_at < minGapMs) return { ok: false, reason: "too soon", retryAfter: Math.ceil((minGapMs - (now - row.last_at)) / 1000) };
  await env.DB.prepare("INSERT INTO quota (key, day, count, last_at) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET day = excluded.day, count = excluded.count, last_at = excluded.last_at")
    .bind(key, day, count + 1, now)
    .run();
  return { ok: true };
}

async function ipKey(request) {
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`countersign:${ip}`)));
  return [...digest.slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---- the agent loop (src/loop.js) ----

async function runCron(env, log) {
  await checkSource(env.DB, () => coingecko(env)).catch((e) => log(`coingecko source check failed: ${e.message}`));
  return runAgent({
    db: env.DB,
    rpc: rpcFor(env, "devnet"),
    makeCg: () => currentCoingecko(env),
    agent: env.AGENT_DEVNET_SECRET ? await keypairFromSecret(env.AGENT_DEVNET_SECRET) : null,
    devnet,
    config: CONFIG,
    policy,
    link: (path) => publicUrl(env, path),
    runner: "cloudflare-cron",
    log,
    clean: (t) => clean(env, t),
  });
}

// ---- API ----

/** Which RPC endpoints answer from this Worker (diagnostics). Counted like any read; a few per day. */
async function rpcHealth(env) {
  const q = await take(env, "rpc-health", { perDay: 24 });
  if (!q.ok) return { error: "daily limit reached" };
  const out = {};
  for (const network of ["devnet", "mainnet"]) {
    const rpc = rpcFor(env, network);
    out[network] = [];
    for (const u of rpc.urls) {
      const row = { endpoint: rpc.label(u) };
      for (const [method, params] of [["getSlot", []], ["getSignaturesForAddress", [SQUADS_PROGRAM, { limit: 1 }]]]) {
        const t = Date.now();
        try {
          await rpc.once(u, method, params);
          row[method] = { ok: true, ms: Date.now() - t };
        } catch (e) {
          row[method] = { ok: false, error: rpc.clean(e.message).slice(0, 120), ms: Date.now() - t };
        }
      }
      out[network].push(row);
    }
  }
  return out;
}

async function status(env) {
  const last = await env.DB.prepare("SELECT started_at, ms, scanned, reviewed, voted, note, runner FROM runs ORDER BY started_at DESC LIMIT 1").first();
  const day = await env.DB.prepare("SELECT COUNT(*) AS runs, SUM(reviewed) AS reviewed, SUM(voted) AS voted FROM runs WHERE started_at > ?").bind(Date.now() - 864e5).first();
  const totals = await env.DB.prepare(
    "SELECT COUNT(*) AS reviews, SUM(vote = 'approve') AS approvals, SUM(vote = 'reject') AS rejections, SUM(decision = 'escalate') AS escalations FROM reviews WHERE network = 'devnet'",
  ).first();
  const lastVote = await env.DB.prepare("SELECT runner FROM runs WHERE voted > 0 ORDER BY started_at DESC LIMIT 1").first();
  let cg = await currentCoingecko(env);
  const demo = cg.mode === "demo" ? { today: await demoCreditsToday(env.DB), limit: demoLimit(env) } : null;
  if (demo && demo.today >= demo.limit) cg = coingecko(env, "public");
  return {
    agent: devnet.members?.countersign || null,
    lastVoteRunner: lastVote?.runner || null,
    agentKeyConfigured: !!env.AGENT_DEVNET_SECRET,
    scenariosEnabled: !!env.PROPOSER_DEVNET_SECRET,
    network: "devnet",
    multisig: devnet.multisig,
    vault: devnet.vault,
    threshold: devnet.threshold,
    members: devnet.members,
    tokens: devnet.tokens,
    dataSource: cg.label,
    walletEndpoints: cg.analyst,
    demoCredits: demo,
    policy: policy.name,
    scanEveryMinutes: SCAN_EVERY_MINUTES,
    rpcCredits: { today: await creditsToday(env.DB), limit: dailyLimit(env), configured: secretUrls(env).length > 0 },
    lastRun: last || null,
    last24h: day || null,
    totals: totals || null,
    now: Date.now(),
  };
}

async function listReviews(env, url) {
  const multisig = url.searchParams.get("multisig") || devnet.multisig;
  const limit = Math.min(50, Number(url.searchParams.get("limit")) || 20);
  const { results } = await env.DB.prepare(
    "SELECT idx, status, decision, headline, verdict, memo, reviewed_at, vote, vote_sig, vote_at, vote_error, scenario, created_sig FROM reviews WHERE network = 'devnet' AND multisig = ? ORDER BY idx DESC LIMIT ?",
  )
    .bind(multisig, limit)
    .all();
  const { results: pending } = await env.DB.prepare(
    "SELECT s.idx, s.scenario, s.signature, s.created_at FROM scenarios s LEFT JOIN reviews r ON r.network = 'devnet' AND r.multisig = s.multisig AND r.idx = s.idx WHERE s.multisig = ? AND r.idx IS NULL ORDER BY s.idx DESC LIMIT 10",
  )
    .bind(multisig)
    .all();
  return { multisig, reviews: results, pending };
}

async function getReview(env, multisig, idx) {
  const row = await env.DB.prepare("SELECT * FROM reviews WHERE network = 'devnet' AND multisig = ? AND idx = ?").bind(multisig, idx).first();
  if (!row) {
    const s = await env.DB.prepare("SELECT * FROM scenarios WHERE multisig = ? AND idx = ?").bind(multisig, idx).first();
    return s ? { pending: true, scenario: s.scenario, createdSig: s.signature, createdAt: s.created_at } : null;
  }
  const report = JSON.parse(row.report);
  return { ...report, vote: { vote: row.vote, signature: row.vote_sig, at: row.vote_at, error: row.vote_error }, scenario: row.scenario, createdSig: row.created_sig, status: row.status };
}

async function createScenario(env, request, name) {
  if (!SCENARIOS[name]) return fail("unknown scenario", 404);
  if (!env.PROPOSER_DEVNET_SECRET) return fail("scenario proposals are not enabled on this deployment", 503);
  const ip = await ipKey(request);
  const perIp = await take(env, `scenario-ip:${ip}`, { perDay: 6 });
  if (!perIp.ok) return fail("You have used today's scenario proposals. Every earlier one is still listed below.", 429);
  const global = await take(env, "scenario-global", { perDay: 40, minGapMs: 20000 });
  if (!global.ok) return fail(global.reason === "too soon" ? `Another proposal was just created. Try again in ${global.retryAfter} s.` : "Today's demo budget is used up.", 429, { retryAfter: global.retryAfter });
  const proposer = await keypairFromSecret(env.PROPOSER_DEVNET_SECRET);
  let created;
  try {
    created = await proposeScenario({ db: env.DB, rpc: rpcFor(env, "devnet"), devnet, proposer, name });
  } catch (e) {
    return fail(clean(env, `devnet rejected the proposal: ${e.message}`).slice(0, 300), 502);
  }
  const { index, signature, memo } = created;
  return json({ index, signature, memo, scenario: name, expect: SCENARIOS[name].expect });
}

const LIST_TTL = 10 * 60e3;
const REVIEW_TTL = 60 * 60e3;

async function mainnetList(env, request, address) {
  if (!parseAddress(address)) return fail("not a Solana address");
  // index 0 is never a Squads proposal: the cached list lives there
  const cached = await env.DB.prepare("SELECT report, at FROM checks WHERE multisig = ? AND idx = 0").bind(address).first();
  if (cached && Date.now() - cached.at < LIST_TTL) return json({ ...JSON.parse(cached.report), cachedAt: cached.at });
  const q = await take(env, `mainnet-list:${await ipKey(request)}`, { perDay: 30 });
  if (!q.ok) return fail("daily limit reached", 429);
  const rpc = rpcFor(env, "mainnet");
  const ms = await loadMultisig(rpc, address);
  if (ms.error) return fail(ms.error === "not-found" ? "No account at this address on mainnet." : ms.error === "not-squads" ? "This account is not owned by the Squads v4 program." : "This Squads account is not a multisig.", 404, { code: ms.error });
  const entries = await loadProposals(rpc, ms, { count: 10 });
  const out = {
    multisig: address,
    vault: ms.vault,
    threshold: ms.threshold,
    members: ms.members.map((m) => ({ key: m.key, permissions: m.permissions })),
    transactionIndex: ms.transactionIndex,
    staleTransactionIndex: ms.staleTransactionIndex,
    proposals: entries.map((e) => ({
      index: e.index,
      kind: e.kind,
      status: e.proposal?.status || (e.index <= ms.staleTransactionIndex ? "Stale" : "None"),
      approvals: e.proposal?.approved.length ?? 0,
      rejections: e.proposal?.rejected.length ?? 0,
      stale: e.index <= ms.staleTransactionIndex,
    })),
  };
  await env.DB.prepare("INSERT OR REPLACE INTO checks (multisig, idx, report, at) VALUES (?, 0, ?, ?)").bind(address, JSON.stringify(out), Date.now()).run();
  return json(out);
}

async function mainnetReview(env, request, address, idx) {
  if (!parseAddress(address)) return fail("not a Solana address");
  const cached = await env.DB.prepare("SELECT report, at FROM checks WHERE multisig = ? AND idx = ?").bind(address, idx).first();
  if (cached && Date.now() - cached.at < REVIEW_TTL) return json({ ...JSON.parse(cached.report), cachedAt: cached.at });
  const q = await take(env, `mainnet-review:${await ipKey(request)}`, { perDay: 10 });
  const g = await take(env, "mainnet-review-global", { perDay: 100 });
  if (!q.ok || !g.ok) return fail("daily limit for live checks reached; cached checks still load", 429);
  const rpc = rpcFor(env, "mainnet");
  const ms = await loadMultisig(rpc, address);
  if (ms.error) return fail(ms.error, 404);
  const [entry] = await loadProposals(rpc, ms, { count: 1, fromIndex: idx });
  if (!entry || entry.index !== idx) return fail("no such proposal", 404);
  const cg = await currentCoingecko(env);
  const report = await reviewProposal({ network: "mainnet", rpc, cg, multisig: ms, entry, config: {}, policy });
  report.readOnly = true;
  await env.DB.prepare("INSERT OR REPLACE INTO checks (multisig, idx, report, at) VALUES (?, ?, ?, ?)").bind(address, idx, JSON.stringify(report), Date.now()).run();
  await env.DB.prepare("DELETE FROM checks WHERE at < ?").bind(Date.now() - 864e5).run();
  return json(report);
}

async function registerMultisig(env, request) {
  const body = await request.json().catch(() => ({}));
  const address = String(body.multisig || "").trim();
  if (!parseAddress(address)) return fail("not a Solana address");
  const q = await take(env, `register:${await ipKey(request)}`, { perDay: 5 });
  if (!q.ok) return fail("daily limit reached", 429);
  const rpc = rpcFor(env, "devnet");
  const ms = await loadMultisig(rpc, address);
  if (ms.error) return fail(`not a Squads v4 multisig on devnet (${ms.error})`, 404);
  const agent = devnet.members.countersign;
  const me = ms.members.find((m) => m.key === agent);
  if (!me || !(me.mask & PERMISSION.Vote)) return fail(`Add Countersign (${agent}) to this multisig with the Vote permission first.`, 409);
  const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM multisigs WHERE source = 'registered'").first();
  if ((count?.n || 0) >= 50) return fail("registration is full for this demo", 503);
  await env.DB.prepare("INSERT OR IGNORE INTO multisigs (address, network, label, source, added_at) VALUES (?, 'devnet', NULL, 'registered', ?)").bind(address, Date.now()).run();
  return json({ ok: true, multisig: address, permissions: me.permissions, note: `Countersign will review new proposals in this multisig within ${SCAN_EVERY_MINUTES} minutes.` });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean);
    try {
      if (parts[0] !== "api") return env.ASSETS.fetch(request);
      if (request.method === "GET" && parts[1] === "status") return json(await status(env));
      if (request.method === "GET" && parts[1] === "policy") return json(policy);
      if (request.method === "GET" && parts[1] === "health" && parts[2] === "rpc") return json(await rpcHealth(env));
      if (request.method === "GET" && parts[1] === "scenarios") return json(Object.fromEntries(Object.entries(SCENARIOS).map(([k, s]) => [k, { title: s.title, blurb: s.blurb, expect: s.expect }])));
      if (request.method === "GET" && parts[1] === "reviews") return json(await listReviews(env, url));
      if (request.method === "GET" && parts[1] === "review" && parts[2] === "devnet" && parts.length === 5) {
        const r = await getReview(env, parts[3], Number(parts[4]));
        return r ? json(r) : fail("not reviewed yet", 404);
      }
      if (request.method === "GET" && parts[1] === "mainnet" && parts.length === 3) return await mainnetList(env, request, parts[2]);
      if (request.method === "GET" && parts[1] === "mainnet" && parts.length === 4) return await mainnetReview(env, request, parts[2], Number(parts[3]));
      if (request.method === "POST" && parts[1] === "scenario" && parts[2]) return await createScenario(env, request, parts[2]);
      if (request.method === "POST" && parts[1] === "watch") return await registerMultisig(env, request);
      return fail("not found", 404);
    } catch (e) {
      const msg = clean(env, e?.message || e);
      console.error(clean(env, e?.stack || e));
      if (/share of Solana reads is used up/.test(msg)) {
        return fail("Countersign has used today's share of Solana reads for live checks. Cached checks still load; try again tomorrow (from 00:00 UTC).", 503, { detail: msg.slice(0, 300) });
      }
      if (/Solana RPC/.test(msg) && /429|rate|too many/i.test(msg)) {
        return fail("The Solana RPC endpoint is rate-limiting this demo right now. Try again in a minute.", 503, { detail: msg.slice(0, 300) });
      }
      return fail(`internal error: ${msg}`.slice(0, 300), 500);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runCron(env, (m) => console.log(clean(env, m))));
  },
};

