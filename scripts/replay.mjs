// Re-runs recorded reviews with no network: decode, simulate (recorded RPC answer), value with recorded
// Coingecko data, apply the policy, write the brief. Used by `npm run demo:offline` and the tests.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ROOT } from "./lib.mjs";
import { replayer } from "./fixture-fetch.mjs";
import { Rpc } from "../src/rpc.js";
import { Coingecko, MemoryCache } from "../src/coingecko.js";
import { loadMultisig, loadProposals } from "../src/reader.js";
import { reviewProposal } from "../src/agent.js";
import { devnetConfig } from "../src/config.js";
import { DEFAULT_POLICY } from "../src/policy.js";

export const FIXTURE = resolve(ROOT, "test/fixtures/devnet-replay.json");

export function loadFixture(file = FIXTURE) {
  return JSON.parse(readFileSync(file, "utf8"));
}

/** Replays every recorded proposal; `policy` defaults to the one recorded with the fixture. */
export async function replay(fixture = loadFixture(), { policy } = {}) {
  const { fetchImpl, misses } = replayer(fixture.calls);
  const rpc = new Rpc("https://replay.invalid", { fetchImpl, timeoutMs: 1000 });
  const ms = await loadMultisig(rpc, fixture.devnet.multisig);
  if (ms.error) throw new Error(`fixture multisig: ${ms.error}`);
  const config = devnetConfig(fixture.devnet);
  const cache = new MemoryCache();
  const reports = [];
  for (const index of fixture.indexes) {
    const [entry] = await loadProposals(rpc, ms, { count: 1, fromIndex: index });
    const cg = new Coingecko({ key: "", fetchImpl, cache });
    cg.retries = 0;
    reports.push(await reviewProposal({ network: "devnet", rpc, cg, multisig: ms, entry, config, policy: policy || fixture.policy || DEFAULT_POLICY }));
  }
  return { reports, misses };
}
