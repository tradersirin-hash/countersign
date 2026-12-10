// Network configuration: the devnet aliases (which test tokens are priced as which mainnet token) and the
// address book of the demo treasury. Mainnet uses no aliases: every mint is priced as itself.

export function devnetConfig(devnet) {
  const aliases = {};
  for (const t of Object.values(devnet.tokens || {})) {
    if (t.pricedAs) aliases[t.mint] = { pricedMint: t.pricedAs.mainnetMint, symbol: t.symbol, label: t.label };
  }
  const addressBook = {};
  if (devnet.vault) addressBook[devnet.vault] = "Treasury vault";
  if (devnet.payees?.designStudio) addressBook[devnet.payees.designStudio] = "Design studio";
  if (devnet.members) {
    addressBook[devnet.members.proposer] = "Proposer";
    addressBook[devnet.members.signer] = "Signer";
    addressBook[devnet.members.countersign] = "Countersign";
  }
  return { aliases, addressBook };
}
