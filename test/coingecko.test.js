// Coingecko sources: a refused key hands over to the next source, the wallet endpoints are never asked for
// without an Analyst key, Demo requests stay under their daily share, and no key reaches a report or an error.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Coingecko } from "../src/coingecko.js";
import { checkSource, demoCreditsToday, demoSpender, readSource, saveSource, DEMO_DAILY_CREDITS } from "../src/cg-state.js";
import { reviewProposal } from "../src/agent.js";
import { loadMultisig, loadProposals } from "../src/reader.js";
import { Rpc } from "../src/rpc.js";
import { devnetConfig } from "../src/config.js";
import { openLocalDb } from "../scripts/local-db.mjs";
import { loadFixture } from "../scripts/replay.mjs";
import { replayer } from "../scripts/fixture-fetch.mjs";

const PRO = "pro-key-0123456789";
const DEMO = "demo-key-9876543210";
const memDb = () => openLocalDb(":memory:");

const refuse = (status, code, message = "refused") => new Response(JSON.stringify({ status: { error_code: code, error_message: message } }), { status });
const answer = (data = { ok: true }) => new Response(JSON.stringify(data), { status: 200 });

/** A fake Coingecko: `pro`, `demo` and `open` answer per host and key header; `seen` lists what was asked. */
function hosts({ pro = () => answer(), demo = () => answer(), open = () => answer() } = {}) {
  const seen = [];
  const fetchImpl = async (url, { headers }) => {
    const u = new URL(url);
    const kind = u.host === "pro-api.coingecko.com" ? "pro" : headers["x-cg-demo-api-key"] ? "demo" : "open";
    assert.ok(headers["user-agent"], "the keyless host refuses requests without one");
    assert.equal(headers["x-cg-pro-api-key"], kind === "pro" ? PRO : undefined, "the Analyst key goes only to the paid host");
    assert.equal(headers["x-cg-demo-api-key"], kind === "demo" ? DEMO : undefined);
    seen.push(`${kind} ${u.pathname.replace("/api/v3", "")}`);
    return { pro, demo, open }[kind](u);
  };
  return { seen, fetchImpl };
}

test("a refused Analyst key hands over to the Demo key, for every documented refusal", async () => {
  for (const [status, code] of [[401, 10002], [403, null], [401, 10005], [400, 10005], [400, 10010], [400, 10011]]) {
    const { seen, fetchImpl } = hosts({ pro: () => refuse(status, code) });
    const told = [];
    const cg = new Coingecko({ key: PRO, demoKey: DEMO, fetchImpl, onRefused: (m) => told.push(m) });
    assert.equal(cg.analyst, true);
    await cg.simplePrice(["solana"]);
    await cg.simplePrice(["usd-coin"]);
    assert.deepEqual(seen, ["pro /simple/price", "demo /simple/price", "demo /simple/price"], `${status}/${code}: the refused key is not tried again`);
    assert.equal(cg.analyst, false);
    assert.equal(cg.label, "Coingecko API (Demo)");
    assert.deepEqual(told, ["demo"]);
    assert.deepEqual(cg.trace.map((t) => [t.status, t.host]), [[status, "Coingecko API (Analyst)"], [200, "Coingecko API (Demo)"], [200, "Coingecko API (Demo)"]]);
  }
});

test("other failures of the Analyst key do not change the source", async () => {
  for (const [status, code] of [[400, 10014], [404, null], [500, null]]) {
    const { seen, fetchImpl } = hosts({ pro: () => refuse(status, code) });
    const cg = new Coingecko({ key: PRO, demoKey: DEMO, fetchImpl });
    await assert.rejects(cg.simplePrice(["solana"]), (e) => e.status === status);
    assert.deepEqual([seen.length, cg.mode], [1, "pro"]);
  }
});

