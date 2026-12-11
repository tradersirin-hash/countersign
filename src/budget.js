// The day's credits on the configured RPC endpoints, counted in D1 (rpc_daily). Those endpoints share one
// provider allowance with other apps, so Countersign keeps to its own daily share: RPC_DAILY_CREDITS, default
// 5,000. The read-only mainnet checker stops at MAINNET_SHARE of it, so the agent can always read.

import { BudgetError } from "./rpc.js";
import { migrate } from "./loop.js";

export const DAILY_CREDITS = 5000;
export const MAINNET_SHARE = 0.6;

export const dailyLimit = (env) => Number(env?.RPC_DAILY_CREDITS) || DAILY_CREDITS;
const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);

/** A `spend` hook for Rpc: adds the credits to today's count and refuses once the count passes the cap. */
export function spender(db, { limit = DAILY_CREDITS, network = "devnet", now = Date.now } = {}) {
  const cap = network === "mainnet" ? Math.floor(limit * MAINNET_SHARE) : limit;
  return async (method, credits) => {
    await migrate(db);
    const row = await db
      .prepare("INSERT INTO rpc_daily (day, credits) VALUES (?, ?) ON CONFLICT(day) DO UPDATE SET credits = credits + excluded.credits RETURNING credits")
      .bind(utcDay(now()), credits)
      .first();
    if (row && row.credits > cap) throw new BudgetError(`today's ${network === "mainnet" ? "mainnet checker " : ""}share of Solana reads is used up`);
  };
}

export async function creditsToday(db, now = Date.now) {
  await migrate(db);
  const row = await db.prepare("SELECT credits FROM rpc_daily WHERE day = ?").bind(utcDay(now())).first();
  return row?.credits || 0;
}
