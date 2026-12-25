// What the deployed agent remembers about its Coingecko keys, in D1: which source answers now (cg_source) and
// how many requests went out with the Demo key today (cg_daily). The Demo plan has 10,000 credits a month, one
// per successful request, and the account is shared with another app, so Countersign keeps to a daily share:
// 160 a day is at most 4,960 in a 31-day month.

import { CreditError } from "./coingecko.js";
import { migrate } from "./loop.js";

export const DEMO_DAILY_CREDITS = 160;
export const demoLimit = (env) => Number(env?.COINGECKO_DEMO_DAILY_CREDITS) || DEMO_DAILY_CREDITS;
const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);

/** A `spend` hook for Coingecko: counts one Demo request and refuses once today's count passes the limit. */
export function demoSpender(db, { limit = DEMO_DAILY_CREDITS, now = Date.now } = {}) {
  return async () => {
    await migrate(db);
    const row = await db
      .prepare("INSERT INTO cg_daily (day, credits) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET credits = credits + 1 RETURNING credits")
      .bind(utcDay(now()))
      .first();
    if (row && row.credits > limit) throw new CreditError("today's share of Coingecko Demo credits is used up");
  };
}

export async function demoCreditsToday(db, now = Date.now) {
  await migrate(db);
  const row = await db.prepare("SELECT credits FROM cg_daily WHERE day = ?").bind(utcDay(now())).first();
  return row?.credits || 0;
}

/** { mode, at } of the source that answered last, or null before the first check. */
export async function readSource(db) {
  await migrate(db);
  return db.prepare("SELECT mode, at FROM cg_source WHERE id = 1").first();
}

export async function saveSource(db, mode, now = Date.now) {
  await migrate(db);
  await db.prepare("INSERT INTO cg_source (id, mode, at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET mode = excluded.mode, at = excluded.at").bind(mode, now()).run();
}

/**
 * Asks again, from the best key down, which source answers. A refused request is free, so this runs every half
 * hour; while the Demo key is in use each check costs a credit, so then it runs every six hours (4 a day).
 */
export async function checkSource(db, makeCg, now = Date.now) {
  const last = await readSource(db);
  if (last && now() - last.at < (last.mode === "demo" ? 6 : 0.5) * 36e5) return last.mode;
  const mode = await makeCg().ping();
  await saveSource(db, mode, now);
  return mode;
}
