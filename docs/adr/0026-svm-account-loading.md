# 0026 — One owner loads Solana program accounts; a purchase carries a spending limit

## Context

Six commercial Solana programs hold state in derived accounts: `kar-passport`, `kar-gateway`, `kar-fixed-price`, `kar-ascending`, `kar-pro-staking`, and `kar-pro-pass`. Address laws already live in leaf crates (`kargain-passport-asset`, `kargain-config-pda`, `kargain-freeze-pda`, `kargain-encumbrance`). SPEC states how two foreign records are proven: the encumbrance answer ([SPEC §13.7](../contracts/SPEC.md#137-svm-may--encumbrance-normative)) and the verifier stake ([SPEC §13.7a](../contracts/SPEC.md#137a-verifier-stake-normative)). Loading needs one recorded owner so every instruction of every commercial program proves the same facts.

A purchase is priced by the seller, and commerce C3 lets that price move ([SPEC I.5](../contracts/SPEC.md#i5-commerce-modes)). The buyer therefore names the settlement asset and the highest amount they accept, in units of that asset. A dispute bond is not this case: on Solana the program charges its own config value ([SPEC I.5](../contracts/SPEC.md#i5-commerce-modes), verification challenge bond).

A bridge receive on Solana keeps its pinned compute budget of 139 638 units ([`lib/web3/bridge/lz-receive-gas.ts:160`](../../lib/web3/bridge/lz-receive-gas.ts)) and its packet reserve below 1 232 bytes ([SPEC §13.4](../contracts/SPEC.md#134-message-size)). The receive account list does not grow.

Program upgrades are in place under the same program id. Capacity is checked before send. Extension needs maintainer confirmation ([AGENTS.md](../../AGENTS.md)).

This ADR is required before product work in the pause classes for smart contracts, SVM programs, and money flow. The maintainer decided on 26 Dec 2026 that the later implementation lands harness, policy, and program changes in one PR, departing from the harness-first order in AGENTS.md.

## Decision

One leaf crate, `kargain-account-load`, loads every state account and creates every state account for the six commercial programs. A purchase carries the settlement asset and a spending limit. One maintainer operation upgrades all six programs.

Account order of existing instructions, record layouts, and events stay fixed. Instruction variants and error ordinals are appended only. A lot opened before the upgrade can be sold, withdrawn, and settled after it. No authority gains a new power. Protection and dispute clocks (D-37) stay unchanged.

### a. Loading

A caller cannot obtain a record without naming the program and the key (`token_id`, wallet, mint, or none). The owner checks the derived address, the owner program, and the discriminator, and returns three different answers: the record, nothing at this address, or a named refusal. Nothing is an answer only for the right address. An empty account, a system-owned account, or a foreign program’s account at another address is a named refusal, never “nothing”.

Decoded content that names a key (`token_id`, wallet, mint) must equal the key used to derive the address.

Foreign records keep their existing provers, and those provers are this same rule applied to another program: encumbrance answers by [SPEC §13.7](../contracts/SPEC.md#137-svm-may--encumbrance-normative), stakes by [SPEC §13.7a](../contracts/SPEC.md#137a-verifier-stake-normative), price updates by the admitted price program.

The proving parts named in the binding table are:

| Proof | What the owner requires |
|---|---|
| `load` | derived address, owner program, discriminator; decoded key equals the named key |
| `load-or-absent` | `load`, or nothing at that same derived address |
| `create` | creation owner (§c) at the derived address |
| `asset` | Metaplex Core asset whose key is `asset_pda(token_id)` under the passport program, live predicate as D-17 |
| `pass-asset` | Metaplex Core pass whose key is the pass PDA of the holder |
| `token` | token account owned by the token program of the admitted mint, mint equal to that mint, authority equal to the named wallet or PDA |
| `mint` | mint account whose owner is Token or Token-2022 (D-30) |
| `stake` | §13.7a |
| `answer` | §13.7 |
| `bind` | passport-binding record of this mode program |
| `pda` | derived address of a non-Borsh program account (freeze authority, custody authority, 1-byte escrow vault) |
| `price` | price-update account of the admitted price program |
| `signer` | required signature |
| `wallet` | account key equals the named wallet |
| `system` | System program id |
| `exec` | executable program whose key equals the bound program id |
| `foreign` | LayerZero / endpoint account whose key is the protocol PDA or the configured endpoint program |
| `none` | retired or refusing instruction; no state is loaded |

The binding table in §g is the norm the implementation is reviewed against. Every account of every instruction is proven, including accounts a handler reads only for liveness.

### b. Assets and tokens

The same owner binds a passport Core asset to its `token_id`, a pass Core asset to its holder, and a token account to the token program that owns the admitted mint, the mint, and the authority. SPEC D-30 admits Token and Token-2022, so the token program is the owner of that mint, not one constant.

A payout token account is reachable only when mint, token program, initialisation, freeze state, and authority all match. An escrow token account is bound to the mode escrow authority, the lot mint, and the mint’s token program. A pull or a payout invokes that same token program.

Claim-account initialisation uses the token program of the mint.

### c. Creation

State accounts of all six programs are created in one place. The creation owner derives the address, and when that address already holds lamports it first moves the balance out, signed by the address itself, then creates the account. The same sequence serves addresses that Metaplex Core creates. A Core asset, a passport state, a record, a hold, an escrow, an encumbrance answer, a stake, and a foreign passport arriving on Solana all go through this owner.

Lots opened before the upgrade keep their existing accounts. Creation applies to accounts the upgraded programs still create: a later bid, settle, claim, record, mint, or bridge arrival.

### d. Enforcement

A policy test fails when a commercial program decodes a state account outside `kargain-account-load`. The rule is registered in [`lib/architecture/chokepoints.ts`](../../lib/architecture/chokepoints.ts). The policy covers all six programs and takes the list of record types from [`svm/crates/kargain-ix-wire/state.manifest.json`](../../svm/crates/kargain-ix-wire/state.manifest.json). A new record is covered by adding it to that manifest.

The product-read census in that manifest today lists thirteen layouts. Before the policy is green, the implementation adds every program-owned record the six programs decode: payment-token records, settlement notes, claim records, passport records, gateway config, peer config, receive-types, staking config, pass config, and pass meta. Product decode of the existing thirteen layouts stays on [`lib/svm/decode-account-state.ts`](../../lib/svm/decode-account-state.ts).

Harness, policy, and implementation land in one later PR.

### e. Purchase

`FixedPriceIx::Buy` keeps ordinal 21 and refuses by the appended error `BuyRetired`. A new variant, appended after `SetGuardian` as ordinal 29, is `BuyWithLimit { token_id, settlement_asset, max_amount }`. `settlement_asset` is the lot’s settlement mint; native SOL is the all-zero key. `max_amount` is in units of that asset. One variant serves SOL and tokens, asset prices and USD prices.

The program compares `max_amount` with the amount it is about to charge, after any conversion from USD and before any transfer, and refuses `PurchaseLimitExceeded` when the charge is higher. A settlement asset that is not the lot’s asset refuses `WrongSettlementAsset`. Account order of the purchase stays the current `Buy` order.

The same rule holds on EVM. `buy` takes `tokenId`, the settlement asset, and the highest amount the buyer accepts, and refuses by the same names. A native purchase keeps its exact `msg.value` check (`WrongValue`). The present `buy(uint256)` is replaced, not kept beside the new one. This ADR records the EVM rule only. The contract changes together with the next EVM contract set, in one deployment. That unit does not hold back the Solana work.

| | SVM `BuyWithLimit` | EVM `buy` |
|---|---|---|
| Arguments | `token_id`, `settlement_asset`, `max_amount` | `tokenId`, settlement asset, highest accepted amount |
| Charge | lot price, or USD converted after the feed read | same |
| Native extra | `max_amount` is the limit | `msg.value` equals the charge (`WrongValue`), and the charge is at most the named limit |
| Token extra | pull equals the charge (D-30); `max_amount` is the limit | `msg.value` is zero; allowance and pull equal the charge; the charge is at most the named limit |
| Refusals, in order | `BuyRetired` on ordinal 21; pause; offered; `WrongSettlementAsset`; conversion / `StalePrice`; `PurchaseLimitExceeded`; then transfer | pause; offered; `WrongSettlementAsset`; conversion / stale feed; native `WrongValue` or token `msg.value` `WrongValue`; `PurchaseLimitExceeded`; then transfer |

The native exact-value check that remains on EVM is named in SPEC §13.14.

New error ordinals append after `InvalidReceiver = 144`: `BuyRetired`, `WrongSettlementAsset`, `PurchaseLimitExceeded`.

A dispute bond stays on its I.5 rule. Product screens later send the displayed charge as the spending limit.

### f. Upgrade

One maintainer operation upgrades all six programs, callee before caller:

1. `kar-pro-staking`
2. `kar-pro-pass`
3. `kar-passport`
4. `kar-gateway`
5. `kar-fixed-price`
6. `kar-ascending`

After each step: program id unchanged, binary identity of that program matches the shipping ELF, capacity still holds the artifact. On a failed step, roll back by re-upgrading the previous ELF of that program and of every program already upgraded in this operation, in reverse order. Immediately after the sixth step, `SetGuardian` moves the guardian of both sale programs to its own key.

`--no-auto-extend` stays. If a new artifact does not fit, extension is a separate maintainer-approved step at 125 % of that artifact.

Later auction instructions and later gateway receive changes add rows to the binding table and keep this owner, the receive account list, and the receive compute pin.

### g. Binding table

Instruction census from [`svm/crates/kargain-ix-wire/ix.manifest.json`](../../svm/crates/kargain-ix-wire/ix.manifest.json), compared with the distinct Borsh instruction names in the tables below:

| Program | Manifest | Binding table |
|---|---:|---:|
| kar-passport | 23 | 23 |
| kar-gateway | 8 | 8 |
| kar-pro-staking | 7 | 7 |
| kar-pro-pass | 3 | 3 |
| kar-fixed-price | 29 | 29 |
| kar-ascending | 34 | 34 |
| Total | 104 | 104 |

Indices are dense from 0. The new purchase variant becomes fixed-price ordinal 29 and census 105.

Gateway Anchor overlays `lz_receive`, `lz_receive_types_info`, and `lz_receive_types_v2` are extra rows. Production receive uses the 19-account list.

Keys: `none` means the config PDA of that program (no per-item key). `token_id` is the instruction or message key. Optional tails are marked.

#### kar-passport (23)

| Ix | Account | Key | Owner program | Proof |
|---|---|---|---|---|
| Initialize | config | none | this program after create | create |
| Initialize | authority | wallet | — | signer |
| Initialize | system | System | — | system |
| SetBridgeGateway | config | none | kar-passport | load |
| SetBridgeGateway | authority | config.authority | — | signer |
| MintPassport | config | none | kar-passport | load |
| MintPassport | asset | next token_id | mpl-core after create | asset + create |
| MintPassport | state | next token_id | kar-passport | create |
| MintPassport | payer | wallet | — | signer |
| MintPassport | owner | wallet | — | wallet |
| MintPassport | freeze | gateway freeze PDA | — | pda |
| MintPassport | gateway_config | gateway config | kar-gateway | load |
| MintPassport | core | mpl-core | — | exec |
| MintPassport | system | System | — | system |
| SetPassportUri | config | none | kar-passport | load |
| SetPassportUri | asset | token_id | mpl-core | asset |
| SetPassportUri | state | token_id | kar-passport | load |
| SetPassportUri | owner | wallet | — | signer |
| SetPassportUri | payer | wallet | — | signer |
| SetPassportUri | core | mpl-core | — | exec |
| SetPassportUri | system | System | — | system |
| May | config | none | kar-passport | load |
| May | asset | token_id | mpl-core | asset |
| May | challenge | token_id | kar-passport | load-or-absent |
| May | answer[i] | source prefix + token_id + intent | source program | answer |
| AppendRecord | config | none | kar-passport | load |
| AppendRecord | asset | token_id | mpl-core | asset |
| AppendRecord | state | token_id | kar-passport | load |
| AppendRecord | record | token_id + record_count | kar-passport | create |
| AppendRecord | author | wallet | — | signer |
| AppendRecord | payer | wallet | — | signer |
| AppendRecord | system | System | — | system |
| SetCustodyLock | config | none | kar-passport | load |
| SetCustodyLock | gateway | gateway config | kar-gateway | signer + load |
| SetCustodyLock | asset | token_id | mpl-core | asset |
| SetCustodyLock | state | token_id | kar-passport | load |
| SetCustodyLock | payer | wallet | — | signer |
| SetCustodyLock | freeze | gateway freeze PDA | — | pda + signer |
| SetCustodyLock | core | mpl-core | — | exec |
| SetCustodyLock | system | System | — | system |
| BridgeMint | config | none | kar-passport | load |
| BridgeMint | gateway | gateway config | kar-gateway | signer + load |
| BridgeMint | asset | token_id | mpl-core | asset + create |
| BridgeMint | state | token_id | kar-passport | load-or-absent / create |
| BridgeMint | payer | wallet | — | signer |
| BridgeMint | owner | `to` | — | wallet |
| BridgeMint | freeze | gateway freeze PDA | — | pda |
| BridgeMint | core | mpl-core | — | exec |
| BridgeMint | system | System | — | system |
| BridgeBurn | config | none | kar-passport | load |
| BridgeBurn | gateway | gateway config | kar-gateway | signer + load |
| BridgeBurn | asset | token_id | mpl-core | asset |
| BridgeBurn | state | token_id | kar-passport | load |
| BridgeBurn | payer | wallet | — | signer |
| BridgeBurn | owner | wallet | — | signer |
| BridgeBurn | freeze | gateway freeze PDA | — | pda + signer |
| BridgeBurn | core | mpl-core | — | exec |
| BridgeBurn | system | System | — | system |
| BridgeResetOnUnlock | config | none | kar-passport | load |
| BridgeResetOnUnlock | gateway | gateway config | kar-gateway | signer + load |
| BridgeResetOnUnlock | asset | token_id | mpl-core | asset |
| BridgeResetOnUnlock | state | token_id | kar-passport | load |
| BridgeResetOnUnlock | payer | wallet | — | signer |
| BridgeResetOnUnlock | freeze | gateway freeze PDA | — | pda + signer |
| BridgeResetOnUnlock | core | mpl-core | — | exec |
| BridgeResetOnUnlock | system | System | — | system |
| SetStakingProgram | config | none | kar-passport | load |
| SetStakingProgram | authority | config.authority | — | signer |
| VerifyPassport | config | none | kar-passport | load |
| VerifyPassport | asset | token_id | mpl-core | asset |
| VerifyPassport | state | token_id | kar-passport | load |
| VerifyPassport | stake | verifier wallet | staking program named in config | stake |
| VerifyPassport | verifier | wallet | — | signer |
| OpenChallenge | challenger | wallet | — | signer |
| OpenChallenge | config | none | kar-passport | load |
| OpenChallenge | asset | token_id | mpl-core | asset |
| OpenChallenge | state | token_id | kar-passport | load |
| OpenChallenge | challenge | token_id | kar-passport | load-or-absent / create |
| OpenChallenge | system | System | — | system |
| OpenChallenge | payer | wallet | — | signer |
| WithdrawChallenge | challenger | wallet | — | signer |
| WithdrawChallenge | config | none | kar-passport | load |
| WithdrawChallenge | asset | token_id | mpl-core | asset |
| WithdrawChallenge | state | token_id | kar-passport | load |
| WithdrawChallenge | challenge | token_id | kar-passport | load |
| WithdrawChallenge | record | token_id + record_count | kar-passport | create |
| WithdrawChallenge | system | System | — | system |
| WithdrawChallenge | payer | wallet | — | signer |
| JudgeChallenge | judge | wallet | — | signer |
| JudgeChallenge | config | none | kar-passport | load |
| JudgeChallenge | asset | token_id | mpl-core | asset |
| JudgeChallenge | state | token_id | kar-passport | load |
| JudgeChallenge | challenge | token_id | kar-passport | load |
| JudgeChallenge | bond_recipient | wallet | — | wallet |
| JudgeChallenge | stake | judge wallet | staking program named in config | stake |
| JudgeChallenge | staking_program | config.staking_program | — | exec |
| JudgeChallenge | payer | wallet | — | signer |
| ConcludeChallenge | config | none | kar-passport | load |
| ConcludeChallenge | asset | token_id | mpl-core | asset |
| ConcludeChallenge | state | token_id | kar-passport | load |
| ConcludeChallenge | challenge | token_id | kar-passport | load |
| ConcludeChallenge | bond_recipient | wallet | — | wallet |
| ConcludeChallenge | payer | wallet | — | signer |
| WithdrawClaim | recipient | wallet | — | signer |
| WithdrawClaim | claim | recipient + native mint | kar-passport | load |
| WithdrawClaim | system | System | — | system |
| SetDisputeDeposit | config | none | kar-passport | load |
| SetDisputeDeposit | authority | config.authority | — | signer |
| ReportDiscrepancy | config | none | kar-passport | load |
| ReportDiscrepancy | asset | token_id | mpl-core | asset |
| ReportDiscrepancy | state | token_id | kar-passport | load |
| ReportDiscrepancy | record | token_id + record_count | kar-passport | create |
| ReportDiscrepancy | reporter | wallet | — | signer |
| ReportDiscrepancy | payer | wallet | — | signer |
| ReportDiscrepancy | system | System | — | system |
| AppendAttestation | config | none | kar-passport | load |
| AppendAttestation | asset | token_id | mpl-core | asset |
| AppendAttestation | state | token_id | kar-passport | load |
| AppendAttestation | record | token_id + record_count | kar-passport | create |
| AppendAttestation | attester | wallet | — | signer |
| AppendAttestation | stake | attester wallet | staking program named in config | stake |
| AppendAttestation | payer | wallet | — | signer |
| AppendAttestation | system | System | — | system |
| TransferPassport | asset | token_id | mpl-core | asset |
| TransferPassport | state | token_id | kar-passport | load |
| TransferPassport | owner | wallet | — | signer |
| TransferPassport | new_owner | wallet | — | wallet |
| TransferPassport | payer | wallet | — | signer |
| TransferPassport | core | mpl-core | — | exec |
| TransferPassport | system | System | — | system |
| AddEncumbranceSource | config | none | kar-passport | load |
| AddEncumbranceSource | authority | config.authority | — | signer |
| AddEncumbranceSource | payer | wallet | — | signer |
| AddEncumbranceSource | system | System | — | system |
| RemoveEncumbranceSource | config | none | kar-passport | load |
| RemoveEncumbranceSource | authority | config.authority | — | signer |
| RemoveEncumbranceSource | payer | wallet | — | signer |
| RemoveEncumbranceSource | system | System | — | system |

#### kar-gateway (8 Borsh + 3 Anchor)

| Ix | Account | Key | Owner program | Proof |
|---|---|---|---|---|
| Initialize | config | none | this program after create | create |
| Initialize | authority | wallet | — | signer |
| Initialize | system | System | — | system |
| Send | gateway_config | none | kar-gateway | load |
| Send | owner | wallet | — | signer |
| Send | payer | wallet | — | signer |
| Send | passport_program | config.passport_program | — | exec |
| Send | passport_config | passport config | kar-passport | load |
| Send | asset | token_id | mpl-core | asset |
| Send | state | token_id | kar-passport | load |
| Send | freeze | gateway freeze PDA | — | pda |
| Send | core | mpl-core | — | exec |
| Send | system | System | — | system |
| Send | challenge | token_id | kar-passport | load-or-absent |
| Send | answer[i] | source prefix + token_id + LeaveChain | source program | answer |
| Send | peer_config (production) | remote eid | kar-gateway | load |
| Send | endpoint metas (production) | endpoint PDAs | endpoint | foreign |
| LzReceive mock | gateway_config | none | kar-gateway | load |
| LzReceive mock | payer | wallet | — | signer |
| LzReceive mock | endpoint_program | config.endpoint_program | — | exec |
| LzReceive mock | endpoint_config | endpoint | endpoint | foreign |
| LzReceive mock | clear_receipt | nonce | endpoint | foreign + create |
| LzReceive mock | system | System | — | system |
| LzReceive mock | passport_program | config.passport_program | — | exec |
| LzReceive mock | passport_config | passport config | kar-passport | load |
| LzReceive mock | asset | message token_id | mpl-core | asset |
| LzReceive mock | state | message token_id | kar-passport | load-or-absent |
| LzReceive mock | freeze | gateway freeze PDA | — | pda |
| LzReceive mock | core | mpl-core | — | exec |
| LzReceive mock | to | message recipient | — | wallet |
| LzReceive production | payer | wallet | — | signer |
| LzReceive production | gateway_config | none | kar-gateway | load |
| LzReceive production | system | System | — | system |
| LzReceive production | passport_program | config.passport_program | — | exec |
| LzReceive production | passport_config | passport config | kar-passport | load |
| LzReceive production | asset | message token_id | mpl-core | asset |
| LzReceive production | state | message token_id | kar-passport | load-or-absent |
| LzReceive production | freeze | gateway freeze PDA | — | pda |
| LzReceive production | core | mpl-core | — | exec |
| LzReceive production | to | message recipient | — | wallet |
| LzReceive production | clear_* (8) | endpoint PDAs | endpoint | foreign |
| LzReceive production | peer_config | src eid | kar-gateway | load |
| RecoverLockedHome | gateway_config | none | kar-gateway | load |
| RecoverLockedHome | authority | config.authority | — | signer |
| RecoverLockedHome | payer | wallet | — | signer |
| RecoverLockedHome | passport_program | config.passport_program | — | exec |
| RecoverLockedHome | passport_config | passport config | kar-passport | load |
| RecoverLockedHome | asset | token_id | mpl-core | asset |
| RecoverLockedHome | state | token_id | kar-passport | load |
| RecoverLockedHome | freeze | gateway freeze PDA | — | pda |
| RecoverLockedHome | core | mpl-core | — | exec |
| RecoverLockedHome | system | System | — | system |
| RecoverLockedHome | to | instruction `to` | — | wallet |
| LzReceiveTypes | gateway_config | none | kar-gateway | load |
| RegisterOApp | gateway_config | none | kar-gateway | load |
| RegisterOApp | authority_payer | config.authority | — | signer |
| RegisterOApp | endpoint_program | config.endpoint_program | — | exec |
| RegisterOApp | oapp_registry | OApp PDA | endpoint | foreign + create |
| RegisterOApp | system | System | — | system |
| RegisterOApp | event_authority | endpoint event PDA | endpoint | foreign |
| SetPeer | gateway_config | none | kar-gateway | load |
| SetPeer | authority | config.authority | — | signer |
| SetPeer | peer_config | remote eid | kar-gateway | load-or-absent / create |
| SetPeer | payer | wallet | — | signer |
| SetPeer | system | System | — | system |
| InitLzReceiveTypes | gateway_config | none | kar-gateway | load |
| InitLzReceiveTypes | authority | config.authority | — | signer |
| InitLzReceiveTypes | types_pda | gateway config | kar-gateway | load-or-absent / create |
| InitLzReceiveTypes | payer | wallet | — | signer |
| InitLzReceiveTypes | system | System | — | system |
| lz_receive (Anchor) | same as LzReceive | same | same | same |
| lz_receive_types_info | oapp | gateway config | kar-gateway | load |
| lz_receive_types_info | types_pda | gateway config | kar-gateway | load |
| lz_receive_types_v2 | oapp | gateway config | kar-gateway | load |

Home unlock and foreign mint both bind `asset` to the `token_id` of the message. Unlock releases only a token the gateway holds and had locked ([SPEC §12.7](../contracts/SPEC.md#127-bridge-entrypoints), [SPEC §12.9](../contracts/SPEC.md#129-unlock--crown-jewel)). Receive adds no account.

#### kar-pro-staking (7)

| Ix | Account | Key | Owner program | Proof |
|---|---|---|---|---|
| Initialize | config | none | this program after create | create |
| Initialize | authority | wallet | — | signer |
| Initialize | system | System | — | system |
| Join | config | none | kar-pro-staking | load |
| Join | stake | verifier wallet | kar-pro-staking | load-or-absent / create |
| Join | verifier | wallet | — | signer |
| Join | pass_program | config.pass_program | — | exec |
| Join | pass_config | pass config | kar-pro-pass | load |
| Join | pass_asset | holder | mpl-core | pass-asset + create |
| Join | pass_meta | holder | kar-pro-pass | create |
| Join | pass_freeze | pass freeze PDA | — | pda |
| Join | core | mpl-core | — | exec |
| Join | system | System | — | system |
| Leave | config | none | kar-pro-staking | load |
| Leave | stake | verifier wallet | kar-pro-staking | load |
| Leave | verifier | wallet | — | signer |
| ClaimStake | config | none | kar-pro-staking | load |
| ClaimStake | stake | verifier wallet | kar-pro-staking | load |
| ClaimStake | verifier | wallet | — | signer |
| SetVerificationFee | config | none | kar-pro-staking | load |
| SetVerificationFee | stake | verifier wallet | kar-pro-staking | load |
| SetVerificationFee | verifier | wallet | — | signer |
| SetMinStakeNative | config | none | kar-pro-staking | load |
| SetMinStakeNative | authority | config.authority | — | signer |
| ClosePass | config | none | kar-pro-staking | load |
| ClosePass | stake | verifier wallet | kar-pro-staking | load |
| ClosePass | verifier | wallet | — | signer |
| ClosePass | pass_program | config.pass_program | — | exec |
| ClosePass | pass_config | pass config | kar-pro-pass | load |
| ClosePass | pass_asset | holder | mpl-core | pass-asset |
| ClosePass | pass_meta | holder | kar-pro-pass | load |
| ClosePass | pass_freeze | pass freeze PDA | — | pda |
| ClosePass | rent_recipient | wallet | — | wallet |
| ClosePass | core | mpl-core | — | exec |
| ClosePass | system | System | — | system |

#### kar-pro-pass (3)

| Ix | Account | Key | Owner program | Proof |
|---|---|---|---|---|
| Initialize | config | none | this program after create | create |
| Initialize | authority | wallet | — | signer |
| Initialize | system | System | — | system |
| Mint | config | none | kar-pro-pass | load |
| Mint | staking_config | staking config | kar-pro-staking | load + signer seeds |
| Mint | holder | wallet | — | wallet |
| Mint | asset | holder | mpl-core | pass-asset + create |
| Mint | meta | holder | kar-pro-pass | create |
| Mint | freeze | pass freeze PDA | — | pda |
| Mint | payer | wallet | — | signer |
| Mint | core | mpl-core | — | exec |
| Mint | system | System | — | system |
| ClosePass | config | none | kar-pro-pass | load |
| ClosePass | staking_config | staking config | kar-pro-staking | load + signer seeds |
| ClosePass | asset | holder | mpl-core | pass-asset |
| ClosePass | meta | holder | kar-pro-pass | load |
| ClosePass | freeze | pass freeze PDA | — | pda |
| ClosePass | holder | instruction holder | — | wallet |
| ClosePass | rent_recipient | wallet | — | wallet |
| ClosePass | payer | wallet | — | signer |
| ClosePass | core | mpl-core | — | exec |
| ClosePass | system | System | — | system |

#### kar-fixed-price (29, plus appended BuyWithLimit)

Retired ordinals 1–4 and 26 load no state (`none`).

| Ix | Account | Key | Owner program | Proof |
|---|---|---|---|---|
| InitConfig | payer | wallet | — | signer |
| InitConfig | config | none | this program after create | create |
| InitConfig | authority | wallet | — | signer |
| InitConfig | platform | wallet | — | wallet |
| InitConfig | guardian | wallet | — | wallet |
| InitConfig | system | System | — | system |
| CreateAsset | — | — | — | none |
| ApproveEscrow | — | — | — | none |
| SetMayOpen | — | — | — | none |
| SetSelfEncumbrance | — | — | — | none |
| ForceSeedPriceAccount | — | — | — | none |
| Grant | owner | wallet | — | signer |
| Grant | binding | none | kar-fixed-price | bind |
| Grant | asset | token_id | mpl-core | asset |
| Grant | mandate | token_id | kar-fixed-price | load-or-absent / create |
| Grant | consignment | token_id | kar-fixed-price | load-or-absent |
| Grant | custody | none | — | pda |
| Grant | system | System | — | system |
| Grant | payer | wallet | — | signer |
| Revoke | owner | wallet | — | signer |
| Revoke | binding | none | kar-fixed-price | bind |
| Revoke | asset | token_id | mpl-core | asset |
| Revoke | mandate | token_id | kar-fixed-price | load |
| Revoke | consignment | token_id | kar-fixed-price | load-or-absent |
| OpenDirect | seller | wallet | — | signer |
| OpenDirect | config | none | kar-fixed-price | load |
| OpenDirect | payment_token (token lot) | mint | kar-fixed-price | load |
| OpenDirect | binding | none | kar-fixed-price | bind |
| OpenDirect | passport_config | passport config | kar-passport | load |
| OpenDirect | asset | token_id | mpl-core | asset |
| OpenDirect | challenge | token_id | kar-passport | load-or-absent |
| OpenDirect | answer[i] | source prefix + token_id + OpenConsignment | source | answer |
| OpenDirect | consignment | token_id | kar-fixed-price | load-or-absent / create |
| OpenDirect | custody | none | — | pda |
| OpenDirect | system | System | — | system |
| OpenDirect | payer | wallet | — | signer |
| OpenDirect | core | mpl-core | — | exec |
| OpenDirect | answer_leave / answer_open | mode prefix + token_id + intent | kar-fixed-price | answer / create |
| OpenFromMandate | agent | wallet | — | signer |
| OpenFromMandate | config | none | kar-fixed-price | load |
| OpenFromMandate | mandate | token_id | kar-fixed-price | load |
| OpenFromMandate | payment_token (token lot) | mint | kar-fixed-price | load |
| OpenFromMandate | binding | none | kar-fixed-price | bind |
| OpenFromMandate | passport_config | passport config | kar-passport | load |
| OpenFromMandate | asset | token_id | mpl-core | asset |
| OpenFromMandate | challenge | token_id | kar-passport | load-or-absent |
| OpenFromMandate | answer[i] | source prefix + token_id + OpenConsignment | source | answer |
| OpenFromMandate | consignment | token_id | kar-fixed-price | load-or-absent / create |
| OpenFromMandate | custody | none | — | pda |
| OpenFromMandate | system | System | — | system |
| OpenFromMandate | payer | wallet | — | signer |
| OpenFromMandate | core | mpl-core | — | exec |
| OpenFromMandate | answer_leave / answer_open | mode prefix + token_id + intent | kar-fixed-price | answer / create |
| SetPrice | caller | wallet | — | signer |
| SetPrice | consignment | token_id | kar-fixed-price | load |
| LowerFloor | caller | wallet | — | signer |
| LowerFloor | asset | token_id | mpl-core | asset |
| LowerFloor | consignment | token_id | kar-fixed-price | load |
| LowerCommission | caller | wallet | — | signer |
| LowerCommission | consignment | token_id | kar-fixed-price | load |
| RequestRecall | seller | wallet | — | signer |
| RequestRecall | consignment | token_id | kar-fixed-price | load |
| RequestRecall | recall | token_id | kar-fixed-price | load-or-absent / create |
| RequestRecall | system | System | — | system |
| RequestRecall | payer | wallet | — | signer |
| ForceRecall | seller | wallet | — | signer |
| ForceRecall | consignment | token_id | kar-fixed-price | load |
| ForceRecall | recall | token_id | kar-fixed-price | load |
| ForceRecall | binding | none | kar-fixed-price | bind |
| ForceRecall | passport_config | passport config | kar-passport | load |
| ForceRecall | asset | token_id | mpl-core | asset |
| ForceRecall | custody | none | — | pda |
| ForceRecall | recipient | lot seller | — | wallet |
| ForceRecall | payer | wallet | — | signer |
| ForceRecall | core | mpl-core | — | exec |
| ForceRecall | system | System | — | system |
| ForceRecall | answer_leave / answer_open / answer_funder | mode prefix + token_id | kar-fixed-price | answer |
| OwnerWithdraw | seller | wallet | — | signer |
| OwnerWithdraw | consignment | token_id | kar-fixed-price | load |
| OwnerWithdraw | recall | token_id | kar-fixed-price | load |
| OwnerWithdraw | binding | none | kar-fixed-price | bind |
| OwnerWithdraw | passport_config | passport config | kar-passport | load |
| OwnerWithdraw | asset | token_id | mpl-core | asset |
| OwnerWithdraw | custody | none | — | pda |
| OwnerWithdraw | recipient | lot seller | — | wallet |
| OwnerWithdraw | payer | wallet | — | signer |
| OwnerWithdraw | core | mpl-core | — | exec |
| OwnerWithdraw | system | System | — | system |
| OwnerWithdraw | answer_leave / answer_open / answer_funder | mode prefix + token_id | kar-fixed-price | answer |
| AgentWithdraw | agent | wallet | — | signer |
| AgentWithdraw | consignment | token_id | kar-fixed-price | load |
| AgentWithdraw | recall | token_id | kar-fixed-price | load |
| AgentWithdraw | binding | none | kar-fixed-price | bind |
| AgentWithdraw | passport_config | passport config | kar-passport | load |
| AgentWithdraw | asset | token_id | mpl-core | asset |
| AgentWithdraw | custody | none | — | pda |
| AgentWithdraw | recipient | lot seller | — | wallet |
| AgentWithdraw | payer | wallet | — | signer |
| AgentWithdraw | core | mpl-core | — | exec |
| AgentWithdraw | system | System | — | system |
| AgentWithdraw | answer_leave / answer_open / answer_funder | mode prefix + token_id | kar-fixed-price | answer |
| EnterCommitted | consignment | token_id | kar-fixed-price | load |
| EnterCommitted | recall | token_id | kar-fixed-price | load |
| Pause | guardian | config.guardian | — | signer |
| Pause | config | none | kar-fixed-price | load |
| Unpause | authority | config.authority | — | signer |
| Unpause | config | none | kar-fixed-price | load |
| ApprovePaymentToken | authority | config.authority | — | signer |
| ApprovePaymentToken | config | none | kar-fixed-price | load |
| ApprovePaymentToken | mint | mint key | Token or Token-2022 | mint |
| ApprovePaymentToken | payment_token | mint | kar-fixed-price | load-or-absent / create |
| ApprovePaymentToken | system | System | — | system |
| ApprovePaymentToken | payer | wallet | — | signer |
| RevokePaymentToken | caller | guardian or authority | — | signer |
| RevokePaymentToken | config | none | kar-fixed-price | load |
| RevokePaymentToken | payment_token | mint | kar-fixed-price | load |
| Buy | — | — | — | none (`BuyRetired`) |
| BuyWithLimit | buyer | wallet | — | signer |
| BuyWithLimit | config | none | kar-fixed-price | load |
| BuyWithLimit | consignment | token_id | kar-fixed-price | load |
| BuyWithLimit | binding | none | kar-fixed-price | bind |
| BuyWithLimit | passport_config | passport config | kar-passport | load |
| BuyWithLimit | asset | token_id | mpl-core | asset |
| BuyWithLimit | custody | none | — | pda |
| BuyWithLimit | platform | config.platform | — | wallet |
| BuyWithLimit | seller | lot seller | — | wallet |
| BuyWithLimit | agent | lot agent | — | wallet |
| BuyWithLimit | recall | token_id | kar-fixed-price | load-or-absent |
| BuyWithLimit | system | System | — | system |
| BuyWithLimit | payer | wallet | — | signer |
| BuyWithLimit | escrow | token_id | kar-fixed-price | pda / create |
| BuyWithLimit | core | mpl-core | — | exec |
| BuyWithLimit | answer_leave / answer_open / answer_funder | mode prefix + token_id | kar-fixed-price | answer |
| BuyWithLimit | payment_token (USD) | lot mint | kar-fixed-price | load |
| BuyWithLimit | price_acc (USD) | feed | price program | price |
| BuyWithLimit | buyer_ata (token) | buyer + mint | mint’s token program | token |
| BuyWithLimit | escrow_ata (token) | escrow + mint | mint’s token program | token |
| BuyWithLimit | mint (token) | lot mint | Token or Token-2022 | mint |
| BuyWithLimit | token_program (token) | mint.owner | — | exec |
| BuyWithLimit | per leg: recipient_ata, claim, claim_ata | recipient + mint | token program / this program | token / load-or-absent |
| SetSettlementNote | caller | wallet | — | signer |
| SetSettlementNote | consignment | token_id | kar-fixed-price | load |
| SetSettlementNote | note | token_id | kar-fixed-price | load-or-absent / create |
| SetSettlementNote | system | System | — | system |
| SetSettlementNote | payer | wallet | — | signer |
| ConfirmExternalPayment | caller | wallet | — | signer |
| ConfirmExternalPayment | consignment | token_id | kar-fixed-price | load |
| ConfirmExternalPayment | note | token_id | kar-fixed-price | load |
| ConfirmExternalPayment | recall | token_id | kar-fixed-price | load-or-absent |
| ConfirmExternalPayment | binding | none | kar-fixed-price | bind |
| ConfirmExternalPayment | passport_config | passport config | kar-passport | load |
| ConfirmExternalPayment | asset | token_id | mpl-core | asset |
| ConfirmExternalPayment | custody | none | — | pda |
| ConfirmExternalPayment | buyer | instruction buyer | — | wallet |
| ConfirmExternalPayment | payer | wallet | — | signer |
| ConfirmExternalPayment | core | mpl-core | — | exec |
| ConfirmExternalPayment | system | System | — | system |
| ConfirmExternalPayment | answer_leave / answer_open / answer_funder | mode prefix + token_id | kar-fixed-price | answer |
| WithdrawClaim | recipient | wallet | — | signer |
| WithdrawClaim | claim | recipient + mint | kar-fixed-price | load |
| WithdrawClaim | claim_ata | recipient + mint | mint’s token program | token |
| WithdrawClaim | dest_ata | recipient + mint | mint’s token program | token |
| WithdrawClaim | mint | mint | Token or Token-2022 | mint |
| WithdrawClaim | token_program | mint.owner | — | exec |
| ForceRecallRequestedAt | authority | config.authority | — | signer |
| ForceRecallRequestedAt | config | none | kar-fixed-price | load |
| ForceRecallRequestedAt | recall | token_id | kar-fixed-price | load |
| BindPassportProgram | authority | config.authority | — | signer |
| BindPassportProgram | config | none | kar-fixed-price | load |
| BindPassportProgram | binding | none | kar-fixed-price | create |
| BindPassportProgram | passport_program | executable | — | exec |
| BindPassportProgram | system | System | — | system |
| BindPassportProgram | payer | wallet | — | signer |
| SetGuardian | authority | config.authority | — | signer |
| SetGuardian | config | none | kar-fixed-price | load |

#### kar-ascending (34)

Retired ordinals 1–5 and 31 load no state. Ordinals 8–10 refuse by name and load no state.

| Ix | Account | Key | Owner program | Proof |
|---|---|---|---|---|
| InitConfig | payer | wallet | — | signer |
| InitConfig | config | none | this program after create | create |
| InitConfig | authority | wallet | — | signer |
| InitConfig | platform | wallet | — | wallet |
| InitConfig | guardian | wallet | — | wallet |
| InitConfig | forfeit | wallet | — | wallet |
| InitConfig | system | System | — | system |
| CreateAsset | — | — | — | none |
| ApproveEscrow | — | — | — | none |
| SetMayOpen | — | — | — | none |
| SetVerified | — | — | — | none |
| SetSelfEncumbrance | — | — | — | none |
| ForceAssetOwner | — | — | — | none |
| Grant | owner | wallet | — | signer |
| Grant | binding | none | kar-ascending | bind |
| Grant | asset | token_id | mpl-core | asset |
| Grant | mandate | token_id | kar-ascending | load-or-absent / create |
| Grant | consignment | token_id | kar-ascending | load-or-absent |
| Grant | custody | none | — | pda |
| Grant | system | System | — | system |
| Grant | payer | wallet | — | signer |
| Revoke | owner | wallet | — | signer |
| Revoke | binding | none | kar-ascending | bind |
| Revoke | asset | token_id | mpl-core | asset |
| Revoke | mandate | token_id | kar-ascending | load |
| Revoke | consignment | token_id | kar-ascending | load-or-absent |
| OpenDirect | — | — | — | none |
| OpenFromMandate | — | — | — | none |
| SetPrice | — | — | — | none |
| OpenAscendingDirect | seller | wallet | — | signer |
| OpenAscendingDirect | config | none | kar-ascending | load |
| OpenAscendingDirect | payment_token (token lot) | mint | kar-ascending | load |
| OpenAscendingDirect | binding | none | kar-ascending | bind |
| OpenAscendingDirect | passport_config | passport config | kar-passport | load |
| OpenAscendingDirect | asset | token_id | mpl-core | asset |
| OpenAscendingDirect | challenge | token_id | kar-passport | load-or-absent |
| OpenAscendingDirect | answer[i] | source prefix + token_id + OpenConsignment | source | answer |
| OpenAscendingDirect | passport_state | token_id | kar-passport | load |
| OpenAscendingDirect | consignment | token_id | kar-ascending | load-or-absent / create |
| OpenAscendingDirect | custody | none | — | pda |
| OpenAscendingDirect | system | System | — | system |
| OpenAscendingDirect | payer | wallet | — | signer |
| OpenAscendingDirect | core | mpl-core | — | exec |
| OpenAscendingDirect | stake_answer | seller wallet | staking program named in config | stake |
| OpenAscendingDirect | staking_program | config.staking_program | — | exec |
| OpenAscendingDirect | auction | token_id | kar-ascending | load-or-absent / create |
| OpenAscendingFromMandate | agent | wallet | — | signer |
| OpenAscendingFromMandate | config | none | kar-ascending | load |
| OpenAscendingFromMandate | mandate | token_id | kar-ascending | load |
| OpenAscendingFromMandate | payment_token (token lot) | mint | kar-ascending | load |
| OpenAscendingFromMandate | binding | none | kar-ascending | bind |
| OpenAscendingFromMandate | passport_config | passport config | kar-passport | load |
| OpenAscendingFromMandate | asset | token_id | mpl-core | asset |
| OpenAscendingFromMandate | challenge | token_id | kar-passport | load-or-absent |
| OpenAscendingFromMandate | answer[i] | source prefix + token_id + OpenConsignment | source | answer |
| OpenAscendingFromMandate | passport_state | token_id | kar-passport | load |
| OpenAscendingFromMandate | consignment | token_id | kar-ascending | load-or-absent / create |
| OpenAscendingFromMandate | custody | none | — | pda |
| OpenAscendingFromMandate | system | System | — | system |
| OpenAscendingFromMandate | payer | wallet | — | signer |
| OpenAscendingFromMandate | core | mpl-core | — | exec |
| OpenAscendingFromMandate | stake_answer | seller wallet | staking program named in config | stake |
| OpenAscendingFromMandate | staking_program | config.staking_program | — | exec |
| OpenAscendingFromMandate | auction | token_id | kar-ascending | load-or-absent / create |
| Bid | bidder | wallet | — | signer |
| Bid | config | none | kar-ascending | load |
| Bid | consignment | token_id | kar-ascending | load |
| Bid | auction | token_id | kar-ascending | load |
| Bid | hold | token_id | kar-ascending | load-or-absent |
| Bid | escrow | token_id | kar-ascending | pda / create |
| Bid | system | System | — | system |
| Bid | payer | wallet | — | signer |
| Bid | bidder_ata / escrow_ata / mint / token_program (token) | mint | mint’s token program | token / mint / exec |
| Bid | prev bidder, prev_ata, claim, claim_ata (outbid) | previous bidder + mint | same | wallet / token / load-or-absent |
| Settle | caller | wallet | — | wallet |
| Settle | consignment | token_id | kar-ascending | load |
| Settle | auction | token_id | kar-ascending | load |
| Settle | hold | token_id | kar-ascending | load-or-absent / create |
| Settle | binding | none | kar-ascending | bind |
| Settle | passport_config | passport config | kar-passport | load |
| Settle | asset | token_id | mpl-core | asset |
| Settle | custody | none | — | pda |
| Settle | buyer | auction highest bidder | — | wallet |
| Settle | escrow | token_id | kar-ascending | pda |
| Settle | system | System | — | system |
| Settle | payer | wallet | — | signer |
| Settle | core | mpl-core | — | exec |
| Settle | answer_leave / answer_open | mode prefix + token_id | kar-ascending | create |
| Settle | escrow_ata (token) | escrow + mint | mint’s token program | token |
| ConfirmReceipt | buyer | hold.buyer | — | signer |
| ConfirmReceipt | config | none | kar-ascending | load |
| ConfirmReceipt | consignment | token_id | kar-ascending | load |
| ConfirmReceipt | hold | token_id | kar-ascending | load |
| ConfirmReceipt | challenge | token_id | kar-ascending | load-or-absent |
| ConfirmReceipt | escrow | token_id | kar-ascending | pda |
| ConfirmReceipt | platform / seller / agent | config / lot | — | wallet |
| ConfirmReceipt | system | System | — | system |
| ConfirmReceipt | payer | wallet | — | signer |
| ConfirmReceipt | binding | none | kar-ascending | bind |
| ConfirmReceipt | passport_config | passport config | kar-passport | load |
| ConfirmReceipt | answer_leave / answer_open / answer_funder | mode prefix + token_id | kar-ascending | answer |
| ConfirmReceipt | SPL tail | mint | mint’s token program | token / mint / exec / claim load-or-absent |
| ReleaseFunds | caller | wallet | — | wallet |
| ReleaseFunds | config | none | kar-ascending | load |
| ReleaseFunds | consignment | token_id | kar-ascending | load |
| ReleaseFunds | hold | token_id | kar-ascending | load |
| ReleaseFunds | challenge | token_id | kar-ascending | load-or-absent |
| ReleaseFunds | escrow | token_id | kar-ascending | pda |
| ReleaseFunds | platform / seller / agent | config / lot | — | wallet |
| ReleaseFunds | system | System | — | system |
| ReleaseFunds | payer | wallet | — | signer |
| ReleaseFunds | binding | none | kar-ascending | bind |
| ReleaseFunds | passport_config | passport config | kar-passport | load |
| ReleaseFunds | answer_leave / answer_open / answer_funder | mode prefix + token_id | kar-ascending | answer |
| ReleaseFunds | SPL tail | mint | mint’s token program | token / mint / exec / claim load-or-absent |
| CompleteReversal | buyer | hold.buyer | — | signer |
| CompleteReversal | config | none | kar-ascending | load |
| CompleteReversal | consignment | token_id | kar-ascending | load |
| CompleteReversal | hold | token_id | kar-ascending | load |
| CompleteReversal | binding | none | kar-ascending | bind |
| CompleteReversal | passport_config | passport config | kar-passport | load |
| CompleteReversal | asset | token_id | mpl-core | asset |
| CompleteReversal | seller | lot seller | — | wallet |
| CompleteReversal | escrow | token_id | kar-ascending | pda |
| CompleteReversal | system | System | — | system |
| CompleteReversal | payer | wallet | — | signer |
| CompleteReversal | core | mpl-core | — | exec |
| CompleteReversal | answers | mode prefix + token_id | kar-ascending | answer |
| CompleteReversal | SPL tail | mint | mint’s token program | token / mint / exec |
| AbandonReversal | caller | wallet | — | wallet |
| AbandonReversal | config | none | kar-ascending | load |
| AbandonReversal | consignment | token_id | kar-ascending | load |
| AbandonReversal | hold | token_id | kar-ascending | load |
| AbandonReversal | escrow | token_id | kar-ascending | pda |
| AbandonReversal | platform / seller / agent | config / lot | — | wallet |
| AbandonReversal | system | System | — | system |
| AbandonReversal | payer | wallet | — | signer |
| AbandonReversal | binding | none | kar-ascending | bind |
| AbandonReversal | passport_config | passport config | kar-passport | load |
| AbandonReversal | answer_leave / answer_open / answer_funder | mode prefix + token_id | kar-ascending | answer |
| AbandonReversal | SPL tail | mint | mint’s token program | token / mint / exec / claim load-or-absent |
| OpenChallenge | challenger | wallet | — | signer |
| OpenChallenge | config | none | kar-ascending | load |
| OpenChallenge | consignment | token_id | kar-ascending | load |
| OpenChallenge | hold | token_id | kar-ascending | load |
| OpenChallenge | challenge | token_id | kar-ascending | load-or-absent / create |
| OpenChallenge | system | System | — | system |
| OpenChallenge | payer | wallet | — | signer |
| WithdrawChallenge | challenger | wallet | — | signer |
| WithdrawChallenge | config | none | kar-ascending | load |
| WithdrawChallenge | consignment | token_id | kar-ascending | load |
| WithdrawChallenge | hold | token_id | kar-ascending | load |
| WithdrawChallenge | challenge | token_id | kar-ascending | load |
| JudgeChallenge | judge | wallet | — | signer |
| JudgeChallenge | config | none | kar-ascending | load |
| JudgeChallenge | consignment | token_id | kar-ascending | load |
| JudgeChallenge | hold | token_id | kar-ascending | load |
| JudgeChallenge | challenge | token_id | kar-ascending | load |
| JudgeChallenge | bond_recipient | wallet | — | wallet |
| JudgeChallenge | stake_answer | judge wallet | staking program named in config | stake |
| JudgeChallenge | staking_program | config.staking_program | — | exec |
| JudgeChallenge | escrow / platform / seller / agent | token_id / config / lot | same | pda / wallet |
| JudgeChallenge | system | System | — | system |
| JudgeChallenge | payer | wallet | — | signer |
| JudgeChallenge | binding / passport_config / answers | none / passport / token_id | same | bind / load / answer |
| JudgeChallenge | SPL tail when paying | mint | mint’s token program | token / mint / exec |
| ConcludeChallenge | caller | wallet | — | wallet |
| ConcludeChallenge | config | none | kar-ascending | load |
| ConcludeChallenge | consignment | token_id | kar-ascending | load |
| ConcludeChallenge | hold | token_id | kar-ascending | load |
| ConcludeChallenge | challenge | token_id | kar-ascending | load |
| ConcludeChallenge | bond_recipient | wallet | — | wallet |
| ConcludeChallenge | escrow / platform / seller / agent | token_id / config / lot | — | pda / wallet |
| ConcludeChallenge | system | System | — | system |
| ConcludeChallenge | payer | wallet | — | signer |
| ConcludeChallenge | binding | none | kar-ascending | bind |
| ConcludeChallenge | passport_config | passport config | kar-passport | load |
| ConcludeChallenge | answer_leave / answer_open / answer_funder | mode prefix + token_id | kar-ascending | answer |
| ConcludeChallenge | SPL tail when paying | mint | mint’s token program | token / mint / exec |
| ApprovePaymentToken | authority | config.authority | — | signer |
| ApprovePaymentToken | config | none | kar-ascending | load |
| ApprovePaymentToken | mint | mint key | Token or Token-2022 | mint |
| ApprovePaymentToken | payment_token | mint | kar-ascending | load-or-absent / create |
| ApprovePaymentToken | system | System | — | system |
| ApprovePaymentToken | payer | wallet | — | signer |
| RevokePaymentToken | caller | guardian or authority | — | signer |
| RevokePaymentToken | config | none | kar-ascending | load |
| RevokePaymentToken | payment_token | mint | kar-ascending | load |
| WithdrawClaim | recipient | wallet | — | signer |
| WithdrawClaim | claim | recipient + mint | kar-ascending | load |
| WithdrawClaim | claim_ata | recipient + mint | mint’s token program | token |
| WithdrawClaim | dest_ata | recipient + mint | mint’s token program | token |
| WithdrawClaim | mint | mint | Token or Token-2022 | mint |
| WithdrawClaim | token_program | mint.owner | — | exec |
| Pause | guardian | config.guardian | — | signer |
| Pause | config | none | kar-ascending | load |
| Unpause | authority | config.authority | — | signer |
| Unpause | config | none | kar-ascending | load |
| BindPassportProgram | authority | config.authority | — | signer |
| BindPassportProgram | config | none | kar-ascending | load |
| BindPassportProgram | binding | none | kar-ascending | create |
| BindPassportProgram | passport_program | executable | — | exec |
| BindPassportProgram | system | System | — | system |
| BindPassportProgram | payer | wallet | — | signer |
| SetGuardian | authority | config.authority | — | signer |
| SetGuardian | config | none | kar-ascending | load |
| SetChallengeBond | authority | config.authority | — | signer |
| SetChallengeBond | config | none | kar-ascending | load |
| ForceAuctionEndsAt | authority | config.authority | — | signer |
| ForceAuctionEndsAt | config | none | kar-ascending | load |
| ForceAuctionEndsAt | auction | token_id | kar-ascending | load |
| ForceHoldClock | authority | config.authority | — | signer |
| ForceHoldClock | config | none | kar-ascending | load |
| ForceHoldClock | hold | token_id | kar-ascending | load |

`is_challenge_active` is a load of the challenge at `token_id`. Nothing is the answer only when that derived address is empty.

### h. Measurements

Taken on 26 Dec 2026. Instruction census command at 14:58:22Z: count `program` entries in `ix.manifest.json` — 23 / 8 / 7 / 3 / 29 / 34 = 104.

Native SOL purchase size, serialized with `@solana/web3.js` at 14:59:19Z. Current `Buy` data is 33 bytes. `BuyWithLimit` data is 73 bytes (+40). The native account list is the same 18 metas for a direct sale and an agented sale.

| Path | Signers | Accounts | Bytes now | Bytes with limit | Margin vs 1 232 |
|---|---:|---:|---:|---:|---:|
| Direct or agent, buyer is fee payer | 1 | 18 | 732 | 772 | 460 |
| Direct or agent, distinct fee payer | 2 | 19 | 828 | 868 | 364 |

Both stay under 1 232 without a lookup table. The heaviest SPL agented Buy already exceeds 1 232 on the stand and uses an ALT there; that ceiling is unchanged by the 40-byte payload.

Live program-data capacity, public Devnet RPC `https://api.devnet.solana.com` `getAccountInfo` at 14:58:42Z. Capacity is account space minus the 45-byte upgradeable header.

| Program | Capacity | Last shipped ELF | Headroom |
|---|---:|---:|---:|
| kar-passport | 327 520 | 277 304 ([s8 mint admission](../ops/deploys/s8-mint-admission-devnet-upgrade.md)) | 50 216 |
| kar-gateway | 279 880 | 245 696 ([s8-e](../ops/deploys/s8-e-devnet-upgrade.md); later four-program upgrade recorded 223 904 at s9-b2) | 34 184 vs s8-e |
| kar-pro-staking | 134 480 | 108 584 (s8-e) | 25 896 |
| kar-pro-pass | 185 680 | 148 184 (s8-e) | 37 496 |
| kar-fixed-price | 465 990 | 372 792 (s8-e) | 93 198 |
| kar-ascending | 503 830 | 403 064 (s8-e) | 100 766 |

On-disk `svm/target/deploy-v3` ELFs at 14:58:58Z, not rebuilt: passport 277 304, gateway 245 648, staking 108 584, pass 148 184, fixed-price 375 592, ascending 404 560. Those files are not the source of this ADR. The implementation remeasures shipping ELF size on its head. Every last shipped size fits its live capacity.

Compute baseline, re-read at 14:58:58Z from [`svm/lab/RESULTS.md`](../../svm/lab/RESULTS.md) S7a: foreign-mint receive 73 159 CU against pin 139 638 (headroom 66 479); heaviest Buy 56 103 CU. Address, owner, and discriminator checks add work and no receive account. The implementation remeasures receive, settle, and purchase; receive stays at or below 139 638.

### i. SPEC changes (follow-up text, not edited here)

- A loading norm next to §13.7a, generalising the §13.7 answer proof to every commercial program account.
- D-01: payout token-account authority is part of reachability.
- D-22: payout recipient accounts include the token-account authority of each non-zero SPL leg.
- D-30: the token program invoked is the owner of the admitted mint; token accounts bind mint and authority.
- D-44 and D-45: mode custody and settlement load lot, mandate, hold, challenge, escrow, and config through the owner named here.
- Part I and §13.14: purchase spending limit on both VMs; native EVM `WrongValue` remains.
- SVM cells of the commerce invariant index: account binding and purchase limit.

### j. Reindex

Not required. SVM ingest reads `Program data:` logs ([`lib/svm/parse-transaction-ingest.ts:107`](../../lib/svm/parse-transaction-ingest.ts)), not instruction bytes. `Bought` field order stays. A Ponder indexing identity changes with schema, handlers, registry, or lockfile ([`docs/indexer/OPERATIONS.md:5`](../../docs/indexer/OPERATIONS.md)).

## Rejected alternatives and why

A check in each instruction. Rejected: the rule would depend on each author and each review, and nothing would fail when one load is forgotten.

Pass the price the buyer saw. Rejected: for a lot priced in USD the price stays the same while the charge follows the feed, so tokens would need a third variant.

## Consequences

- `kargain-account-load` is the only decoder and the only creator of commercial program state.
- The binding table is the review checklist for the six programs and for later instructions.
- `Buy` refuses by name. Purchase uses `BuyWithLimit`.
- Policy reads `state.manifest.json` after that census lists every program-owned record.
- Follow-up work, by content: one implementation PR for the Solana programs, then the six-program upgrade and `SetGuardian`. The EVM purchase is a later unit with the next EVM contract set. Product purchase screens send the spending limit.
- Tests the implementation adds: for each instruction, an account of another key and an account of another program are refused, and the right account passes; for the purchase, a limit equal to the charge passes and a lower one is refused, for a SOL lot, a token lot, and a USD lot. Each rule has a `cargo test`. A stand run is added to it, not a replacement ([SPEC I.5](../contracts/SPEC.md#i5-commerce-modes)).

## Status

Proposed
