-- Countersign storage (Cloudflare D1 / SQLite).

-- Multisigs the agent watches on devnet (the demo treasury, plus any devnet multisig that adds Countersign as a voter).
CREATE TABLE IF NOT EXISTS multisigs (
  address TEXT PRIMARY KEY,
  network TEXT NOT NULL DEFAULT 'devnet',
  label TEXT,
  source TEXT NOT NULL,             -- demo | registered
  added_at INTEGER NOT NULL,
  last_seen_index INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  checked_at INTEGER NOT NULL DEFAULT 0  -- last full read of its proposal accounts
);

-- One row per reviewed proposal: the full report (facts, checks, trace) and the vote it led to.
CREATE TABLE IF NOT EXISTS reviews (
  network TEXT NOT NULL,
  multisig TEXT NOT NULL,
  idx INTEGER NOT NULL,
  status TEXT,                      -- proposal status on chain when last seen
  decision TEXT NOT NULL,           -- approve | reject | escalate
  headline TEXT NOT NULL,           -- plain text
  verdict TEXT NOT NULL,
  memo TEXT,                        -- what the proposer wrote
  report TEXT NOT NULL,             -- JSON
  reviewed_at INTEGER NOT NULL,
  vote TEXT,                        -- approve | reject | null (escalated)
  vote_sig TEXT,
  vote_at INTEGER,
  vote_error TEXT,
  vote_attempts INTEGER NOT NULL DEFAULT 0,
  scenario TEXT,
  created_sig TEXT,
  PRIMARY KEY (network, multisig, idx)
);
CREATE INDEX IF NOT EXISTS reviews_recent ON reviews (multisig, reviewed_at DESC);

-- Scenario proposals created from the web page, before the agent has reviewed them.
CREATE TABLE IF NOT EXISTS scenarios (
  multisig TEXT NOT NULL,
  idx INTEGER NOT NULL,
  scenario TEXT NOT NULL,
  signature TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (multisig, idx)
);

-- Heartbeat of the cron loop.
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at INTEGER NOT NULL,
  ms INTEGER,
  scanned INTEGER,
  reviewed INTEGER,
  voted INTEGER,
  note TEXT,
  runner TEXT                       -- cloudflare-cron | local
);

-- Short-lived cache of read-only mainnet reviews.
CREATE TABLE IF NOT EXISTS checks (
  multisig TEXT NOT NULL,
  idx INTEGER NOT NULL,
  report TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (multisig, idx)
);

-- Rate limits for scenario buttons and mainnet checks.
CREATE TABLE IF NOT EXISTS quota (
  key TEXT PRIMARY KEY,
  day TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  last_at INTEGER NOT NULL DEFAULT 0
);

-- Credits spent today on the configured RPC endpoints (they share a provider allowance with other apps).
CREATE TABLE IF NOT EXISTS rpc_daily (
  day TEXT PRIMARY KEY,             -- UTC date
  credits INTEGER NOT NULL
);

-- Requests sent today with the Coingecko Demo key.
CREATE TABLE IF NOT EXISTS cg_daily (
  day TEXT PRIMARY KEY,             -- UTC date
  credits INTEGER NOT NULL
);

-- The Coingecko source that answered last (one row).
CREATE TABLE IF NOT EXISTS cg_source (
  id INTEGER PRIMARY KEY,
  mode TEXT NOT NULL,               -- pro | demo | public
  at INTEGER NOT NULL
);
