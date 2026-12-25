// The agent loop, shared by the Cloudflare cron trigger (src/worker.js) and the local runner
// (scripts/agent.mjs). `db` is a D1 database or anything with the same prepare/bind/first/all/run shape.
//
// One pass: for each watched devnet multisig, read the newest proposals, record status changes, and review +
// vote on the oldest active proposal it has not handled yet. One review per pass keeps a Worker run inside
// the free plan's subrequest budget; the cron runs every 10 minutes.

import { loadMultisig, loadProposals } from "./reader.js";
import { reviewProposal, castVote } from "./agent.js";
import { plain } from "./brief.js";
import { PERMISSION, decodeProposal } from "./squads.js";
import { fromBase64 } from "./bytes.js";
import { scenarioInstructions } from "./scenarios.js";
import { buildSigned } from "./tx.js";

/** Ensures the demo multisig is watched. */
export async function ensureDemo(db, devnet) {
  await db
    .prepare("INSERT OR IGNORE INTO multisigs (address, network, label, source, added_at) VALUES (?, 'devnet', ?, 'demo', ?)")
    .bind(devnet.multisig, "Countersign demo treasury", Date.now())
    .run();
}

/**
 * @param {object} o
 * @param {object} o.db        D1-shaped database
 * @param {object} o.rpc       devnet Rpc
 * @param {Function} o.makeCg  () => Coingecko or a promise of it (a fresh trace per review)
 * @param {object|null} o.agent  Countersign's keypair (Vote permission only), or null to review without voting
 * @param {object} o.devnet    devnet.json
 * @param {object} o.config    devnetConfig(devnet)
 * @param {object} o.policy
 * @param {Function} o.link    (path) => public URL
 * @param {string} o.runner    where this pass ran ("cloudflare-cron" or "local")
 */
const migrations = new WeakMap();

/** Schema changes made after the first deploy. Runs once per database handle; each step tolerates "already done". */
export function migrate(db) {
  if (!migrations.has(db)) {
    migrations.set(
      db,
      (async () => {
        await db.prepare("CREATE TABLE IF NOT EXISTS rpc_daily (day TEXT PRIMARY KEY, credits INTEGER NOT NULL)").run();
        await db.prepare("CREATE TABLE IF NOT EXISTS cg_daily (day TEXT PRIMARY KEY, credits INTEGER NOT NULL)").run();
        await db.prepare("CREATE TABLE IF NOT EXISTS cg_source (id INTEGER PRIMARY KEY, mode TEXT NOT NULL, at INTEGER NOT NULL)").run();
        await Promise.resolve()
          .then(() => db.prepare("ALTER TABLE multisigs ADD COLUMN checked_at INTEGER NOT NULL DEFAULT 0").run())
          .catch(() => {}); // the column exists
      })(),
    );
  }
  return migrations.get(db);
}

/**
 * Each pass reads every watched multisig account (one read). The proposal accounts are read again only when
 * the multisig's transaction index moved, when a proposal still waits for a vote, or when the last full read is
 * older than `refreshMs` (to pick up status changes made by the humans).
 */
