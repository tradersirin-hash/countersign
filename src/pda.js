// Program-derived addresses without an SDK: SHA-256 through WebCrypto and an Ed25519 on-curve test with BigInt.
// A PDA is sha256(seeds || bump || programId || "ProgramDerivedAddress") for the highest bump whose result is
// NOT a valid Ed25519 point, so no private key can exist for it.

import { b58decode, b58encode } from "./b58.js";
import { concat, utf8Encode } from "./bytes.js";

const P = 2n ** 255n - 19n;
// d = -121665 / 121666 mod p
const D = mod(-121665n * modInverse(121666n, P), P);
const HALF = (P - 1n) / 2n;

function mod(a, m) {
  const r = a % m;
  return r >= 0n ? r : r + m;
}

function modPow(base, exp, m) {
  let result = 1n;
  let b = mod(base, m);
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % m;
    b = (b * b) % m;
    e >>= 1n;
  }
  return result;
}

function modInverse(a, m) {
  return modPow(a, m - 2n, m);
}

/** True when 32 bytes decode to a point on the Ed25519 curve (the same test Solana runs for PDAs). */
export function isOnCurve(bytes) {
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(i === 31 ? bytes[i] & 0x7f : bytes[i]);
  y = mod(y, P);
  const y2 = (y * y) % P;
  const u = mod(y2 - 1n, P);
  const v = mod(D * y2 + 1n, P);
  if (u === 0n) return true;
  // x^2 = u/v has a solution exactly when u/v is a square mod p, and Legendre(u/v) = Legendre(u*v).
  // The Jacobi symbol computes it with a gcd-like loop, many times faster than Euler's criterion.
  return jacobi((u * v) % P, P) === 1;
}

/** Jacobi symbol (a/n) for odd n > 0; equals the Legendre symbol when n is prime. */
export function jacobi(a, n) {
  let x = mod(a, n);
  let y = n;
  let t = 1;
  while (x !== 0n) {
    while ((x & 1n) === 0n) {
      x >>= 1n;
      const r = y & 7n;
      if (r === 3n || r === 5n) t = -t;
    }
    [x, y] = [y, x];
    if ((x & 3n) === 3n && (y & 3n) === 3n) t = -t;
    x %= y;
  }
  return y === 1n ? t : 0;
}

/** Euler's criterion, kept for the tests that check jacobi() against it. */
export function eulerIsSquare(a) {
  return modPow(mod(a, P), HALF, P) === 1n;
}

export async function sha256(bytes) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

function seedBytes(seed) {
  if (typeof seed === "string") return utf8Encode(seed);
  return seed;
}

const PDA_MARKER = utf8Encode("ProgramDerivedAddress");

export async function createProgramAddress(seeds, programId) {
  const hash = await sha256(concat([...seeds.map(seedBytes), b58decode(programId), PDA_MARKER]));
  if (isOnCurve(hash)) return null;
  return b58encode(hash);
}

/** [address, bump] for the first bump (255 down) that gives an off-curve address. */
export async function findProgramAddress(seeds, programId) {
  for (let bump = 255; bump >= 0; bump--) {
    const addr = await createProgramAddress([...seeds, Uint8Array.of(bump)], programId);
    if (addr) return [addr, bump];
  }
  throw new Error("No viable bump seed");
}

export async function createWithSeed(base, seed, owner) {
  return b58encode(await sha256(concat([b58decode(base), utf8Encode(seed), b58decode(owner)])));
}

export function u64le(n) {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, BigInt(n), true);
  return b;
}
