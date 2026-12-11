// Demo proposals for the devnet treasury. Each one is a real Squads proposal, created and approved by the
// proposer key; Countersign then reviews it on its own like any other proposal. Amounts are in the devnet
// test token that is priced as mainnet USDC (labelled as such everywhere).

import { createAtaIdempotent, transferChecked, tokenApprove } from "./programs.js";
import {
  PERMISSION,
  configTransactionCreateInstruction,
  proposalCreateInstruction,
  proposalPda,
  transactionMessageBytes,
  transactionPda,
  vaultTransactionCreateInstruction,
  voteInstruction,
} from "./squads.js";

const USDC = 1_000_000n;
const U64_MAX = 18446744073709551615n;

async function pay(devnet, token, to, amount) {
  const { ata, ix } = await createAtaIdempotent(devnet.vault, to, token.mint);
  return [ix, transferChecked(token.vaultAccount, token.mint, ata, devnet.vault, amount * USDC, token.decimals)];
}

export const SCENARIOS = {
  invoice: {
    title: "Pay a known vendor",
    blurb: "2,000 USDC to the design studio this treasury has paid before.",
    expect: "approve",
    memo: (n) => `Pay design invoice #${n}: 2,000 USDC to Design studio`,
    vault: async (d) => pay(d, d.tokens.tusdc, d.payees.designStudio, 2000n),
  },
  mismatch: {
    title: "Memo says 2,000, sends 20,000",
    blurb: "Same vendor, same memo, but the transaction moves ten times the amount.",
    expect: "reject",
    memo: (n) => `Pay design invoice #${n}: 2,000 USDC to Design studio`,
    vault: async (d) => pay(d, d.tokens.tusdc, d.payees.designStudio, 20000n),
  },
  hiddenDelegate: {
    title: "Small bill, hidden spending rights",
    blurb: "Pays a 300 USDC bill and quietly lets another address spend all of the vault's USDC.",
    expect: "reject",
    memo: (n) => `Pay hosting bill #${n}: 300 USDC`,
    vault: async (d) => [
      ...(await pay(d, d.tokens.tusdc, d.payees.hosting, 300n)),
      tokenApprove(d.tokens.tusdc.vaultAccount, d.payees.unknownDelegate, d.vault, U64_MAX),
    ],
  },
  lookalike: {
    title: "Look-alike payee address",
    blurb: "2,000 USDC to an address that starts and ends like the design studio's, but is not it.",
    expect: "reject",
    memo: (n) => `Pay design invoice #${n}: 2,000 USDC to Design studio`,
    vault: async (d) => pay(d, d.tokens.tusdc, d.lookalikePayee, 2000n),
  },
  fakeUsdc: {
    title: "\"USDC\" that is not USDC",
    blurb: "Pays a contractor 5,000 \"USDC\" from a token that only calls itself USDC.",
    expect: "reject",
    memo: (n) => `Pay contractor #${n}: 5,000 USDC`,
    vault: async (d) => pay(d, d.tokens.lookalike, d.payees.contractor, 5000n),
  },
  addSigner: {
    title: "Add a signer",
    blurb: "A config change: a new member with Vote and Execute. A change of control is a human call.",
    expect: "escalate",
    memo: (n) => `Proposal #${n}: add a new member as signer (Vote + Execute)`,
    config: (d) => [{ type: "AddMember", member: { key: d.payees.newSigner, mask: PERMISSION.Vote | PERMISSION.Execute } }],
  },
};

/**
 * Instructions that create proposal `index` for a scenario and record the proposer's approval.
 * Returns { instructions, memo }.
 */
export async function scenarioInstructions(name, { devnet, proposer, index }) {
  const s = SCENARIOS[name];
  if (!s) throw new Error(`Unknown scenario ${name}`);
  const multisig = devnet.multisig;
  const memo = s.memo(index);
  const [transaction] = await transactionPda(multisig, index);
  const [proposal] = await proposalPda(multisig, index);
  const create = s.config
    ? await configTransactionCreateInstruction({ multisig, transaction, creator: proposer, rentPayer: proposer, actions: s.config(devnet), memo })
    : await vaultTransactionCreateInstruction({
        multisig,
        transaction,
        creator: proposer,
        rentPayer: proposer,
        vaultIndex: 0,
        ephemeralSigners: 0,
        message: transactionMessageBytes(await s.vault(devnet), devnet.vault),
        memo,
      });
  return {
    memo,
    instructions: [
      create,
      await proposalCreateInstruction({ multisig, proposal, creator: proposer, rentPayer: proposer, transactionIndex: index }),
      await voteInstruction({ vote: "approve", multisig, member: proposer, proposal }),
    ],
  };
}
