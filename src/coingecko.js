// Coingecko API client with a call trace. Every request is recorded (endpoint, parameters, status, time),
// and every number Countersign shows points back to the trace entry it came from.
//
//   pro      COINGECKO_API_KEY + COINGECKO_PLAN=pro   -> pro-api.coingecko.com (Analyst and paid plans)
//   demo     COINGECKO_API_KEY + COINGECKO_PLAN=demo  -> api.coingecko.com with a Demo key
//   public   no key                                   -> api.coingecko.com keyless, and onchain paths through
//                                                        the public GeckoTerminal API (same data, low rate)
// The key is only ever sent as a request header and never written to the trace.

const HOSTS = {
  pro: { base: "https://pro-api.coingecko.com/api/v3", header: "x-cg-pro-api-key", label: "Coingecko API (Analyst)" },
  demo: { base: "https://api.coingecko.com/api/v3", header: "x-cg-demo-api-key", label: "Coingecko API (Demo)" },
  public: { base: "https://api.coingecko.com/api/v3", header: null, label: "Coingecko public API (keyless)" },
  gtPublic: { base: "https://api.geckoterminal.com/api/v2", header: null, label: "GeckoTerminal public API (Coingecko onchain, keyless)" },
};

export class CoingeckoError extends Error {
  constructor(status, path, detail) {
    super(`Coingecko ${status} for ${path}${detail ? `: ${detail}` : ""}`);
    this.status = status;
    this.path = path;
  }
}

export class Coingecko {
  /**
   * @param {object} o
   * @param {string} [o.key]   API key (Worker secret / .env); empty = public keyless mode
   * @param {string} [o.plan]  "pro" (Analyst) or "demo"
   * @param {object} [o.cache] { get(key), put(key, value, ttlSeconds) }
   */
  constructor({ key = "", plan = "pro", cache = null, fetchImpl = (...a) => fetch(...a), now = () => Date.now() } = {}) {
    this.key = String(key || "").trim();
    this.mode = this.key ? (plan === "demo" ? "demo" : "pro") : "public";
    this.cache = cache;
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.trace = [];
    this.retries = this.mode === "pro" ? 1 : 3;
  }

  /** Wallet endpoints, token OHLCV and other Analyst-only data. */
  get analyst() {
    return this.mode === "pro";
  }

  get label() {
    return HOSTS[this.mode].label;
  }

  route(path) {
    if (this.mode === "public" && path.startsWith("/onchain/")) {
      return { hostKey: "gtPublic", url: HOSTS.gtPublic.base + path.slice("/onchain".length) };
    }
    return { hostKey: this.mode, url: HOSTS[this.mode].base + path };
  }

  /**
   * GET a v3 path. Returns { data, ref } where ref is the trace id ("cg3"). Throws CoingeckoError on HTTP errors
   * (the failed call is still traced). `tpl` is the documented endpoint template shown in the trace.
   */
  async call(path, params = {}, { tpl = path, ttl = 60, why = "" } = {}) {
    const qs = new URLSearchParams(
      Object.entries(params)
        .filter(([, v]) => v !== undefined && v !== null && v !== "")
        .map(([k, v]) => [k, String(v)]),
    ).toString();
    const { hostKey, url: base } = this.route(path);
    const url = qs ? `${base}?${qs}` : base;
    const entry = {
      ref: `cg${this.trace.length + 1}`,
      endpoint: tpl,
      path: `${path}${qs ? `?${qs}` : ""}`,
      host: HOSTS[hostKey].label,
      why,
      at: new Date(this.now()).toISOString(),
      status: null,
      cached: false,
      ms: null,
    };
    this.trace.push(entry);
    const cacheKey = `cg/${this.mode}${entry.path}`;
    if (ttl > 0 && this.cache) {
      const hit = await this.cache.get(cacheKey).catch(() => null);
      if (hit) {
        entry.status = 200;
        entry.cached = true;
        entry.at = hit.at || entry.at;
        return { data: hit.data, ref: entry.ref };
      }
    }
    const headers = { accept: "application/json" };
    const header = HOSTS[hostKey].header;
    if (header) headers[header] = this.key;
    const started = Date.now();
    let res;
    try {
      res = await this.fetchImpl(url, { headers, signal: AbortSignal.timeout(15000) });
    } catch (e) {
      entry.status = 0;
      entry.ms = Date.now() - started;
      throw new CoingeckoError(0, path, e.message);
    }
    if (res.status === 429 && this.retries > 0) {
      // keyless and Demo limits are tight: one short wait, then try again
      for (let i = 0; i < this.retries && res.status === 429; i++) {
        const wait = Math.min(8000, (Number(res.headers.get("retry-after")) || 2 + 2 * i) * 1000);
        await new Promise((r) => setTimeout(r, wait));
        res = await this.fetchImpl(url, { headers, signal: AbortSignal.timeout(15000) });
      }
    }
    entry.status = res.status;
    entry.ms = Date.now() - started;
    if (!res.ok) {
      let detail = "";
      try {
        detail = (await res.text()).slice(0, 160);
      } catch {}
      throw new CoingeckoError(res.status, path, detail);
    }
    const data = await res.json();
    if (ttl > 0 && this.cache) await this.cache.put(cacheKey, { data, at: entry.at }, ttl).catch(() => {});
    return { data, ref: entry.ref };
  }

