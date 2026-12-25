// The configured RPC endpoint: its URL and key never leak, its credits are counted, and the agent loop reads
// little while nothing changes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Rpc, redact, BudgetError } from "../src/rpc.js";
import { spender, creditsToday } from "../src/budget.js";
import { runAgent } from "../src/loop.js";
import { openLocalDb } from "../scripts/local-db.mjs";
import { loadFixture } from "../scripts/replay.mjs";
import { replayer } from "../scripts/fixture-fetch.mjs";

const SECRET = "k3y-0f-the-f0under";
const KEYED = `https://devnet.rpc-provider.test/?api-key=${SECRET}`;
const PUBLIC = "https://public.rpc.test";
const NOW = Date.UTC(2026, 11, 12, 9, 0);

const ok = (result) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });
const memDb = () => openLocalDb(":memory:");

test("redact() cuts the endpoint, its key and key-like values out of any text", () => {
  const out = redact(`request to ${KEYED} failed; key ${SECRET}; see ${KEYED}&x=1`, [KEYED]);
  assert.ok(!out.includes(SECRET), out);
  assert.match(out, /\[endpoint\]/);
  const path = "https://solana-devnet.provider.test/a1b2c3d4e5f6a7b8c9d0/";
  assert.ok(!redact(`POST ${path.slice(0, -1)} -> 401`, [path]).includes("a1b2c3d4e5f6a7b8c9d0"));
  assert.equal(redact("token=abc&api_key=def"), "token=[hidden]&api_key=[hidden]");
  assert.equal(redact("getSlot: too many requests", [KEYED]), "getSlot: too many requests");
});

test("errors and logs name a configured endpoint without its URL or key, whatever the endpoint says", async () => {
  const lines = [];
  const fetchImpl = async (url) => {
    if (url === KEYED) throw new Error(`connect failed: ${KEYED}`);
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: `bad params (seen via ${KEYED})` } }), { status: 200 });
  };
  const rpc = new Rpc(`${KEYED},${PUBLIC}`, { fetchImpl, keyed: [KEYED], log: (l) => lines.push(l), retries: 0 });
  const e = await rpc.call("getSlot").catch((x) => x);
  assert.ok(e instanceof Error);
  for (const text of [e.message, ...lines]) assert.ok(!text.includes(SECRET) && !text.includes("rpc-provider.test"), text);
  assert.ok(lines.some((l) => l.includes("configured endpoint")), lines.join("\n"));

  const down = new Rpc(KEYED, { fetchImpl: async () => new Response("", { status: 503 }), keyed: [KEYED], retries: 0 });
  const e2 = await down.call("getSlot").catch((x) => x);
  assert.match(e2.message, /configured endpoint: HTTP 503/);
  assert.ok(!e2.message.includes(SECRET));
});

test("only requests to the configured endpoint spend credits; a batch spends one per call in it", async () => {
  const spent = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    if (Array.isArray(body)) return new Response(JSON.stringify(body.map((b) => ({ jsonrpc: "2.0", id: b.id, result: b.method }))), { status: 200 });
    return ok(url === KEYED ? "keyed" : "public");
  };
  const rpc = new Rpc(`${KEYED},${PUBLIC}`, { fetchImpl, keyed: [KEYED], spend: async (m, n) => spent.push([m, n]) });
  assert.equal(await rpc.call("getSlot"), "keyed");
  assert.deepEqual(await rpc.batch([["getSlot", []], ["getProgramAccounts", []]]), ["getSlot", "getProgramAccounts"]);
  assert.deepEqual(spent, [["getSlot", 1], ["batch", 11]]);

  const keyless = new Rpc(PUBLIC, { fetchImpl, spend: async () => spent.push("never") });
  await keyless.call("getSlot");
  assert.equal(spent.length, 2);
});

