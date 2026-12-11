import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  PERMISSION,
  decodeSquadsInstruction,
  multisigPda,
  proposalPda,
  transactionMessageBytes,
  transactionPda,
  vaultPda,
  vaultTransactionCreateInstruction,
  voteInstruction,
} from "../src/squads.js";
import { decodeInstruction, systemTransfer, tokenApprove, transferChecked } from "../src/programs.js";
import { voteMemo } from "../src/brief.js";

const devnet = JSON.parse(readFileSync(new URL("./fixtures/devnet-replay.json", import.meta.url))).devnet;

test("PDAs match the demo treasury created on devnet", async () => {
  assert.equal((await multisigPda(devnet.createKey))[0], devnet.multisig);
  assert.equal((await vaultPda(devnet.multisig, 0))[0], devnet.vault);
});

test("a vault transaction create instruction carries the proposer's memo", async () => {
  const [transaction] = await transactionPda(devnet.multisig, 42);
  const ix = await vaultTransactionCreateInstruction({
    multisig: devnet.multisig,
    transaction,
    creator: devnet.members.proposer,
    rentPayer: devnet.members.proposer,
    vaultIndex: 0,
    ephemeralSigners: 0,
    message: transactionMessageBytes([systemTransfer(devnet.vault, devnet.payees.designStudio, 1000)], devnet.vault),
    memo: "Pay design invoice #42: 2,000 USDC",
  });
  const d = await decodeSquadsInstruction(ix.data);
  assert.equal(d.name, "vault_transaction_create");
  assert.equal(d.memo, "Pay design invoice #42: 2,000 USDC");
});

test("vote instructions: the member signs, the proposal is writable, the memo fits", async () => {
  const [proposal] = await proposalPda(devnet.multisig, 4);
  const memo = voteMemo({
    decision: "reject",
    report: { index: 4 },
    checks: [{ status: "fail", action: "reject", text: "memo says 2,000 USDC; the transaction moves 20,000 (10×)".repeat(4) }],
    url: `https://countersign.tradersirin.workers.dev/p/devnet/${devnet.multisig}/4`,
  });
  assert.ok(new TextEncoder().encode(memo).length <= 200);
  assert.ok(memo.endsWith(`/p/devnet/${devnet.multisig}/4`));
  const ix = await voteInstruction({ vote: "reject", multisig: devnet.multisig, member: devnet.members.countersign, proposal, memo });
  assert.deepEqual(ix.keys.map((k) => [k.pubkey, k.isSigner, k.isWritable]), [
    [devnet.multisig, false, false],
    [devnet.members.countersign, true, true],
    [proposal, false, true],
  ]);
  assert.equal((await decodeSquadsInstruction(ix.data)).name, "proposal_reject");
});

const asDecoded = (ix) => ({ programId: ix.programId, accounts: ix.keys.map((k) => k.pubkey), data: ix.data });

test("instruction decoder names transfers and spending approvals", async () => {
  const usdc = devnet.tokens.tusdc;
  const t = await decodeInstruction(asDecoded(transferChecked(usdc.vaultAccount, usdc.mint, devnet.payees.designStudio, devnet.vault, 5n, 6)));
  assert.equal(t.type, "tokenTransfer");
  const a = await decodeInstruction(asDecoded(tokenApprove(usdc.vaultAccount, devnet.payees.unknownDelegate, devnet.vault, 2n ** 64n - 1n)));
  assert.equal(a.type, "tokenApprove");
  assert.ok(a.power, "a spending approval is a change of control");
  assert.equal(PERMISSION.Vote, 2);
});
