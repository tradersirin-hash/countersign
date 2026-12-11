// Effects read from the instructions when the simulation fails.
import { test } from "node:test";
import assert from "node:assert/strict";
import { effectsFromActions } from "../src/analyze.js";

const VAULT = "BhkfHKbN5Bvhhcq7knUXEyDqvthJ9VughVm5jZ8PARjg";
const TEMP = "6mrgxyfu933kEnfBRpwkE2Snin5ymN9soQKNeSn1AqC1";
const PAYEE = "EV7rNzDFHCA4eiYc1gF1L9aqdHMMRFBwKtthcBdYM5nx";

test("SOL wrapped in the vault's own token account for a swap is not a payment", () => {
  const fx = effectsFromActions(
    [
      { type: "solTransfer", from: VAULT, to: TEMP, lamports: "4760000000000" },
      { type: "syncNative", account: TEMP },
      { type: "unknownProgram", program: "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4" },
      { type: "closeTokenAccount", account: TEMP, destination: VAULT, authority: VAULT },
    ],
    VAULT,
  );
  assert.equal(fx.recipients.length, 0);
  assert.equal(fx.wraps.length, 1);
  assert.deepEqual(fx.out, [{ asset: "SOL", raw: "4760000000000", decimals: 9 }], "still counted as leaving the SOL balance");
});

test("a plain SOL transfer, or one closed to someone else, stays a payment", () => {
  const plain = effectsFromActions([{ type: "solTransfer", from: VAULT, to: PAYEE, lamports: "1000000000" }], VAULT);
  assert.deepEqual(plain.recipients.map((r) => r.owner), [PAYEE]);
  assert.equal(plain.wraps.length, 0);

  const elsewhere = effectsFromActions(
    [
      { type: "solTransfer", from: VAULT, to: TEMP, lamports: "1000000000" },
      { type: "syncNative", account: TEMP },
      { type: "closeTokenAccount", account: TEMP, destination: PAYEE, authority: PAYEE },
    ],
    VAULT,
  );
  assert.deepEqual(elsewhere.recipients.map((r) => r.owner), [TEMP]);
  assert.equal(elsewhere.wraps.length, 0);
});