  /** Like call(), but a 404 returns { data: null, ref } (a token Coingecko does not know is a finding, not an error). */
  async maybe(path, params, opts) {
    try {
      return await this.call(path, params, opts);
    } catch (e) {
      if (e instanceof CoingeckoError && e.status === 404) return { data: null, ref: this.trace.at(-1).ref, notFound: true };
      throw e;
    }
  }

  // ---- endpoints Countersign uses ----

  simplePrice(ids, vs = ["usd"], why) {
    return this.call("/simple/price", { ids: ids.join(","), vs_currencies: vs.join(","), include_last_updated_at: true }, { tpl: "/simple/price", ttl: 60, why });
  }

  tokenPrices(mints, why) {
    return this.call(`/onchain/simple/networks/solana/token_price/${mints.join(",")}`, { include_total_reserve_in_usd: true }, {
      tpl: "/onchain/simple/networks/{network}/token_price/{addresses}",
      ttl: 60,
      why,
    });
  }

  tokensMulti(mints, why) {
    return this.call(`/onchain/networks/solana/tokens/multi/${mints.join(",")}`, { include: "top_pools" }, {
      tpl: "/onchain/networks/{network}/tokens/multi/{addresses}",
      ttl: 120,
      why,
    });
  }

  tokenInfo(mint, why) {
    return this.maybe(`/onchain/networks/solana/tokens/${mint}/info`, {}, { tpl: "/onchain/networks/{network}/tokens/{address}/info", ttl: 3600, why });
  }

  tokenPools(mint, why) {
    return this.maybe(`/onchain/networks/solana/tokens/${mint}/pools`, { page: 1, include: "base_token,quote_token,dex" }, {
      tpl: "/onchain/networks/{network}/tokens/{token_address}/pools",
      ttl: 600,
      why,
    });
  }

  coin(id, why) {
    return this.maybe(
      `/coins/${id}`,
      { localization: false, tickers: false, market_data: false, community_data: false, developer_data: false, sparkline: false },
      { tpl: "/coins/{id}", ttl: 6 * 3600, why },
    );
  }

  search(query, why) {
    return this.call("/search", { query }, { tpl: "/search", ttl: 6 * 3600, why });
  }

  // Analyst-only: the Solana wallet endpoints
  walletBalances(wallet, why) {
    return this.maybe(`/onchain/wallets/${wallet}/balances`, { networks: "solana" }, { tpl: "/onchain/wallets/{wallet_address}/balances", ttl: 120, why });
  }

  walletTransfers(wallet, { direction, from, to, cursor } = {}, why) {
    return this.maybe(
      `/onchain/networks/solana/wallets/${wallet}/transfers`,
      { direction, from, to, cursor },
      { tpl: "/onchain/networks/{network}/wallets/{wallet_address}/transfers", ttl: 300, why },
    );
  }
}

/** Memory cache with expiry (local runs and tests). */
export class MemoryCache {
  constructor() {
    this.map = new Map();
  }
  async get(key) {
    const hit = this.map.get(key);
    if (!hit) return null;
    if (hit.expires < Date.now()) {
      this.map.delete(key);
      return null;
    }
    return hit.value;
  }
  async put(key, value, ttl) {
    this.map.set(key, { value, expires: Date.now() + ttl * 1000 });
  }
}

/** Workers Cache API adapter (per data centre). */
export class WorkersCache {
  constructor(cache) {
    this.cache = cache;
  }
  url(key) {
    return `https://cache.countersign.internal/${encodeURIComponent(key)}`;
  }
  async get(key) {
    const res = await this.cache.match(this.url(key));
    return res ? res.json() : null;
  }
  async put(key, value, ttl) {
    await this.cache.put(this.url(key), new Response(JSON.stringify(value), { headers: { "content-type": "application/json", "cache-control": `max-age=${ttl}` } }));
  }
}