test("when the Demo key is refused too, the keyless hosts answer", async () => {
  const { seen, fetchImpl } = hosts({ pro: () => refuse(401, 10002), demo: () => refuse(401, 10002) });
  const told = [];
  const cg = new Coingecko({ key: PRO, demoKey: DEMO, fetchImpl, onRefused: (m) => told.push(m) });
  await cg.simplePrice(["solana"]);
  await cg.tokenPrices(["So11111111111111111111111111111111111111112"]);
  assert.deepEqual(told, ["demo", "public"]);
  assert.equal(cg.label, "Coingecko public API (keyless)");
  assert.equal(seen[2], "open /simple/price");
  assert.match(seen[3], /^open \/api\/v2\/simple\/networks\/solana\/token_price\//, "onchain paths use the public GeckoTerminal host");
  // without a Demo key the same refusal goes straight to keyless
  const alone = new Coingecko({ key: PRO, fetchImpl });
  await alone.simplePrice(["solana"]);
  assert.equal(alone.mode, "public");
});

test("wallet endpoints are asked for only with the Analyst key", async () => {
  const { seen, fetchImpl } = hosts({ pro: () => refuse(401, 10005) });
  const cg = new Coingecko({ key: PRO, demoKey: DEMO, fetchImpl });
  await assert.rejects(cg.walletBalances("wallet"), /needs an Analyst key/);
  await assert.rejects(cg.walletTransfers("wallet"), /needs an Analyst key/);
  assert.equal(seen.length, 1, "one refusal, and nothing sent to the Demo or keyless hosts");
});

test("no key reaches an error text, even if the answer repeats it", async () => {
  const { fetchImpl } = hosts({ pro: () => refuse(500, null, `bad key ${PRO}`), demo: () => refuse(500, null, `bad key ${DEMO}`) });
  for (const o of [{ key: PRO, demoKey: DEMO }, { key: PRO, demoKey: DEMO, from: "demo" }]) {
    const e = await new Coingecko({ ...o, fetchImpl }).simplePrice(["solana"]).catch((x) => x);
    assert.ok(!e.message.includes(PRO) && !e.message.includes(DEMO), e.message);
    assert.match(e.message, /\[hidden\]/);
  }
});

test("Demo requests stop at the daily share, which keeps a month under 5,000", async () => {
  assert.ok(DEMO_DAILY_CREDITS * 31 < 5000);
  const db = await memDb();
  let t = Date.UTC(2027, 0, 5, 12);
  const now = () => t;
  const { seen, fetchImpl } = hosts();
  const told = [];
  const make = () => new Coingecko({ demoKey: DEMO, fetchImpl, spend: demoSpender(db, { limit: 2, now }), onRefused: (m) => told.push(m) });
  const cg = make();
  for (let i = 0; i < 4; i++) await cg.simplePrice(["solana"]);
  assert.deepEqual(seen.map((s) => s.split(" ")[0]), ["demo", "demo", "open", "open"]);
  assert.deepEqual(cg.trace.map((x) => x.ref), ["cg1", "cg2", "cg3", "cg4"], "a request that was never sent is not in the trace");
  assert.deepEqual(told, [], "a used-up share is not a refused key");
  assert.equal(await demoCreditsToday(db, now), 3);
  t += 864e5;
  await make().simplePrice(["solana"]);
  assert.equal(seen.at(-1), "demo /simple/price", "a new UTC day starts from zero");
});

test("the source check: often while refusals are free, four times a day while it costs a credit", async () => {
  const db = await memDb();
  let t = Date.UTC(2027, 0, 1);
  const now = () => t;
  let expired = false;
  const { seen, fetchImpl } = hosts({ pro: () => (expired ? refuse(401, 10002) : answer()) });
  const make = () => new Coingecko({ key: PRO, demoKey: DEMO, fetchImpl, onRefused: (m) => saveSource(db, m, now) });
  assert.equal(await checkSource(db, make, now), "pro");
  expired = true;
  t += 10 * 60e3;
  assert.equal(await checkSource(db, make, now), "pro", "not asked again within half an hour");
  t += 20 * 60e3;
  assert.equal(await checkSource(db, make, now), "demo");
  assert.equal((await readSource(db)).mode, "demo");
  // a day of cron runs, every 10 minutes
  seen.length = 0;
  for (let i = 0; i < 144; i++) {
    t += 10 * 60e3;
    await checkSource(db, make, now);
  }
  assert.equal(seen.filter((s) => s.startsWith("demo")).length, 4);
  // a renewed plan is noticed
  expired = false;
  t += 6 * 36e5;
  assert.equal(await checkSource(db, make, now), "pro");
});

/** One recorded proposal reviewed as if it were on mainnet, with the recorded Coingecko answers behind `hosts`. */
async function reviewWith({ pro, demo }) {
  const fixture = loadFixture();
  const { fetchImpl: recorded } = replayer(fixture.calls);
  const asked = [];
  const forward = (u) => {
    const onchain = u.pathname.startsWith("/api/v3/onchain/");
    return recorded(onchain ? `https://api.geckoterminal.com/api/v2${u.pathname.slice("/api/v3/onchain".length)}${u.search}` : `https://api.coingecko.com${u.pathname}${u.search}`, { headers: {} });
  };
  const cgFetch = async (url, init) => {
    const u = new URL(url);
    asked.push(`${u.host} ${u.pathname}`);
    if (u.host === "pro-api.coingecko.com") return pro(u, forward);
    if (init.headers["x-cg-demo-api-key"]) return demo(u, forward);
    return recorded(url, init);
  };
  // the recording read 40 signatures of the vault, a mainnet review reads 20
  const rpcFetch = (url, init) => recorded(url, { ...init, body: init.body.replace('"limit":20', '"limit":40') });
  const rpc = new Rpc("https://replay.invalid", { fetchImpl: rpcFetch, timeoutMs: 1000 });
  const ms = await loadMultisig(rpc, fixture.devnet.multisig);
  const [entry] = await loadProposals(rpc, ms, { count: 1, fromIndex: fixture.indexes[0] });
  const cg = new Coingecko({ key: PRO, demoKey: DEMO, fetchImpl: cgFetch });
  const report = await reviewProposal({ network: "mainnet", rpc, cg, multisig: ms, entry, config: devnetConfig(fixture.devnet), policy: fixture.policy });
  return { report, asked };
}

test("a mainnet review after the refusal reads holdings and history from Solana RPC and names the Demo source", async () => {
  const { report, asked } = await reviewWith({ pro: () => refuse(401, 10002), demo: (u, forward) => forward(u) });
  assert.equal(report.dataSource, "Coingecko API (Demo)");
  assert.equal(asked.filter((a) => a.startsWith("pro-api")).length, 1, "the refused key is tried once");
  assert.ok(!asked.some((a) => a.includes("/wallets/")), "no wallet endpoint");
  assert.equal(report.treasury.source, "rpc", report.treasury.note);
  assert.equal(report.history?.source, "rpc");
  assert.ok(["approve", "reject", "escalate"].includes(report.decision));
  const text = JSON.stringify(report);
  assert.ok(!text.includes(PRO) && !text.includes(DEMO), "no key in the report");
});