test("on mainnet a batch the configured endpoint refuses runs as single calls there, not at the slow public ones", async () => {
  const run = async (keyed, o) => {
    const asked = [];
    const fetchImpl = async (url, init) => {
      const body = JSON.parse(init.body);
      asked.push(`${url === keyed ? "keyed" : "public"} ${Array.isArray(body) ? "batch" : "single"}`);
      if (!Array.isArray(body)) return ok(body.method);
      return url === keyed ? new Response("", { status: 403 }) : new Response(JSON.stringify(body.map((b) => ({ jsonrpc: "2.0", id: b.id, result: b.method }))), { status: 200 });
    };
    const rpc = new Rpc(`${keyed},${PUBLIC}`, { fetchImpl, keyed: [keyed], ...o });
    assert.deepEqual(await rpc.batch([["getSlot", []], ["getBalance", []]]), ["getSlot", "getBalance"]);
    asked.push("-");
    assert.deepEqual(await rpc.batch([["getSlot", []]]), ["getSlot"]);
    return asked;
  };
  assert.deepEqual(await run("https://one.rpc-provider.test", { publicBatch: false }), ["keyed batch", "keyed single", "keyed single", "-", "keyed single"]);
  assert.deepEqual(await run("https://two.rpc-provider.test", {}), ["keyed batch", "public batch", "-", "public batch"], "elsewhere the next endpoint takes the batch");
  // with the credits used up single calls there would be refused one by one: the public batch is the way out
  let left = 1;
  const spend = async () => {
    if (left-- <= 0) throw new BudgetError("used up");
  };
  const asked = await run("https://three.rpc-provider.test", { publicBatch: false, spend }).catch((e) => e);
  assert.ok(Array.isArray(asked) && asked.at(-1) === "public batch", String(asked));
});

test("past the day's credits the configured endpoint is skipped and the error says why", async () => {
  const db = await memDb();
  const fetchImpl = async (url) => (url === KEYED ? ok("keyed") : new Response("", { status: 429 }));
  const rpc = new Rpc(`${KEYED},${PUBLIC}`, { fetchImpl, keyed: [KEYED], retries: 0, spend: spender(db, { limit: 3, now: () => NOW }) });
  for (let i = 0; i < 3; i++) assert.equal(await rpc.call("getSlot"), "keyed");
  const e = await rpc.call("getSlot").catch((x) => x);
  assert.match(e.message, /configured endpoint: today's share of Solana reads is used up/);
  assert.match(e.message, /public\.rpc\.test: HTTP 429/);
  assert.equal(await creditsToday(db, () => NOW), 4);
  assert.equal(await creditsToday(db, () => NOW + 864e5), 0, "a new UTC day starts from zero");

  // the mainnet checker stops at 60% of the limit, so the agent keeps the rest
  const db2 = await memDb();
  const main = spender(db2, { limit: 10, network: "mainnet", now: () => NOW });
  for (let i = 0; i < 6; i++) await main("getAccountInfo", 1);
  await assert.rejects(main("getAccountInfo", 1), (x) => x instanceof BudgetError && /mainnet checker/.test(x.message));
  await spender(db2, { limit: 10, now: () => NOW })("getAccountInfo", 1); // the agent still reads
});

test("the agent loop reads only the multisig account while nothing changes", async () => {
  const fixture = loadFixture();
  const { fetchImpl } = replayer(fixture.calls);
  class CountingRpc extends Rpc {
    reads = { account: 0, proposals: 0 };
    async accountInfo(...a) {
      this.reads.account++;
      return super.accountInfo(...a);
    }
    async multipleAccounts(addresses) {
      this.reads.proposals++;
      return addresses.map(() => null); // no proposal accounts: nothing to review
    }
  }
  const rpc = new CountingRpc("https://replay.invalid", { fetchImpl, timeoutMs: 1000 });
  const db = await memDb();
  const pass = (o = {}) => runAgent({ db, rpc, makeCg: () => null, agent: null, devnet: fixture.devnet, config: {}, policy: {}, link: (p) => p, runner: "test", ...o });

  await pass();
  assert.deepEqual(rpc.reads, { account: 1, proposals: 1 }, "first pass reads the proposals");
  await pass();
  assert.deepEqual(rpc.reads, { account: 2, proposals: 1 }, "same transaction index: one account read");
  await pass({ refreshMs: 0 });
  assert.deepEqual(rpc.reads, { account: 3, proposals: 2 }, "an old full read is refreshed");
  const row = await db.prepare("SELECT last_seen_index, checked_at FROM multisigs WHERE address = ?").bind(fixture.devnet.multisig).first();
  assert.ok(row.last_seen_index > 0 && row.checked_at > 0);
});
