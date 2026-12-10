// Address poisoning: an attacker plants an address that shares the first and last characters of one you
// already pay, hoping someone copies it from history. Wallets shorten addresses to "AbCd…WxYz", so a match
// on 4 + 4 characters looks identical on screen.

import { b58decode, b58encode } from "./b58.js";

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** True when two different addresses share their first `head` and last `tail` characters. */
export function looksAlike(a, b, head = 4, tail = 4) {
  if (!a || !b || a === b) return false;
  return a.slice(0, head) === b.slice(0, head) && a.slice(-tail) === b.slice(-tail);
}

/** A different valid 32-byte address with the same first and last 4 characters (for the devnet demo). */
export function craftLookalike(address, random = Math.random) {
  for (let i = 0; i < 1000; i++) {
    const chars = [...address];
    for (let j = 4; j < chars.length - 4; j++) chars[j] = ALPHABET[Math.floor(random() * 58)];
    const candidate = chars.join("");
    if (candidate === address) continue;
    try {
      const bytes = b58decode(candidate);
      if (bytes.length === 32 && b58encode(bytes) === candidate) return candidate;
    } catch {
      /* try again */
    }
  }
  throw new Error("Could not craft a look-alike address");
}

export function short(address) {
  return address ? `${address.slice(0, 4)}…${address.slice(-4)}` : "";
}
