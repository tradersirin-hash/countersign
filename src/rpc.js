// Solana JSON-RPC with endpoint fallback. `urls` is one endpoint or a comma-separated list; on a network
// error, an HTTP error or a rate limit the next endpoint is tried. RPC-level errors (a bad request) are not retried.
//
// The Solana Foundation endpoints answer 403 to Cloudflare Workers, so the defaults put keyless public
// endpoints that accept Worker traffic first. SOLANA_RPC_DEVNET / SOLANA_RPC_MAINNET override them.

export const RPC_DEFAULTS = {
  devnet: "https://solana-devnet.gateway.tatum.io,https://solana-devnet.api.onfinality.io/public,https://api.devnet.solana.com",
  mainnet: "https://solana-rpc.publicnode.com,https://solana.api.onfinality.io/public,https://api.mainnet-beta.solana.com",
};

export class RpcError extends Error {
  constructor(method, error) {
    super(`Solana RPC ${method}: ${error?.message || JSON.stringify(error)}`);
    this.rpc = error;
  }
}

export class Rpc {
  constructor(urls, { fetchImpl = (...a) => fetch(...a), timeoutMs = 20000, log = null } = {}) {
    this.urls = String(urls).split(",").map((u) => u.trim()).filter(Boolean);
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.log = log;
    this.calls = 0;
  }

  async call(method, params = []) {
    let last;
    for (const url of this.urls) {
      try {
        return await this.once(url, method, params);
      } catch (e) {
        if (e instanceof RpcError) throw e;
        last = e;
        this.log?.(`rpc ${method} via ${new URL(url).host} failed: ${e.message}`);
      }
    }
    throw last || new Error(`Solana RPC ${method}: no endpoint`);
  }

  async once(url, method, params) {
    this.calls++;
    const res = await this.fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
    if (body.error) {
      // rate limits and node-side overload are worth another endpoint
      if ([-32005, -32429, 429].includes(body.error.code) || /rate|too many|overload/i.test(body.error.message || "")) {
        throw new Error(body.error.message || "rate limited");
      }
      throw new RpcError(method, body.error);
    }
    return body.result;
  }

  /**
   * JSON-RPC batch: several calls in one HTTP request (one Worker subrequest). Returns results in order;
   * a call that failed on the node gives null.
   */
  async batch(calls) {
    if (!calls.length) return [];
    let last;
    for (const url of this.urls) {
      try {
        this.calls++;
        const res = await this.fetchImpl(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(calls.map(([method, params], id) => ({ jsonrpc: "2.0", id, method, params }))),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = await res.json();
        if (!Array.isArray(body)) throw new Error(body?.error?.message || "batch not supported");
        const out = new Array(calls.length).fill(null);
        for (const r of body) if (typeof r.id === "number" && !r.error) out[r.id] = r.result;
        return out;
      } catch (e) {
        last = e;
        this.log?.(`rpc batch via ${new URL(url).host} failed: ${e.message}`);
      }
    }
    throw last || new Error("Solana RPC batch: no endpoint");
  }

  async accountInfo(address, { encoding = "base64", commitment = "confirmed" } = {}) {
    const r = await this.call("getAccountInfo", [address, { encoding, commitment }]);
    return r?.value || null;
  }

  async multipleAccounts(addresses, { encoding = "base64", commitment = "confirmed" } = {}) {
    const out = [];
    for (let i = 0; i < addresses.length; i += 100) {
      const r = await this.call("getMultipleAccounts", [addresses.slice(i, i + 100), { encoding, commitment }]);
      out.push(...(r?.value || []));
    }
    return out;
  }

  async latestBlockhash() {
    const r = await this.call("getLatestBlockhash", [{ commitment: "confirmed" }]);
    return { blockhash: r.value.blockhash, lastValidBlockHeight: r.value.lastValidBlockHeight };
  }

  async signatures(address, { limit = 100, before, until } = {}) {
    return this.call("getSignaturesForAddress", [address, { limit, before, until, commitment: "confirmed" }]);
  }

  async transaction(signature, encoding = "json") {
    return this.call("getTransaction", [signature, { commitment: "confirmed", encoding, maxSupportedTransactionVersion: 0 }]);
  }

  async sendBase64(tx, { skipPreflight = false } = {}) {
    return this.call("sendTransaction", [tx, { encoding: "base64", skipPreflight, preflightCommitment: "confirmed", maxRetries: 5 }]);
  }

  async signatureStatus(signature) {
    const r = await this.call("getSignatureStatuses", [[signature], { searchTransactionHistory: false }]);
    return r?.value?.[0] || null;
  }

  async balance(address) {
    const r = await this.call("getBalance", [address, { commitment: "confirmed" }]);
    return r?.value ?? 0;
  }
}

/** Waits until a signature is confirmed (or fails). Polls; no websockets so it runs in a Worker. */
export async function confirm(rpc, signature, { timeoutMs = 45000, every = 1500 } = {}) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const st = await rpc.signatureStatus(signature).catch(() => null);
    if (st) {
      if (st.err) return { ok: false, err: st.err, status: st };
      if (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized") return { ok: true, status: st };
    }
    await new Promise((r) => setTimeout(r, every));
  }
  return { ok: false, err: "timeout" };
}
