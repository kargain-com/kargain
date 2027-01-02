# Earlier decisions

The numbered records in this folder start in October 2026. Many decisions were made before that. Most are in [SPEC](../contracts/SPEC.md), [design-spec](../design-spec.md) or [KIP-1](https://github.com/kargain-com/kips/blob/master/kip-0001.md). For some, the rule is visible in the code but the reason was never published.

This page does two things. [Section 1](#1-decisions-recorded-here) records the decisions whose reason has no other public home. [Section 2](#2-where-other-settled-questions-are-answered) says where other settled questions are answered.

It is not a second specification. For behaviour, SPEC and the code are authoritative. If this page disagrees with them, correct this page.

## How to use it

1. **Search before you propose.** Look here, in the ADR index, in SPEC (including [Accepted risks](../contracts/SPEC.md#accepted-risks-audit--design) and [Named divergences](../contracts/SPEC.md#1314-named-divergences)), in design-spec, in KIP-1, and in open and closed issues.
2. **State what you found.** Every issue and ADR has a line "Decided earlier": the decision, its source and its date. If you found none, write "none found" and list where you searched. Finding no ADR does not mean there is no decision.
3. **Reopen only with a new fact.** A decision can change. Show what changed since it was made, with `file:line` or a measurement. Work in a [pause class](../../AGENTS.md#pause-classes-adr-first) then needs an ADR.
4. **Keep one home.** When SPEC or an ADR takes over an entry from section 1, replace the entry with a row in section 2 in the same change.

## 1. Decisions recorded here

Each entry was compared with the code or the tracked documents on 2 January 2027. The date in an entry is the date of the decision, where one is recorded.

### Protocol

#### PD-01. An action has the same effect on every network

A protocol rule does not change because the network is EVM or Solana. If one network cannot perform an action, the protocol uses an action that both can perform. A different *mechanism* is still allowed when SPEC names it and the invariant holds ([§13.14](../contracts/SPEC.md#1314-named-divergences)). Two applications are decided and not yet in the code: no network burns a passport copy that leaves it ([#177](https://github.com/kargain-com/kargain/issues/177)), and the Kar Pro pass is never burned ([#184](https://github.com/kargain-com/kargain/issues/184)).

*Not chosen:* keep the burn on EVM and name the difference. It needs no deployment, but the passport contract is immutable, so after mainnet the difference would be permanent.

*Decided:* 26 December 2026; confirmed 29 December 2026.

#### PD-02. Nobody creates a passport on a user's behalf

Creation is open to anyone on every network, and the user's own wallet signs and pays for it.

*Not chosen:* a server that creates passports for users. It would be custody and a permissioned backend. Creation by the program authority only, as Solana had at first, would have let the project decide who may bring a vehicle to that network.

*Decided:* 26 September 2026. Rule: SPEC I.2, function reference.

#### PD-03. Each network governs its own parameters

There is no shared contract or network that writes parameters to the others. The economic weight is stated once, in ETH ([§13.10](../contracts/SPEC.md#1310-protocol-parameter-model-three-tiers)), and each network's own governance applies the derived amount.

*Not chosen:* a parameter hub. Most governed values are local to one network anyway. If the hub writes, the same state has two owners. If it only proposes, each network still has to act, so nothing is saved.

*Look again when:* there are five or more commercial networks and different parameters have caused recorded harm.

#### PD-04. The platform fee has no setter

The fee rate is set when a sale contract is initialized, and each lot keeps the rate it was opened with.

*Not chosen:* a governed setter. It adds a power without a proven need.

### Sales

#### PD-05. A fixed-price sale has no holding period

Payment and passport change hands at once, as in a private sale where payment happens on delivery. The protocol offers no remedy afterwards, and the buyer is told so before paying (design-spec, "R1 disclosure"). Protection after the sale is a property of auctions.

*Decided:* 29 July 2026.

#### PD-06. Auction protection starts at settlement, not at receipt

The hold on the payment starts when the auction is settled. The buyer can end it early by confirming receipt.

*Not chosen:* start it when the buyer confirms receipt. A buyer who never confirms would have no protection at all. Silence must not remove protection.

*Decided:* July 2026. Code: `contracts/lib/AscendingHoldLib.sol`.

#### PD-07. Only an active Kar Pro runs an auction

The one who runs the sale, a direct seller or an agent, must be an active Kar Pro. Bidders need no admission, because a bid carries the full amount.

*Not chosen:* let anyone open an auction against a seller bond. Taking the bond for a vehicle that was not delivered needs someone to decide that fact, which is a new power that can be abused.

*Decided:* 11 July 2026. Code: `NotActiveVerifier` in `contracts/AscendingConsignment.sol`.

#### PD-08. Auction extensions have no total limit

A late bid extends the auction every time. The minimum increment is a percentage, so repeated extension becomes expensive.

*Decided:* 11 July 2026. Code: `_applyExtension` in `contracts/AscendingConsignment.sol`.

#### PD-09. The recall cooldown cannot be changed by governance

It is the owner's remedy against an agent who does not sell. A remedy whose length a third party can change is not a remedy.

*Decided:* 29 July 2026. Code: `RECALL_COOLDOWN` in `contracts/lib/Recall.sol`.

#### PD-10. Challenge bonds are paid in the native coin only

A buyer who paid in a token also needs the native coin to open a challenge. This is a known and accepted cost. Rule: [§13.11](../contracts/SPEC.md#1311-money-vocabulary).

*Not chosen:* keep an unused token path in the challenge library in case it is needed.

### Professionals

#### PD-11. Leaving Kar Pro is not tied to disputes, and stake is not taken after a lost one

A stake unlocks by time alone. The unbonding period equals the dispute window by convention only (`contracts/KarProStaking.sol`). The design leaves room for taking stake after a dispute, but this is not scheduled and needs a product decision first.

### Bridge

#### PD-12. The bridge stays on LayerZero, behind an adapter

The main risk is in configuration and in the choice of verifiers, and [§7.6](../contracts/SPEC.md#76-layerzero-security-configuration-normative) governs both. Another provider would not remove that risk. The rest of the code does not depend on the provider, so it can be replaced at the adapter. Chainlink CCIP is the documented fallback.

*Decided:* 20 July 2026.

#### PD-13. The star has two reasons, not one

The first is the loss of the metadata address between spokes ([§7.1](../contracts/SPEC.md#71-design-decisions)). It applied to a retired contract. The second is security: every pathway into a network can unlock the passports that are locked there ([ADR 0003](./0003-bridge-star-trust-resets.md)). A proposal for direct pathways has to answer both. [#177](https://github.com/kargain-com/kargain/issues/177) does this work; until it is decided, the star applies.

### Solana

#### PD-14. Time belongs to the test runtime, not to the program

No program keeps an instruction that moves a deadline. The three that remain, `ForceAuctionEndsAt`, `ForceHoldClock` and `ForceRecallRequestedAt`, will always refuse with `HarnessInstructionRetired`. Tests move the clock of the runtime instead. The removal is part of [#184](https://github.com/kargain-com/kargain/issues/184).

*Not chosen:* a build flag that leaves them out of the deployed program. The tests would then prove a program that no network runs.

*Decided:* 22 September 2026.

#### PD-15. Wire formats have one direction of truth

Instruction formats come from the Rust programs: they are emitted into committed manifests (`svm/crates/kargain-ix-wire`), and TypeScript reads those. Events go the other way: the Solidity ABIs are the source, because the EVM contracts define the events both networks share. The two directions differ on purpose.

*Not chosen:* parse the Rust source from TypeScript. That is a second, hand-written model of the same format, and its tests would compare the encoder with itself.

*Decided:* 12 September 2026.

#### PD-16. A Solana wallet both signs and sends

The product uses `solana:signAndSendTransaction` only ([ADR 0006](./0006-svm-client-kit-wallet-standard.md)). A wallet without it gets a named refusal.

*Not chosen:* fall back to `solana:signTransaction` and send the transaction ourselves. That puts two mechanisms side by side and gives sending a second owner.

*Decided:* 12 September 2026.

### Identity and messages

#### PD-17. A Nostr identity for a Solana wallet has fixed limits

[#185](https://github.com/kargain-com/kargain/issues/185) designs it. These limits are already set:
- it does not imitate the EVM `personal_sign`;
- the public link between wallet and key does not assume an Ethereum address;
- one wallet has one key, and EVM and Solana identities are never merged.

*Decided:* 14 September 2026.

#### PD-18. The messaging switch stays in the Nostr profile event

`messagesEnabled` is part of the attested profile (kind 0).

*Not chosen:* a separate event for it. It would be just as well protected, but reading it would need a second way to resolve an identity, and there must be only one.

*Decided:* 3 August 2026.

## 2. Where other settled questions are answered

| Question | Answer | Source |
|---|---|---|
| Is there a DAO or token voting? | No. Whoever disagrees can fork | [KIP-1 §2](https://github.com/kargain-com/kips/blob/master/kip-0001.md) |
| Does Kargain issue a token? | No. Stake and bonds use the native coin | [SPEC §13.11](../contracts/SPEC.md#1311-money-vocabulary) |
| Can Kargain recover an account? | No. The user holds the only key | KIP-1 §2 |
| Can the fee or forfeit recipient be changed? | No, by design. Change the signers of the recipient account instead | [SPEC §13.9](../contracts/SPEC.md#139-key-roles-and-the-treasury) |
| Is Solana only a bridge endpoint? | No. It runs the full protocol | [ADR 0004](./0004-solana-full-protocol-parity.md) |
| Do the EVM contracts have to change to work with Solana? | No. PD-01 changes them for one uniform rule, not to repair a fault | [SPEC §13.2](../contracts/SPEC.md#132-why-the-deployed-evm-stack-needs-no-change-for-interop) |
| Does verification travel with a passport? | No. It resets on every crossing | [ADR 0003](./0003-bridge-star-trust-resets.md) |
| Can a passport be sold while its verification is challenged? | A fixed-price offer that is already open, yes. A new one, no | [SPEC I.2](../contracts/SPEC.md#i2-karpassport-1100-rc1) |
| When can a challenge be judged? | Only before its window ends. After that anyone can conclude it | [SPEC I.2](../contracts/SPEC.md#i2-karpassport-1100-rc1) |
| Does the judge receive the bond? | Never | [SPEC I.8](../contracts/SPEC.md#dispute-deposit-economics) |
| Can a token without a price feed be used for a fiat price? | No, and no price is ever assumed | SPEC I.5, "FixedPrice payment-token feed" |
| Is there a USD price for SOL on Solana? | Not today (SPEC D-29). Fiat prices on Solana are decided and being designed | [#201](https://github.com/kargain-com/kargain/issues/201) |
| How is the location of a passport known? | By pairing departures with arrivals. Clocks of two networks are never compared | [SPEC §12.8](../contracts/SPEC.md#128-records-are-chain-sharded-globally-aggregated) |
| Can the Nostr key be rotated? | No. A leak exposes public activity only | design-spec §4.11, "Closed model" |
| Who pays for messages? | Never Kargain | [SPEC §7.7](../contracts/SPEC.md#77-messaging-fee-payer-normative) |
| Who pays for storage, and where are files kept? | The user pays; files are on Arweave | [ADR 0017](./0017-storage-arweave-turbo.md) |
| Which RPC providers does the indexer use on testnet? | Public ones without a key | [ADR 0025](./0025-commercial-rpc-layer.md) |
| Is there an archive of chain history? | No. The design was withdrawn | [ADR 0025](./0025-commercial-rpc-layer.md) |
| Can the raw Solana data be dropped and read again? | It is never dropped | [ADR 0005](./0005-svm-raw-never-dropped.md) |
| When are the pause and upgrade rights decided? | During mainnet preparation. Until then they stay as they are | [#187](https://github.com/kargain-com/kargain/issues/187) |
| Which product ideas were dropped from the queue? | See the list, for example account abstraction, atomic swaps and an SDK | [#25](https://github.com/kargain-com/kargain/issues/25) |
