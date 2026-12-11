// Record and replay HTTP calls, so a review can be re-run later without any network: the Solana RPC and
// Coingecko clients both take a `fetchImpl`. Keys are the request body (RPC) or the URL path and query
// (Coingecko), never a host or a header, so no API key ends up in a fixture.

const NOT_FOUND = "404:";

function keyOf(url, init) {
  const u = new URL(url);
  if (init?.body) return `POST ${init.body}`;
  return `GET ${u.pathname}${u.search}`;
}

/** Wraps fetch and keeps every successful JSON response, keyed by request. */
export function recorder(realFetch = (...a) => fetch(...a)) {
  const calls = {};
  const impl = async (url, init) => {
    const res = await realFetch(url, init);
    const text = await res.text();
    if (res.ok) calls[keyOf(url, init)] = text;
    else if (res.status === 404) calls[keyOf(url, init)] = NOT_FOUND + text; // "Coingecko does not know this token" is an answer too
    return new Response(text, { status: res.status, headers: { "content-type": "application/json" } });
  };
  return { fetchImpl: impl, calls };
}

/**
 * A fetch that answers only from recorded calls. Anything not recorded gets HTTP 404 (the RPC client then
 * falls back from a batch to single calls, the Coingecko client reports "not found"), so a replay never
 * reaches the network.
 */
export function replayer(calls) {
  const misses = [];
  const impl = async (url, init) => {
    const key = keyOf(url, init);
    if (key in calls) {
      const v = calls[key];
      if (v.startsWith(NOT_FOUND)) return new Response(v.slice(NOT_FOUND.length), { status: 404, headers: { "content-type": "application/json" } });
      return new Response(v, { status: 200, headers: { "content-type": "application/json" } });
    }
    misses.push(key.slice(0, 160));
    return new Response(JSON.stringify({ error: "not recorded" }), { status: 404, headers: { "content-type": "application/json" } });
  };
  return { fetchImpl: impl, misses };
}
