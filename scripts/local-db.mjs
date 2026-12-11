// A local SQLite file with the same prepare/bind/first/all/run shape as Cloudflare D1, so the agent loop in
// src/loop.js runs unchanged on a laptop. Uses Node's built-in node:sqlite (Node 22.5+), no dependency.

import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { ROOT } from "./lib.mjs";

export async function openLocalDb(file = resolve(ROOT, "cache/agent.sqlite")) {
  const { DatabaseSync } = await import("node:sqlite");
  mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(readFileSync(resolve(ROOT, "schema.sql"), "utf8"));
  const clean = (v) => (v === undefined ? null : typeof v === "boolean" ? Number(v) : v);
  return {
    file,
    raw: db,
    prepare(sql) {
      const st = db.prepare(sql);
      let args = [];
      const api = {
        bind(...a) {
          args = a.map(clean);
          return api;
        },
        async first(col) {
          const r = st.get(...args);
          return r ? (col ? r[col] : { ...r }) : null;
        },
        async all() {
          return { results: st.all(...args).map((r) => ({ ...r })) };
        },
        async run() {
          const r = st.run(...args);
          return { meta: { changes: r.changes, last_row_id: Number(r.lastInsertRowid) } };
        },
      };
      return api;
    },
  };
}

const q = (v) => (v === null || v === undefined ? "NULL" : typeof v === "number" ? String(v) : `'${String(v).replace(/'/g, "''")}'`);

function upserts(table, rows) {
  return rows.map((r) => `INSERT OR REPLACE INTO ${table} (${Object.keys(r).join(", ")}) VALUES (${Object.values(r).map(q).join(", ")});`);
}

/**
 * Copies what the local runner wrote since `since` (ms) into the deployed D1 database with
 * `wrangler d1 execute --remote`, so the public page shows it. Rows are marked with their runner.
 */
export function syncToRemote(local, since, { database = "countersign" } = {}) {
  const raw = local.raw;
  const sql = [
    ...upserts("multisigs", raw.prepare("SELECT * FROM multisigs").all()),
    ...upserts("scenarios", raw.prepare("SELECT * FROM scenarios WHERE created_at > ?").all(since)),
    ...upserts("reviews", raw.prepare("SELECT * FROM reviews WHERE reviewed_at > ? OR vote_at > ?").all(since, since)),
    ...raw
      .prepare("SELECT network, multisig, idx, status FROM reviews")
      .all()
      .map((r) => `UPDATE reviews SET status = ${q(r.status)} WHERE network = ${q(r.network)} AND multisig = ${q(r.multisig)} AND idx = ${r.idx};`),
    ...raw
      .prepare("SELECT started_at, ms, scanned, reviewed, voted, note, runner FROM runs WHERE started_at > ?")
      .all(since)
      .map((r) => `INSERT INTO runs (started_at, ms, scanned, reviewed, voted, note, runner) VALUES (${[r.started_at, r.ms, r.scanned, r.reviewed, r.voted, r.note, r.runner].map(q).join(", ")});`),
  ];
  const file = resolve(ROOT, "cache/sync.sql");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, sql.join("\n") + "\n");
  const r = spawnSync("npx", ["--no-install", "wrangler", "d1", "execute", database, "--remote", "--yes", `--file=${file}`], {
    cwd: ROOT,
    shell: process.platform === "win32",
    encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(`wrangler d1 execute failed: ${(r.stderr || r.stdout || "").slice(-400)}`);
  return { statements: sql.length };
}
