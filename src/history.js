// Treasury and payment history read from Solana RPC: the fallback when the Coingecko wallet endpoints are
// not available (devnet, or a Demo/keyless key), and the only source for native SOL payments, which the
// Coingecko transfers endpoint does not cover yet.

const SOL = "SOL";

/**
 * Outgoing payments of a vault in its recent transactions.
 * Returns { payments: [{ to, asset, raw, decimals, signature, time }], scanned, oldest }.
 */
export async function vaultPayments(rpc, vault, { limit = 25 } = {}) {
  const sigs = (await rpc.signatures(vault, { limit })) || [];
  const ok = sigs.filter((s) => !s.err);
  const txs = ok.length
    ? await rpc.batch(ok.map((s) => ["getTransaction", [s.signature, { commitment: "confirmed", encoding: "json", maxSupportedTransactionVersion: 0 }]]))
    : [];
  const payments = [];
  txs.forEach((tx, i) => {
    if (!tx?.meta) return;
    const signature = ok[i].signature;
    const time = tx.blockTime ? tx.blockTime * 1000 : null;
    const keys = [...tx.transaction.message.accountKeys, ...(tx.meta.loadedAddresses?.writable || []), ...(tx.meta.loadedAddresses?.readonly || [])];
    // tokens: the vault's balance of a mint went down, someone else's went up
    const pre = new Map((tx.meta.preTokenBalances || []).map((b) => [b.accountIndex, b]));
    const post = new Map((tx.meta.postTokenBalances || []).map((b) => [b.accountIndex, b]));
    const idx = new Set([...pre.keys(), ...post.keys()]);
    const delta = (i2) => BigInt(post.get(i2)?.uiTokenAmount?.amount || 0) - BigInt(pre.get(i2)?.uiTokenAmount?.amount || 0);
    const vaultOut = new Map();
    for (const i2 of idx) {
      const b = post.get(i2) || pre.get(i2);
      if (b.owner === vault && delta(i2) < 0n) vaultOut.set(b.mint, b.uiTokenAmount.decimals);
    }
    for (const i2 of idx) {
      const b = post.get(i2) || pre.get(i2);
      if (b.owner !== vault && vaultOut.has(b.mint) && delta(i2) > 0n) {
        payments.push({ to: b.owner, asset: b.mint, raw: delta(i2).toString(), decimals: b.uiTokenAmount.decimals, signature, time });
      }
    }
    // native SOL: the vault lost lamports, a system account (not a token account) gained them
    const vi = keys.indexOf(vault);
    if (vi >= 0 && tx.meta.postBalances[vi] < tx.meta.preBalances[vi]) {
      keys.forEach((k, j) => {
        if (k === vault || j === 0 || idx.has(j)) return;
        const d = tx.meta.postBalances[j] - tx.meta.preBalances[j];
        if (d > 0 && tx.meta.preBalances[j] > 0) payments.push({ to: k, asset: SOL, raw: String(d), decimals: 9, signature, time });
      });
    }
  });
  return { payments, scanned: ok.length, oldest: ok.length ? (ok[ok.length - 1].blockTime || 0) * 1000 : null };
}

/** SOL and token balances of a wallet: [{ asset, raw, decimals }] (zero balances dropped). */
export async function walletHoldings(rpc, owner) {
  const [bal, t1, t2] = await rpc.batch([
    ["getBalance", [owner, { commitment: "confirmed" }]],
    ["getTokenAccountsByOwner", [owner, { programId: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" }, { encoding: "jsonParsed", commitment: "confirmed" }]],
    ["getTokenAccountsByOwner", [owner, { programId: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb" }, { encoding: "jsonParsed", commitment: "confirmed" }]],
  ]);
  const out = [];
  if (bal?.value) out.push({ asset: SOL, raw: String(bal.value), decimals: 9 });
  const byMint = new Map();
  for (const a of [...(t1?.value || []), ...(t2?.value || [])]) {
    const info = a.account?.data?.parsed?.info;
    if (!info || info.tokenAmount?.amount === "0") continue;
    const prev = byMint.get(info.mint);
    const raw = BigInt(info.tokenAmount.amount) + (prev ? BigInt(prev.raw) : 0n);
    byMint.set(info.mint, { asset: info.mint, raw: raw.toString(), decimals: info.tokenAmount.decimals });
  }
  return [...out, ...byMint.values()];
}