export async function runAgent({ db, rpc, makeCg, agent, devnet, config, policy, link, runner, maxReviews = 1, refreshMs = 60 * 60e3, log = () => {}, clean = (t) => t }) {
  const started = Date.now();
  await migrate(db);
  await ensureDemo(db, devnet);
  const { results: watched } = await db
    .prepare("SELECT address, last_seen_index, checked_at FROM multisigs WHERE network = 'devnet' AND active = 1 ORDER BY source = 'demo' DESC, added_at LIMIT 5")
    .all();
  let scanned = 0;
  let reviewed = 0;
  let voted = 0;
  const notes = [];
  const done = [];
  for (const { address, last_seen_index: lastSeen, checked_at: checkedAt } of watched) {
    if (reviewed >= maxReviews) break;
    try {
      const ms = await loadMultisig(rpc, address);
      if (ms.error) {
        notes.push(`${address.slice(0, 4)}: ${ms.error}`);
        continue;
      }
      if (ms.transactionIndex === lastSeen && started - (checkedAt || 0) < refreshMs) {
        const waiting = await db
          .prepare("SELECT COUNT(*) AS n FROM reviews WHERE network = 'devnet' AND multisig = ? AND status = 'Active' AND decision != 'escalate' AND vote_sig IS NULL AND vote_attempts < 3")
          .bind(address)
          .first();
        if (!waiting?.n) continue; // nothing new: one account read this pass
      }
      const entries = await loadProposals(rpc, ms, { count: 6 });
      scanned += entries.length;
      const { results: rows } = await db
        .prepare("SELECT idx, status, decision, vote, vote_sig, vote_attempts FROM reviews WHERE network = 'devnet' AND multisig = ?")
        .bind(address)
        .all();
      const known = new Map(rows.map((r) => [r.idx, r]));
      for (const e of entries) {
        const st = e.proposal?.status || "None";
        const row = known.get(e.index);
        if (row && row.status !== st) {
          await db.prepare("UPDATE reviews SET status = ? WHERE network = 'devnet' AND multisig = ? AND idx = ?").bind(st, address, e.index).run();
        }
      }
      // oldest first among the active ones not handled yet (a review that led to a vote is never replaced: the
      // upsert below keeps it even if another runner reviewed the same proposal at the same time)
      const todo = entries
        .filter((e) => e.proposal?.status === "Active")
        .filter((e) => {
          const row = known.get(e.index);
          if (!row) return true;
          return row.decision !== "escalate" && !row.vote_sig && row.vote_attempts < 3;
        })
        .sort((a, b) => a.index - b.index);
      let left = todo.length;
      for (const entry of todo) {
        if (reviewed >= maxReviews) break;
        const cg = await makeCg();
        const report = await reviewProposal({ network: "devnet", rpc, cg, multisig: ms, entry, config, policy });
        reviewed++;
        const url = link(`/p/devnet/${address}/${entry.index}`);
        let vote = { sent: false, skipped: agent ? null : "agent key not configured" };
        const isMember = agent && ms.members.some((m) => m.key === agent.publicKey && m.mask & PERMISSION.Vote);
        if (agent && isMember) {
          try {
            vote = await castVote({ rpc, agent, report, url });
          } catch (e) {
            vote = { sent: false, error: e.message };
          }
        } else if (agent) vote = { sent: false, skipped: "Countersign is not a voting member of this multisig" };
        let status = report.status;
        if (vote.sent && vote.confirmed) {
          voted++;
          // the vote may have moved the proposal to Approved or Rejected
          const acc = await rpc.accountInfo(report.proposalAddress).catch(() => null);
          if (acc) status = decodeProposal(fromBase64(acc.data[0])).status || status;
        }
        report.runner = runner;
        const scenario = await db.prepare("SELECT scenario, signature FROM scenarios WHERE multisig = ? AND idx = ?").bind(address, entry.index).first();
        await db
          .prepare(
            `INSERT INTO reviews (network, multisig, idx, status, decision, headline, verdict, memo, report, reviewed_at, vote, vote_sig, vote_at, vote_error, vote_attempts, scenario, created_sig)
             VALUES ('devnet', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
             ON CONFLICT(network, multisig, idx) DO UPDATE SET status = excluded.status, decision = excluded.decision, headline = excluded.headline,
               verdict = excluded.verdict, memo = excluded.memo, report = excluded.report, reviewed_at = excluded.reviewed_at,
               vote = COALESCE(excluded.vote, reviews.vote), vote_sig = COALESCE(excluded.vote_sig, reviews.vote_sig),
               vote_at = COALESCE(excluded.vote_at, reviews.vote_at), vote_error = excluded.vote_error,
               vote_attempts = reviews.vote_attempts + 1, scenario = COALESCE(reviews.scenario, excluded.scenario),
               created_sig = COALESCE(reviews.created_sig, excluded.created_sig)
             WHERE reviews.vote_sig IS NULL`,
          )
          .bind(
            address,
            entry.index,
            status,
            report.decision,
            plain(report.headline, report.facts),
            report.verdict,
            report.memo,
            JSON.stringify(report),
            Date.now(),
            vote.sent ? vote.vote : null,
            vote.sent && vote.confirmed ? vote.signature : null,
            vote.sent ? Date.now() : null,
            vote.error || (vote.sent && !vote.confirmed ? `not confirmed (${vote.signature})` : null) || vote.skipped || null,
            scenario?.scenario || null,
            scenario?.signature || report.createdTx || null,
          )
          .run();
        left--;
        done.push({ multisig: address, index: entry.index, decision: report.decision, vote });
        log(`reviewed #${entry.index}: ${report.decision}${vote.sent ? `, voted ${vote.vote} ${vote.signature}` : ` (${vote.skipped || vote.error || "no vote"})`}`);
      }
      // the index only counts as seen once every new proposal up to it has been handled
      await db
        .prepare("UPDATE multisigs SET last_seen_index = ?, checked_at = ? WHERE address = ?")
        .bind(left ? lastSeen : ms.transactionIndex, started, address)
        .run();
    } catch (e) {
      notes.push(clean(`${address.slice(0, 4)}: ${e.message}`).slice(0, 200));
      log(clean(`error on ${address}: ${e.stack || e.message}`));
    }
  }
  await db
    .prepare("INSERT INTO runs (started_at, ms, scanned, reviewed, voted, note, runner) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(started, Date.now() - started, scanned, reviewed, voted, notes.join("; ") || null, runner)
    .run();
  await db.prepare("DELETE FROM runs WHERE started_at < ?").bind(Date.now() - 3 * 864e5).run();
  return { scanned, reviewed, voted, notes, done };
}

/**
 * Creates a demo scenario proposal in the demo treasury with the proposer key (which also approves it, as
 * a proposer would) and records it so the feed can show it before the agent has reviewed it.
 * Returns { index, signature, memo }.
 */
export async function proposeScenario({ db, rpc, devnet, proposer, name }) {
  const ms = await loadMultisig(rpc, devnet.multisig);
  if (ms.error) throw new Error(`demo multisig unavailable: ${ms.error}`);
  const index = ms.transactionIndex + 1;
  const { instructions, memo } = await scenarioInstructions(name, { devnet, proposer: proposer.publicKey, index });
  const { blockhash } = await rpc.latestBlockhash();
  const { base64, signature } = await buildSigned(instructions, [proposer], blockhash);
  await rpc.sendBase64(base64);
  await db
    .prepare("INSERT OR REPLACE INTO scenarios (multisig, idx, scenario, signature, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(devnet.multisig, index, name, signature, Date.now())
    .run();
  return { index, signature, memo };
}
