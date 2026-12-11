import { test } from "node:test";
import assert from "node:assert/strict";
import { b58decode, b58encode, parseAddress } from "../src/b58.js";
import { eulerIsSquare, findProgramAddress, isOnCurve, jacobi } from "../src/pda.js";
import { craftLookalike, looksAlike } from "../src/lookalike.js";
import { Reader, Writer } from "../src/bytes.js";

test("base58 round trip", () => {
  for (let i = 0; i < 200; i++) {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    if (i % 7 === 0) bytes[0] = 0;
    assert.deepEqual(b58decode(b58encode(bytes)), bytes);
  }
  assert.equal(parseAddress("not an address"), null);
  assert.ok(parseAddress("SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf"));
});

test("Jacobi symbol agrees with Euler's criterion", () => {
  const p = 2n ** 255n - 19n;
  for (let i = 0; i < 300; i++) {
    const a = BigInt("0x" + Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex")) % p;
    if (a === 0n) continue;
    assert.equal(jacobi(a, p) === 1, eulerIsSquare(a), `disagree for ${a}`);
  }
});

test("on-curve test: real public keys are on the curve, program addresses are not", async () => {
  for (let i = 0; i < 20; i++) {
    const { publicKey } = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
    const raw = new Uint8Array(await crypto.subtle.exportKey("raw", publicKey));
    assert.equal(isOnCurve(raw), true);
  }
  const [pda] = await findProgramAddress([new TextEncoder().encode("multisig"), new TextEncoder().encode("program_config")], "SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf");
  assert.equal(isOnCurve(b58decode(pda)), false);
});

test("look-alike addresses keep the first and last 4 characters but differ", () => {
  const real = "EV7rNzDFHCA4eiYc1gF1L9aqdHMMRFBwKtthcBdYM5nx";
  for (let i = 0; i < 25; i++) {
    const fake = craftLookalike(real);
    assert.notEqual(fake, real);
    assert.ok(parseAddress(fake), "a valid 32-byte address");
    assert.equal(looksAlike(real, fake), true);
  }
  assert.equal(looksAlike(real, real), false);
  assert.equal(looksAlike(real, "95FDKFYXDFTvdJHPjwi8KuDvT6ygWkTLCU4q6CHGsXob"), false);
});

test("byte reader and writer round trip", () => {
  const w = new Writer();
  w.u8(7);
  w.u16(65000);
  w.u32(4000000000);
  w.u64(18446744073709551615n);
  const r = new Reader(w.bytes());
  assert.equal(r.u8(), 7);
  assert.equal(r.u16(), 65000);
  assert.equal(r.u32(), 4000000000);
  assert.equal(r.u64(), 18446744073709551615n);
});
