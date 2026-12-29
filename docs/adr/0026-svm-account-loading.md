# 0026 — One owner loads Solana program accounts; a purchase carries a spending limit

## Context

Six commercial Solana programs hold state in derived accounts: `kar-passport`, `kar-gateway`, `kar-fixed-price`, `kar-ascending`, `kar-pro-staking`, and `kar-pro-pass`. Address laws already live in leaf crates (`kargain-passport-asset`, `kargain-config-pda`, `kargain-freeze-pda`, `kargain-encumbrance`). SPEC states how two foreign records are proven: the encumbrance answer ([SPEC §13.7](../contracts/SPEC.md#137-encumbrance-without-read-only-cross-program-calls)) and the verifier stake ([SPEC §13.7a](../contracts/SPEC.md#137a-active-verifier-proof-without-read-only-cpi-s5)). Loading needs one recorded owner so every instruction of every commercial program proves the same facts.

A purchase is priced by the seller, and commerce C3 lets that price move ([SPEC I.5](../contracts/SPEC.md#i5-commerce-modes-fixedpriceconsignment--ascendingconsignment)). The buyer therefore names the settlement asset and the highest amount they accept, in units of that asset. A dispute bond is not this case: on Solana the program charges its own config value ([SPEC I.5](../contracts/SPEC.md#i5-commerce-modes-fixedpriceconsignment--ascendingconsignment), verification challenge bond).

A bridge receive on Solana keeps its pinned compute budget of 139 638 units ([`lib/web3/bridge/lz-receive-gas.ts:160`](../../lib/web3/bridge/lz-receive-gas.ts)) and its packet reserve below 1 232 bytes ([SPEC §13.4](../contracts/SPEC.md#134-executor-options-by-destination-class)). The receive account list does not grow.

Program upgrades are in place under the same program id. Capacity is checked before send. Extension needs maintainer confirmation ([AGENTS.md](../../AGENTS.md)).

This ADR is required before product work in the pause classes for smart contracts, SVM programs, and money flow. The maintainer decided on 26 Dec 2026 that the later implementation lands harness, policy, and program changes in one PR, departing from the harness-first order in AGENTS.md.

## Decision

One leaf crate, `kargain-account-load`, loads every state account, binds every Core asset and token account, and creates every account for the six commercial programs. A purchase carries the settlement asset and a spending limit. One maintainer operation upgrades all six programs.

Account order of existing instructions, record layouts, and events stay fixed. Instruction variants and error ordinals are appended only. A lot opened before the upgrade can be sold, withdrawn, and settled after it. No authority gains a new power. Protection and dispute clocks (D-37) stay unchanged.

### a. Loading

A caller cannot obtain a record without naming the program and the key (`token_id`, wallet, mint, or none). The owner checks the derived address, the owner program, and the discriminator, and returns three different answers: the record, nothing at this address, or a named refusal.

Nothing at the derived address is: owned by the System program, with no data, whatever its lamport balance. Nothing is an answer only for that derived address. An empty account, a System-owned account, or a foreign program’s account at another address is a named refusal, never nothing.

A Metaplex Core address whose one-byte burn remainder is still owned by Core ([`svm/lab/RESULTS.md`](../../svm/lab/RESULTS.md)) is neither a record nor nothing. A live Core asset remains the `asset` or `pass-asset` proof.

Decoded content that names a key (`token_id`, wallet, mint) must equal the key used to derive the address.

Foreign records keep their existing provers, and those provers are this same rule applied to another program: encumbrance answers by [SPEC §13.7](../contracts/SPEC.md#137-encumbrance-without-read-only-cross-program-calls), stakes by [SPEC §13.7a](../contracts/SPEC.md#137a-active-verifier-proof-without-read-only-cpi-s5), price updates by the admitted price program.

The proving parts named in the binding table are:

| Proof | What the owner requires |
|---|---|
| `load` | derived address, owner program, discriminator; decoded key equals the named key |
| `load-or-absent` | `load`, or nothing at that same derived address |
| `create` | creation owner (§c) at the derived address |
| `asset` | Metaplex Core asset whose key is `asset_pda(token_id)` under the passport program, live predicate as D-17 |
| `pass-asset` | Metaplex Core pass whose key is the pass PDA of the holder |
| `token` | signer's own token account at any address: owned by the token program of the admitted mint, mint equal to that mint, authority equal to the named wallet |
| `escrow-token` | associated token account of the escrow PDA, the lot mint and the mint's token program; another address is refused; at that address the account must be good |
| `payout` | associated token account of the named recipient, the lot mint and the mint's token program; another address is refused; at that address an account that cannot receive leads to a claim of the full share |
| `unread` | the handler neither reads the account nor passes it on, and the instruction cannot derive its key; another account in this position is accepted |
| `mint` | mint account whose owner is Token or Token-2022 (D-30) |
| `stake` | §13.7a; decoded wallet equals the named wallet |
| `answer` | §13.7 |
| `bind` | passport-binding record of this mode program |
| `pda` | derived address of a non-Borsh program account (freeze authority, custody authority, 1-byte escrow vault) |
| `price` | price-update account of the admitted price program |
| `signer` | required signature |
| `wallet` | account key equals the named key |
| `system` | System program id |
| `exec` | executable program whose key equals the bound program id |
| `foreign` | The endpoint proves the account in the same call. The gateway does not repeat the LayerZero address rules |
| `none` | retired or refusing instruction; no state is loaded |

The binding table in §g is the norm the implementation is reviewed against. Every account of every instruction is proven, including accounts a handler reads only for liveness. Each instruction names its caller: the required role, or anyone, with the reason and the EVM counterpart. An instruction with no counterpart on EVM and no caller in the product or the stand keeps its ordinal and refuses by name.

`FixedPriceIx::EnterCommitted` (ordinal 16) joins the retired fixed-price ordinals. It has no EVM counterpart and no caller. It loads no state.

### b. Assets and tokens

The same owner binds a passport Core asset to its `token_id`, a pass Core asset to its holder, and a token account to the token program that owns the admitted mint, the mint, and the authority. SPEC D-30 admits Token and Token-2022, so the token program is the owner of that mint, not one constant.

An escrow token account and a payout token account each stand at one address: the associated token account of the named wallet or PDA, the lot mint, and the token program of that mint. The program derives that address. Another address is a named refusal. "Good" is mint, token program, authority, initialised, and not frozen. At the derived address an escrow account must be good. At the derived address a payout account that is not good leads to a claim of the full share (SPEC D-01, D-35). The signer's own token accounts — the buyer or bidder who pays, and the recipient who withdraws a claim — keep the proof `token` at any address. A pull or a payout invokes the mint's token program. A claim token account is bound to the claim PDA as authority, the lot mint, and the mint’s token program.

Claim-account initialisation uses the token program of the mint.

### c. Creation

Every account a commercial program creates goes through one creation owner, token accounts included. The owner derives the address. When that address already holds lamports it first moves the balance to the instruction payer, signed by the address itself, then creates the account. The same sequence serves addresses that Metaplex Core creates.

The accounts this covers are: configs, passport-binding records, lots, mandates, recalls, settlement notes, payment-token records, auctions, holds, challenges, passport records, encumbrance answers, stakes, peer configs, receive-types, pass meta, Core assets, claim records, and claim token accounts.

Lots opened before the upgrade keep their existing accounts. Creation applies to accounts the upgraded programs still create.

### d. Enforcement

A policy test fails when a commercial program, outside `kargain-account-load`, decodes a state account, creates an account, reads a Core asset, or reads a token account. The rule is registered in [`lib/architecture/chokepoints.ts`](../../lib/architecture/chokepoints.ts). The policy covers all six programs and takes the list of record types from [`svm/crates/kargain-ix-wire/state.manifest.json`](../../svm/crates/kargain-ix-wire/state.manifest.json). A new record is covered by adding it to that manifest.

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

New error ordinals append after `InvalidReceiver = 144`: `BuyRetired`, `WrongSettlementAsset`, `PurchaseLimitExceeded`. Retired `EnterCommitted` refuses by `HarnessInstructionRetired`.

A dispute bond stays on its I.5 rule. Product screens later send the displayed charge as the spending limit.

### f. Upgrade

One maintainer operation upgrades all six programs, callee before caller:

1. `kar-pro-pass`
2. `kar-pro-staking`
3. `kar-passport`
4. `kar-gateway`
5. `kar-fixed-price`
6. `kar-ascending`

`kar-pro-staking` `Join` and `ClosePass` call `kar-pro-pass`. `kar-passport` reads stakes. The gateway calls the passport. Both sale programs read passport accounts and move the asset through Metaplex Core.

After each step: program id unchanged, binary identity of that program matches the shipping ELF, capacity still holds the artifact. On a failed step, roll back by re-upgrading the previous ELF of that program and of every program already upgraded in this operation, in reverse order. Immediately after the sixth step, `SetGuardian` moves the guardian of both sale programs to its own key.

`--no-auto-extend` stays. If a new artifact does not fit, extension is a separate maintainer-approved step at 125 % of that artifact.

27 December 2026: §f is done on Solana Devnet ([record](../ops/deploys/svm-adr0026-devnet-upgrade.md)). The guardian of both sale programs did not change.

Later auction instructions and later gateway receive changes add rows to the binding table and keep this owner, the receive account list, and the receive compute pin.

### g. Binding table

Instruction census from [`svm/crates/kargain-ix-wire/ix.manifest.json`](../../svm/crates/kargain-ix-wire/ix.manifest.json), compared with the distinct Borsh instruction names in the tables below:

| Program | Manifest | Binding table |
|---|---:|---:|
| kar-passport | 23 | 23 |
| kar-gateway | 8 | 8 |
| kar-pro-staking | 7 | 7 |
| kar-pro-pass | 3 | 3 |
| kar-fixed-price | 30 | 30 |
| kar-ascending | 34 | 34 |
| Total | 105 | 105 |

Indices are dense from 0. `BuyWithLimit` is fixed-price ordinal 29.

Gateway Anchor overlays `lz_receive`, `lz_receive_types_info`, and `lz_receive_types_v2` are extra rows. Production receive uses the 19-account list.

Keys: `none` means the config PDA of that program (no per-item key). `token_id` is the instruction or message key. `any` means any address is valid for that account. A fee payer is `any` and must sign. Indexed `answer[i]` is one account per registered source, in registry order; the count equals the registry length.

A native lot omits every token-account, mint, and token-program row. A USD lot adds the payment-token record and the price account before the token pull. Agent payout metas are present only when the agent amount is non-zero. The agent wallet itself stays in the base list.

#### Callers

| Program | Ix | Caller | EVM counterpart |
|---|---|---|---|
| kar-passport | Initialize | the signer written as `config.authority` | constructor |
| kar-passport | SetBridgeGateway | `config.authority` | `setBridgeGateway` |
| kar-passport | MintPassport | anyone; `payer` signs. EVM `mintPassport` is permissionless | `mintPassport` |
| kar-passport | SetPassportUri | the Core asset owner | `setPassportURI` |
| kar-passport | May | anyone; no signature. View | `may` |
| kar-passport | AppendRecord | the Core asset owner | `appendRecord` |
| kar-passport | SetCustodyLock | the bound gateway config PDA | `setCustodyLock` |
| kar-passport | BridgeMint | the bound gateway config PDA | `bridgeMint` |
| kar-passport | BridgeBurn | the bound gateway config PDA and the Core asset owner | `bridgeBurn` |
| kar-passport | BridgeResetOnUnlock | the bound gateway config PDA | `bridgeResetOnUnlock` |
| kar-passport | SetStakingProgram | `config.authority` | none; the stand sends it |
| kar-passport | VerifyPassport | the active verifier named by the stake | `verifyPassport` |
| kar-passport | OpenChallenge | anyone eligible; `challenger` signs | `open` |
| kar-passport | WithdrawChallenge | the challenge opener | `withdraw` |
| kar-passport | JudgeChallenge | a qualified judge | `judge` |
| kar-passport | ConcludeChallenge | anyone; `payer` signs. EVM `conclude` is permissionless after the window | `conclude` |
| kar-passport | WithdrawClaim | the claim recipient | `withdrawClaim` |
| kar-passport | SetDisputeDeposit | `config.authority` | `setDisputeDeposit` |
| kar-passport | ReportDiscrepancy | anyone; `reporter` signs | `reportDiscrepancy` |
| kar-passport | AppendAttestation | the active verifier named by the stake | `appendAttestation` |
| kar-passport | TransferPassport | the Core asset owner | ERC-721 `transferFrom` |
| kar-passport | AddEncumbranceSource | `config.authority` | `addEncumbranceSource` |
| kar-passport | RemoveEncumbranceSource | `config.authority` | `removeEncumbranceSource` |
| kar-gateway | Initialize | the signer written as `config.authority` | constructor |
| kar-gateway | Send | the Core asset owner | `send` |
| kar-gateway | LzReceive | anyone; `payer` signs. Delivery is authorised by the endpoint clear | `lzReceive` |
| kar-gateway | RecoverLockedHome | `config.authority` | `recoverLockedHome` |
| kar-gateway | LzReceiveTypes | anyone; no signature. Query used by the prove script | none; the prove script sends it |
| kar-gateway | RegisterOApp | `config.authority` | LayerZero OApp registration |
| kar-gateway | SetPeer | `config.authority` | LayerZero `setPeer` |
| kar-gateway | InitLzReceiveTypes | `config.authority` | none; SPEC names it as a live admin instruction |
| kar-pro-staking | Initialize | the signer written as `config.authority` | constructor |
| kar-pro-staking | Join | the verifier; that wallet pays | `becomeVerifierNative` |
| kar-pro-staking | Leave | the verifier | `leave` |
| kar-pro-staking | ClaimStake | the verifier | `claimStake` |
| kar-pro-staking | SetVerificationFee | the active verifier | `setVerificationFee` |
| kar-pro-staking | SetMinStakeNative | `config.authority` | `setMinStakeNative` |
| kar-pro-staking | ClosePass | the departed verifier | none; the stand sends it |
| kar-pro-pass | Initialize | the signer written as `config.authority` | constructor |
| kar-pro-pass | Mint | the bound staking config PDA | `mint` |
| kar-pro-pass | ClosePass | the bound staking config PDA | `burn` |
| kar-fixed-price | InitConfig | `authority` and `payer` | `initialize` |
| kar-fixed-price | CreateAsset, ApproveEscrow, SetMayOpen, SetSelfEncumbrance, ForceSeedPriceAccount | none; retired | none |
| kar-fixed-price | Grant | the Core asset owner | `grant` |
| kar-fixed-price | Revoke | the Core asset owner | `revoke` |
| kar-fixed-price | OpenDirect | the Core asset owner | `openDirect` |
| kar-fixed-price | OpenFromMandate | `mandate.agent` | `openFromMandate` |
| kar-fixed-price | SetPrice | the lot seller on a direct lot, the lot agent on an agented lot | `setPrice` |
| kar-fixed-price | LowerFloor | the lot seller | `lowerFloor` |
| kar-fixed-price | LowerCommission | the lot agent | `lowerCommission` |
| kar-fixed-price | RequestRecall | the lot seller | `requestRecall` |
| kar-fixed-price | ForceRecall | the lot seller | `forceRecall` |
| kar-fixed-price | OwnerWithdraw | the lot seller | `ownerWithdraw` |
| kar-fixed-price | AgentWithdraw | the lot agent | `agentWithdraw` |
| kar-fixed-price | EnterCommitted | none; retired. No EVM counterpart and no caller | none |
| kar-fixed-price | Pause | `config.guardian` | `pause` |
| kar-fixed-price | Unpause | `config.authority` | `unpause` |
| kar-fixed-price | ApprovePaymentToken | `config.authority` | `approvePaymentToken` |
| kar-fixed-price | RevokePaymentToken | `config.guardian` or `config.authority` | `revokePaymentToken` |
| kar-fixed-price | Buy | none; retired (`BuyRetired`) | `buy` |
| kar-fixed-price | BuyWithLimit | the buyer | `buy` |
| kar-fixed-price | SetSettlementNote | the lot seller on a direct lot, the lot agent on an agented lot | `setSettlementNote` |
| kar-fixed-price | ConfirmExternalPayment | the lot seller or the lot agent | `confirmExternalPayment` |
| kar-fixed-price | WithdrawClaim | the claim recipient | `withdrawClaim` |
| kar-fixed-price | ForceRecallRequestedAt | `config.authority` | none; the stand sends it |
| kar-fixed-price | BindPassportProgram | `config.authority` | none; the stand sends it |
| kar-fixed-price | SetGuardian | `config.authority` | `setGuardian` |
| kar-ascending | InitConfig | `authority` and `payer` | `initialize` |
| kar-ascending | CreateAsset, ApproveEscrow, SetMayOpen, SetVerified, SetSelfEncumbrance, ForceAssetOwner | none; retired | none |
| kar-ascending | Grant | the Core asset owner | `grant` |
| kar-ascending | Revoke | the Core asset owner | `revoke` |
| kar-ascending | OpenDirect, OpenFromMandate, SetPrice | none; refuse by name | same names, pure revert |
| kar-ascending | OpenAscendingDirect | the Core asset owner, who is an active verifier | `openAscendingDirect` |
| kar-ascending | OpenAscendingFromMandate | `mandate.agent`, who is an active verifier | `openAscendingFromMandate` |
| kar-ascending | Bid | the bidder | `bid` |
| kar-ascending | Settle | anyone; `payer` signs. EVM `settle` is permissionless | `settle` |
| kar-ascending | ConfirmReceipt | `hold.buyer` | `confirmReceipt` |
| kar-ascending | ReleaseFunds | anyone; `payer` signs. EVM `releaseFunds` is permissionless | `releaseFunds` |
| kar-ascending | CompleteReversal | `hold.buyer` | `completeReversal` |
| kar-ascending | AbandonReversal | anyone; `payer` signs. EVM `abandonReversal` is permissionless | `abandonReversal` |
| kar-ascending | OpenChallenge | `hold.buyer` | `open` |
| kar-ascending | WithdrawChallenge | the challenge opener | `withdraw` |
| kar-ascending | JudgeChallenge | a qualified judge | `judge` |
| kar-ascending | ConcludeChallenge | anyone; `payer` signs. EVM `conclude` is permissionless after the window | `conclude` |
| kar-ascending | ApprovePaymentToken | `config.authority` | `approvePaymentToken` |
| kar-ascending | RevokePaymentToken | `config.guardian` or `config.authority` | `revokePaymentToken` |
| kar-ascending | WithdrawClaim | the claim recipient | `withdrawClaim` |
| kar-ascending | Pause | `config.guardian` | `pause` |
| kar-ascending | Unpause | `config.authority` | `unpause` |
| kar-ascending | BindPassportProgram | `config.authority` | none; the stand sends it |
| kar-ascending | SetGuardian | `config.authority` | `setGuardian` |
| kar-ascending | SetChallengeBond | `config.authority` | `setChallengeBond` |
| kar-ascending | ForceAuctionEndsAt | `config.authority` | none; the stand sends it |
| kar-ascending | ForceHoldClock | `config.authority` | none; the stand sends it |

#### Named tails

Each tail is written once. An instruction row that names a tail takes every account of that tail, in this order.

**Passport answers (`T-may`).** One `answer[i]` per registered source. Key: that source’s seed prefix + `token_id` + the instruction intent. Owner: that source program. Proof: `answer`.

**Mode answers at open (`T-open-answers`).** Fixed-price open creates both.

| Account | Key | Owner program | Proof |
|---|---|---|---|
| answer_leave | mode prefix + token_id + LeaveChain | this mode | create |
| answer_open | mode prefix + token_id + OpenConsignment | this mode | create |

**Mode answers at close (`T-close-answers`).**

| Account | Key | Owner program | Proof |
|---|---|---|---|
| answer_leave | mode prefix + token_id + LeaveChain | this mode | answer |
| answer_open | mode prefix + token_id + OpenConsignment | this mode | answer |
| answer_funder | recorded funder of both answers | — | wallet |

**Settle answers (`T-settle-answers`).** Ascending creates both at settle.

| Account | Key | Owner program | Proof |
|---|---|---|---|
| answer_leave | mode prefix + token_id + LeaveChain | kar-ascending | create |
| answer_open | mode prefix + token_id + OpenConsignment | kar-ascending | create |

**Purchase token pull (`T-buy-pull`).** Token lots only.

| Account | Key | Owner program | Proof |
|---|---|---|---|
| buyer_ata | buyer + lot mint; authority = buyer | mint’s token program | token |
| escrow_ata | escrow PDA + lot mint; authority = escrow PDA | mint’s token program | escrow-token |
| mint | lot mint | Token or Token-2022 | mint |
| token_program | mint.owner | — | exec |

**One SPL payout leg (`T-leg`).** `recipient` is the platform, seller, or agent wallet already in the base list.

| Account | Key | Owner program | Proof |
|---|---|---|---|
| recipient_ata | recipient + lot mint; authority = recipient | mint’s token program | payout |
| claim | `[claim, recipient, mint]` | this mode | load-or-absent / create |
| claim_ata | `[claim-ata, recipient, mint]`; authority = claim PDA | mint’s token program | load-or-absent / create |

**Purchase payout (`T-buy-payout`).** Token lots only. Platform `T-leg`, seller `T-leg`, then agent `T-leg` when the agent amount is non-zero.

**Auction token payout (`T-auction-payout`).** Token lots only. Used by `ConfirmReceipt`, `ReleaseFunds`, `AbandonReversal`, and by `JudgeChallenge` / `ConcludeChallenge` when they pay.

| Account | Key | Owner program | Proof |
|---|---|---|---|
| escrow_ata | escrow PDA + lot mint; authority = escrow PDA | mint’s token program | escrow-token |
| mint | lot mint | Token or Token-2022 | mint |
| token_program | mint.owner | — | exec |

Then platform `T-leg`, seller `T-leg`, then agent `T-leg` when the agent amount is non-zero.

**Bid refund (`T-bid-refund`).** Present only on an outbid. Native: `prev_bidder` only. SPL: the four rows.

| Account | Key | Owner program | Proof |
|---|---|---|---|
| prev_bidder | auction.highest_bidder before this bid | — | wallet |
| prev_ata | previous bidder + lot mint; authority = previous bidder | mint’s token program | payout |
| claim | `[claim, previous bidder, mint]` | kar-ascending | load-or-absent / create |
| claim_ata | `[claim-ata, previous bidder, mint]`; authority = claim PDA | mint’s token program | load-or-absent / create |

**Reversal refund (`T-reversal-refund`).** Token lots only. Used by `CompleteReversal`.

| Account | Key | Owner program | Proof |
|---|---|---|---|
| buyer_ata | hold.buyer + lot mint; authority = hold.buyer | mint’s token program | payout |
| escrow_ata | escrow PDA + lot mint; authority = escrow PDA | mint’s token program | escrow-token |
| mint | lot mint | Token or Token-2022 | mint |
| token_program | mint.owner | — | exec |
| claim | `[claim, hold.buyer, mint]` | kar-ascending | load-or-absent / create |
| claim_ata | `[claim-ata, hold.buyer, mint]`; authority = claim PDA | mint’s token program | load-or-absent / create |

**Production receive clear (`T-clear`).** Eight accounts, indices 10–17 of the production receive list.

| Account | Key | Owner program | Proof |
|---|---|---|---|
| clear_endpoint_program | config.endpoint_program | — | exec |
| clear_receiver | gateway config | kar-gateway | wallet |
| clear_oapp_registry | `[OApp, gateway config]` under the endpoint | endpoint proves | foreign |
| clear_nonce | `[Nonce, gateway config, src_eid, sender]` under the endpoint | endpoint proves | foreign |
| clear_payload_hash | `[PayloadHash, gateway config, src_eid, sender, nonce]` under the endpoint | endpoint proves | foreign |
| clear_endpoint_settings | `[Endpoint]` under the endpoint | endpoint proves | foreign |
| clear_event_authority | `[__event_authority]` under the endpoint | endpoint proves | foreign |
| clear_endpoint_program_event | config.endpoint_program | endpoint proves | foreign |

**Production send endpoint (`T-send`).** Present only when `config.endpoint_program` is the production endpoint. Minimum eight accounts after `peer_config`, then remaining ULN accounts in the order the endpoint send expects.

| Account | Key | Owner program | Proof |
|---|---|---|---|
| send_library | send-library program of this OApp | endpoint proves | foreign |
| send_library_config | `[SendLibraryConfig, gateway config, dst_eid]` under the endpoint | endpoint proves | foreign |
| default_send_library_config | `[SendLibraryConfig, dst_eid]` under the endpoint | endpoint proves | foreign |
| message_lib_info | `[MessageLib, message library PDA]`; the message library PDA is `[MessageLib]` under the send-library program | endpoint proves | foreign |
| endpoint_settings | `[Endpoint]` under the endpoint | endpoint proves | foreign |
| send_nonce | `[Nonce, gateway config, dst_eid, peer]` under the endpoint | endpoint proves | foreign |
| event_authority | `[__event_authority]` under the endpoint | endpoint proves | foreign |
| endpoint_program | config.endpoint_program | — | exec |
| uln[i] | remaining ULN accounts of that send | endpoint proves | foreign |

#### kar-passport (23)

| Ix | Account | Key | Owner program | Proof |
|---|---|---|---|---|
| Initialize | config | none | this program after create | create |
| Initialize | authority | any | — | signer |
| Initialize | system | System | — | system |
| SetBridgeGateway | config | none | kar-passport | load |
| SetBridgeGateway | authority | config.authority | — | signer |
| MintPassport | config | none | kar-passport | load |
| MintPassport | asset | next token_id | mpl-core after create | asset + create |
| MintPassport | state | next token_id | kar-passport | create |
| MintPassport | payer | any | — | signer |
| MintPassport | owner | any non-zero except config.bridge_gateway | — | wallet |
| MintPassport | freeze | gateway freeze PDA | — | pda |
| MintPassport | gateway_config | config.bridge_gateway | kar-gateway | load |
| MintPassport | core | mpl-core | — | exec |
| MintPassport | system | System | — | system |
| SetPassportUri | config | none | kar-passport | load |
| SetPassportUri | asset | token_id | mpl-core | asset |
| SetPassportUri | state | token_id | kar-passport | load |
| SetPassportUri | owner | Core asset owner | — | signer |
| SetPassportUri | payer | any | — | signer |
| SetPassportUri | core | mpl-core | — | exec |
| SetPassportUri | system | System | — | system |
| May | config | none | kar-passport | load |
| May | asset | token_id | mpl-core | asset |
| May | challenge | token_id | kar-passport | load-or-absent |
| May | answer[i] | T-may, intent of the query | source program | answer |
| AppendRecord | config | none | kar-passport | load |
| AppendRecord | asset | token_id | mpl-core | asset |
| AppendRecord | state | token_id | kar-passport | load |
| AppendRecord | record | token_id + record_count | kar-passport | create |
| AppendRecord | author | Core asset owner | — | signer |
| AppendRecord | payer | any | — | signer |
| AppendRecord | system | System | — | system |
| SetCustodyLock | config | none | kar-passport | load |
| SetCustodyLock | gateway | config.bridge_gateway | kar-gateway | load + signer |
| SetCustodyLock | asset | token_id | mpl-core | asset |
| SetCustodyLock | state | token_id | kar-passport | load |
| SetCustodyLock | payer | any | — | signer |
| SetCustodyLock | freeze | gateway freeze PDA | — | pda + signer |
| SetCustodyLock | core | mpl-core | — | exec |
| SetCustodyLock | system | System | — | system |
| BridgeMint | config | none | kar-passport | load |
| BridgeMint | gateway | config.bridge_gateway | kar-gateway | load + signer |
| BridgeMint | asset | token_id | mpl-core | asset + create |
| BridgeMint | state | token_id | kar-passport | load-or-absent / create |
| BridgeMint | payer | any | — | signer |
| BridgeMint | owner | instruction `to` | — | wallet |
| BridgeMint | freeze | gateway freeze PDA | — | pda |
| BridgeMint | core | mpl-core | — | exec |
| BridgeMint | system | System | — | system |
| BridgeBurn | config | none | kar-passport | load |
| BridgeBurn | gateway | config.bridge_gateway | kar-gateway | load + signer |
| BridgeBurn | asset | token_id | mpl-core | asset |
| BridgeBurn | state | token_id | kar-passport | load |
| BridgeBurn | payer | any | — | signer |
| BridgeBurn | owner | Core asset owner | — | signer |
| BridgeBurn | freeze | gateway freeze PDA | — | pda + signer |
| BridgeBurn | core | mpl-core | — | exec |
| BridgeBurn | system | System | — | system |
| BridgeResetOnUnlock | config | none | kar-passport | load |
| BridgeResetOnUnlock | gateway | config.bridge_gateway | kar-gateway | load + signer |
| BridgeResetOnUnlock | asset | token_id | mpl-core | asset |
| BridgeResetOnUnlock | state | token_id | kar-passport | load |
| BridgeResetOnUnlock | payer | any | — | signer |
| BridgeResetOnUnlock | freeze | gateway freeze PDA | — | pda + signer |
| BridgeResetOnUnlock | core | mpl-core | — | exec |
| BridgeResetOnUnlock | system | System | — | system |
| SetStakingProgram | config | none | kar-passport | load |
| SetStakingProgram | authority | config.authority | — | signer |
| VerifyPassport | config | none | kar-passport | load |
| VerifyPassport | asset | token_id | mpl-core | asset |
| VerifyPassport | state | token_id | kar-passport | load |
| VerifyPassport | stake | verifier wallet | staking program named in config | stake |
| VerifyPassport | verifier | stake wallet; not the asset owner | — | signer |
| OpenChallenge | challenger | any eligible | — | signer |
| OpenChallenge | config | none | kar-passport | load |
| OpenChallenge | asset | token_id | mpl-core | asset |
| OpenChallenge | state | token_id | kar-passport | load |
| OpenChallenge | challenge | token_id | kar-passport | load-or-absent / create |
| OpenChallenge | system | System | — | system |
| OpenChallenge | payer | any | — | signer |
| WithdrawChallenge | challenger | challenge.challenger | — | signer |
| WithdrawChallenge | config | none | kar-passport | load |
| WithdrawChallenge | asset | token_id | mpl-core | asset |
| WithdrawChallenge | state | token_id | kar-passport | load |
| WithdrawChallenge | challenge | token_id | kar-passport | load |
| WithdrawChallenge | record | token_id + record_count | kar-passport | create |
| WithdrawChallenge | system | System | — | system |
| WithdrawChallenge | payer | any | — | signer |
| JudgeChallenge | judge | qualified verifier; not challenger, asset owner, or state.verifier | — | signer |
| JudgeChallenge | config | none | kar-passport | load |
| JudgeChallenge | asset | token_id | mpl-core | asset |
| JudgeChallenge | state | token_id | kar-passport | load |
| JudgeChallenge | challenge | token_id | kar-passport | load |
| JudgeChallenge | bond_recipient | dispute disposition recipient | — | wallet |
| JudgeChallenge | stake | judge wallet | staking program named in config | stake |
| JudgeChallenge | staking_program | config.staking_program | — | exec |
| JudgeChallenge | payer | any | — | signer |
| ConcludeChallenge | config | none | kar-passport | load |
| ConcludeChallenge | asset | token_id | mpl-core | asset |
| ConcludeChallenge | state | token_id | kar-passport | load |
| ConcludeChallenge | challenge | token_id | kar-passport | load |
| ConcludeChallenge | bond_recipient | dispute disposition recipient | — | wallet |
| ConcludeChallenge | payer | any | — | signer |
| WithdrawClaim | recipient | any | — | signer |
| WithdrawClaim | claim | recipient + native mint | kar-passport | load |
| WithdrawClaim | system | System | — | system |
| SetDisputeDeposit | config | none | kar-passport | load |
| SetDisputeDeposit | authority | config.authority | — | signer |
| ReportDiscrepancy | config | none | kar-passport | load |
| ReportDiscrepancy | asset | token_id | mpl-core | asset |
| ReportDiscrepancy | state | token_id | kar-passport | load |
| ReportDiscrepancy | record | token_id + record_count | kar-passport | create |
| ReportDiscrepancy | reporter | any | — | signer |
| ReportDiscrepancy | payer | any | — | signer |
| ReportDiscrepancy | system | System | — | system |
| AppendAttestation | config | none | kar-passport | load |
| AppendAttestation | asset | token_id | mpl-core | asset |
| AppendAttestation | state | token_id | kar-passport | load |
| AppendAttestation | record | token_id + record_count | kar-passport | create |
| AppendAttestation | attester | stake wallet | — | signer |
| AppendAttestation | stake | attester wallet | staking program named in config | stake |
| AppendAttestation | payer | any | — | signer |
| AppendAttestation | system | System | — | system |
| TransferPassport | asset | token_id | mpl-core | asset |
| TransferPassport | state | token_id | kar-passport | load |
| TransferPassport | owner | Core asset owner | — | signer |
| TransferPassport | new_owner | any | — | wallet |
| TransferPassport | payer | any | — | signer |
| TransferPassport | core | mpl-core | — | exec |
| TransferPassport | system | System | — | system |
| AddEncumbranceSource | config | none | kar-passport | load |
| AddEncumbranceSource | authority | config.authority | — | signer |
| AddEncumbranceSource | payer | any | — | signer |
| AddEncumbranceSource | system | System | — | system |
| RemoveEncumbranceSource | config | none | kar-passport | load |
| RemoveEncumbranceSource | authority | config.authority | — | signer |
| RemoveEncumbranceSource | payer | any | — | signer |
| RemoveEncumbranceSource | system | System | — | system |

#### kar-gateway (8 Borsh + 3 Anchor)

| Ix | Account | Key | Owner program | Proof |
|---|---|---|---|---|
| Initialize | config | none | this program after create | create |
| Initialize | authority | any | — | signer |
| Initialize | system | System | — | system |
| Send | gateway_config | none | kar-gateway | load |
| Send | owner | Core asset owner | — | signer |
| Send | payer | any | — | signer |
| Send | passport_program | config.passport_program | — | exec |
| Send | passport_config | passport config of config.passport_program | kar-passport | load |
| Send | asset | token_id | mpl-core | asset |
| Send | state | token_id | kar-passport | load |
| Send | freeze | gateway freeze PDA | — | pda |
| Send | core | mpl-core | — | exec |
| Send | system | System | — | system |
| Send | challenge | token_id | kar-passport | load-or-absent |
| Send | answer[i] | T-may, LeaveChain | source program | answer |
| Send | peer_config | `[Peer, gateway config, dst_eid]`; production endpoint only | kar-gateway | load |
| Send | T-send | production endpoint only | endpoint proves | foreign / exec |
| LzReceive mock | gateway_config | none | kar-gateway | load |
| LzReceive mock | payer | any | — | signer |
| LzReceive mock | endpoint_program | config.endpoint_program | — | exec |
| LzReceive mock | endpoint_config | mock endpoint config PDA | endpoint | foreign |
| LzReceive mock | clear_receipt | `[ep_clear, src_eid, sender, nonce]` | endpoint | foreign + create |
| LzReceive mock | system | System | — | system |
| LzReceive mock | passport_program | config.passport_program | — | exec |
| LzReceive mock | passport_config | passport config of config.passport_program | kar-passport | load |
| LzReceive mock | asset | message token_id | mpl-core | asset |
| LzReceive mock | state | message token_id | kar-passport | load-or-absent |
| LzReceive mock | freeze | gateway freeze PDA | — | pda |
| LzReceive mock | core | mpl-core | — | exec |
| LzReceive mock | to | message recipient | — | wallet |
| LzReceive production | payer | any | — | signer |
| LzReceive production | gateway_config | none | kar-gateway | load |
| LzReceive production | system | System | — | system |
| LzReceive production | passport_program | config.passport_program | — | exec |
| LzReceive production | passport_config | passport config of config.passport_program | kar-passport | load |
| LzReceive production | asset | message token_id | mpl-core | asset |
| LzReceive production | state | message token_id | kar-passport | load-or-absent |
| LzReceive production | freeze | gateway freeze PDA | — | pda |
| LzReceive production | core | mpl-core | — | exec |
| LzReceive production | to | message recipient | — | wallet |
| LzReceive production | T-clear | eight clear accounts | endpoint proves | foreign / exec |
| LzReceive production | peer_config | `[Peer, gateway config, src_eid]`; peer_address = sender | kar-gateway | load |
| RecoverLockedHome | gateway_config | none | kar-gateway | load |
| RecoverLockedHome | authority | config.authority | — | signer |
| RecoverLockedHome | payer | any | — | signer |
| RecoverLockedHome | passport_program | config.passport_program | — | exec |
| RecoverLockedHome | passport_config | passport config of config.passport_program | kar-passport | load |
| RecoverLockedHome | asset | token_id | mpl-core | asset |
| RecoverLockedHome | state | token_id | kar-passport | load |
| RecoverLockedHome | freeze | gateway freeze PDA | — | pda |
| RecoverLockedHome | core | mpl-core | — | exec |
| RecoverLockedHome | system | System | — | system |
| RecoverLockedHome | to | instruction `to`, non-zero | — | wallet |
| LzReceiveTypes | gateway_config | none | kar-gateway | load |
| RegisterOApp | gateway_config | none | kar-gateway | load |
| RegisterOApp | authority_payer | config.authority | — | signer |
| RegisterOApp | endpoint_program | config.endpoint_program | — | exec |
| RegisterOApp | oapp_registry | `[OApp, gateway config]` under the endpoint | endpoint | foreign + create; no wrong-program: gateway checks the key; the endpoint creates the registry |
| RegisterOApp | system | System | — | system |
| RegisterOApp | event_authority | `[__event_authority]` under the endpoint | — | foreign |
| SetPeer | gateway_config | none | kar-gateway | load |
| SetPeer | authority | config.authority | — | signer |
| SetPeer | peer_config | `[Peer, gateway config, remote_eid]` | kar-gateway | load-or-absent / create |
| SetPeer | payer | any | — | signer |
| SetPeer | system | System | — | system |
| InitLzReceiveTypes | gateway_config | none | kar-gateway | load |
| InitLzReceiveTypes | authority | config.authority | — | signer |
| InitLzReceiveTypes | types_pda | `[LzReceiveTypes, gateway config]` | kar-gateway | load-or-absent / create |
| InitLzReceiveTypes | payer | any | — | signer |
| InitLzReceiveTypes | system | System | — | system |
| lz_receive mock (Anchor) | gateway_config | none | kar-gateway | load |
| lz_receive mock (Anchor) | payer | any | — | signer |
| lz_receive mock (Anchor) | endpoint_program | config.endpoint_program | — | exec |
| lz_receive mock (Anchor) | endpoint_config | mock endpoint config PDA | endpoint | foreign |
| lz_receive mock (Anchor) | clear_receipt | `[ep_clear, src_eid, sender, nonce]` | endpoint | foreign + create |
| lz_receive mock (Anchor) | system | System | — | system |
| lz_receive mock (Anchor) | passport_program | config.passport_program | — | exec |
| lz_receive mock (Anchor) | passport_config | passport config of config.passport_program | kar-passport | load |
| lz_receive mock (Anchor) | asset | message token_id | mpl-core | asset |
| lz_receive mock (Anchor) | state | message token_id | kar-passport | load-or-absent |
| lz_receive mock (Anchor) | freeze | gateway freeze PDA | — | pda |
| lz_receive mock (Anchor) | core | mpl-core | — | exec |
| lz_receive mock (Anchor) | to | message recipient | — | wallet |
| lz_receive production (Anchor) | payer | any | — | signer |
| lz_receive production (Anchor) | gateway_config | none | kar-gateway | load |
| lz_receive production (Anchor) | system | System | — | system |
| lz_receive production (Anchor) | passport_program | config.passport_program | — | exec |
| lz_receive production (Anchor) | passport_config | passport config of config.passport_program | kar-passport | load |
| lz_receive production (Anchor) | asset | message token_id | mpl-core | asset |
| lz_receive production (Anchor) | state | message token_id | kar-passport | load-or-absent |
| lz_receive production (Anchor) | freeze | gateway freeze PDA | — | pda |
| lz_receive production (Anchor) | core | mpl-core | — | exec |
| lz_receive production (Anchor) | to | message recipient | — | wallet |
| lz_receive production (Anchor) | T-clear | eight clear accounts | endpoint proves | foreign / exec |
| lz_receive production (Anchor) | peer_config | `[Peer, gateway config, src_eid]`; peer_address = sender | kar-gateway | load |
| lz_receive_types_info | oapp | gateway config | kar-gateway | load |
| lz_receive_types_info | types_pda | `[LzReceiveTypes, gateway config]` | kar-gateway | load |
| lz_receive_types_v2 | oapp | gateway config | kar-gateway | load |

Home unlock and foreign mint both bind `asset` to the `token_id` of the message. Unlock releases only a token the gateway holds and had locked ([SPEC §12.7](../contracts/SPEC.md#127-bridge-entrypoints-gateway-only), [SPEC §12.9](../contracts/SPEC.md#129-unlock--crown-jewel)). Receive adds no account.

#### kar-pro-staking (7)

| Ix | Account | Key | Owner program | Proof |
|---|---|---|---|---|
| Initialize | config | none | this program after create | create |
| Initialize | authority | any; also the create payer | — | signer |
| Initialize | system | System | — | system |
| Join | config | none | kar-pro-staking | load |
| Join | stake | verifier wallet | kar-pro-staking | load-or-absent / create |
| Join | verifier | any; stake seed, pass holder, and payer | — | signer |
| Join | pass_program | config.pass_program | — | exec |
| Join | pass_config | pass config of config.pass_program | kar-pro-pass | load |
| Join | pass_asset | pass PDA of the verifier | mpl-core | pass-asset + create |
| Join | pass_meta | pass-meta PDA of the verifier | kar-pro-pass | create |
| Join | pass_freeze | pass freeze PDA | — | pda |
| Join | core | mpl-core | — | exec |
| Join | system | System | — | system |
| Leave | config | none | kar-pro-staking | load |
| Leave | stake | verifier wallet | kar-pro-staking | load |
| Leave | verifier | stake wallet | — | signer |
| ClaimStake | config | none | kar-pro-staking | load |
| ClaimStake | stake | verifier wallet | kar-pro-staking | load |
| ClaimStake | verifier | stake wallet | — | signer |
| SetVerificationFee | config | none | kar-pro-staking | load |
| SetVerificationFee | stake | verifier wallet | kar-pro-staking | load |
| SetVerificationFee | verifier | stake wallet | — | signer |
| SetMinStakeNative | config | none | kar-pro-staking | load |
| SetMinStakeNative | authority | config.authority | — | signer |
| ClosePass | config | none | kar-pro-staking | load |
| ClosePass | stake | verifier wallet | kar-pro-staking | load |
| ClosePass | verifier | stake wallet; also the CPI payer | — | signer |
| ClosePass | pass_program | config.pass_program | — | exec |
| ClosePass | pass_config | pass config of config.pass_program | kar-pro-pass | load |
| ClosePass | pass_asset | pass PDA of the verifier | mpl-core | pass-asset |
| ClosePass | pass_meta | pass-meta PDA of the verifier | kar-pro-pass | load-or-absent |
| ClosePass | pass_freeze | pass freeze PDA | — | pda |
| ClosePass | rent_recipient | any | — | wallet |
| ClosePass | core | mpl-core | — | exec |
| ClosePass | system | System | — | system |

#### kar-pro-pass (3)

| Ix | Account | Key | Owner program | Proof |
|---|---|---|---|---|
| Initialize | config | none | this program after create | create |
| Initialize | authority | any; also the create payer | — | signer |
| Initialize | system | System | — | system |
| Mint | config | none | kar-pro-pass | load |
| Mint | staking_config | staking config of config.staking_program | kar-pro-staking | pda + signer |
| Mint | holder | any; Join supplies the verifier | — | wallet |
| Mint | asset | pass PDA of holder | mpl-core | pass-asset + create |
| Mint | meta | pass-meta PDA of holder | kar-pro-pass | load-or-absent / create |
| Mint | freeze | pass freeze PDA | — | pda |
| Mint | payer | any | — | signer |
| Mint | core | mpl-core | — | exec |
| Mint | system | System | — | system |
| ClosePass | config | none | kar-pro-pass | load |
| ClosePass | staking_config | staking config of config.staking_program | kar-pro-staking | pda + signer |
| ClosePass | asset | pass PDA of instruction holder | mpl-core | pass-asset |
| ClosePass | meta | pass-meta PDA of instruction holder | kar-pro-pass | load-or-absent |
| ClosePass | freeze | pass freeze PDA | — | pda |
| ClosePass | holder | instruction holder | — | wallet |
| ClosePass | rent_recipient | any | — | wallet |
| ClosePass | payer | any | — | signer |
| ClosePass | core | mpl-core | — | exec |
| ClosePass | system | System | — | system |

Pass `ClosePass`: nothing at the right `meta` address does not refuse the close; another address is a named refusal.

#### kar-fixed-price (29, plus appended BuyWithLimit)

Retired ordinals 1–4, 16, and 26 load no state (`none`). Ordinal 21 refuses `BuyRetired` and loads no state.

| Ix | Account | Key | Owner program | Proof |
|---|---|---|---|---|
| InitConfig | payer | any | — | signer |
| InitConfig | config | none | this program after create | create |
| InitConfig | authority | any | — | signer |
| InitConfig | platform | any non-zero | — | wallet |
| InitConfig | guardian | any non-zero | — | wallet |
| InitConfig | system | System | — | system |
| CreateAsset | — | — | — | none |
| ApproveEscrow | — | — | — | none |
| SetMayOpen | — | — | — | none |
| SetSelfEncumbrance | — | — | — | none |
| ForceSeedPriceAccount | — | — | — | none |
| Grant | owner | Core asset owner | — | signer |
| Grant | binding | none | kar-fixed-price | bind |
| Grant | asset | token_id | mpl-core | asset |
| Grant | mandate | token_id | kar-fixed-price | load-or-absent / create |
| Grant | consignment | token_id | kar-fixed-price | load-or-absent |
| Grant | custody | custody PDA of this mode | — | pda |
| Grant | system | System | — | system |
| Grant | payer | any | — | signer |
| Revoke | owner | Core asset owner | — | signer |
| Revoke | binding | none | kar-fixed-price | bind |
| Revoke | asset | token_id | mpl-core | asset |
| Revoke | mandate | token_id | kar-fixed-price | load |
| Revoke | consignment | token_id | kar-fixed-price | load-or-absent |
| OpenDirect | seller | Core asset owner | — | signer |
| OpenDirect | config | none | kar-fixed-price | load |
| OpenDirect | payment_token | lot mint; omitted on a native lot | kar-fixed-price | load |
| OpenDirect | binding | none | kar-fixed-price | bind |
| OpenDirect | passport_config | passport config of the bound passport | kar-passport | load |
| OpenDirect | asset | token_id | mpl-core | asset |
| OpenDirect | challenge | token_id | kar-passport | load-or-absent |
| OpenDirect | answer[i] | T-may, OpenConsignment | source program | answer |
| OpenDirect | consignment | token_id | kar-fixed-price | load-or-absent / create |
| OpenDirect | custody | custody PDA of this mode | — | pda |
| OpenDirect | system | System | — | system |
| OpenDirect | payer | any | — | signer |
| OpenDirect | core | mpl-core | — | exec |
| OpenDirect | T-open-answers | token_id | kar-fixed-price | create |
| OpenFromMandate | agent | mandate.agent | — | signer |
| OpenFromMandate | config | none | kar-fixed-price | load |
| OpenFromMandate | mandate | token_id | kar-fixed-price | load |
| OpenFromMandate | payment_token | mandate mint; omitted when mandate.asset is zero | kar-fixed-price | load |
| OpenFromMandate | binding | none | kar-fixed-price | bind |
| OpenFromMandate | passport_config | passport config of the bound passport | kar-passport | load |
| OpenFromMandate | asset | token_id | mpl-core | asset |
| OpenFromMandate | challenge | token_id | kar-passport | load-or-absent |
| OpenFromMandate | answer[i] | T-may, OpenConsignment | source program | answer |
| OpenFromMandate | consignment | token_id | kar-fixed-price | load-or-absent / create |
| OpenFromMandate | custody | custody PDA of this mode | — | pda |
| OpenFromMandate | system | System | — | system |
| OpenFromMandate | payer | any | — | signer |
| OpenFromMandate | core | mpl-core | — | exec |
| OpenFromMandate | T-open-answers | token_id | kar-fixed-price | create |
| SetPrice | caller | lot seller on a direct lot, lot agent on an agented lot | — | signer |
| SetPrice | consignment | token_id | kar-fixed-price | load |
| LowerFloor | caller | lot seller | — | signer |
| LowerFloor | asset | token_id | mpl-core | unread |
| LowerFloor | consignment | token_id | kar-fixed-price | load |
| LowerCommission | caller | lot agent | — | signer |
| LowerCommission | consignment | token_id | kar-fixed-price | load |
| RequestRecall | seller | lot seller | — | signer |
| RequestRecall | consignment | token_id | kar-fixed-price | load |
| RequestRecall | recall | token_id | kar-fixed-price | load-or-absent / create |
| RequestRecall | system | System | — | system |
| RequestRecall | payer | any | — | signer |
| ForceRecall | seller | lot seller | — | signer |
| ForceRecall | consignment | token_id | kar-fixed-price | load |
| ForceRecall | recall | token_id | kar-fixed-price | load |
| ForceRecall | binding | none | kar-fixed-price | bind |
| ForceRecall | passport_config | passport config of the bound passport | kar-passport | load |
| ForceRecall | asset | token_id | mpl-core | asset |
| ForceRecall | custody | custody PDA of this mode | — | pda |
| ForceRecall | recipient | lot seller | — | wallet |
| ForceRecall | payer | any | — | signer |
| ForceRecall | core | mpl-core | — | exec |
| ForceRecall | system | System | — | system |
| ForceRecall | T-close-answers | token_id | kar-fixed-price | answer |
| OwnerWithdraw | seller | lot seller | — | signer |
| OwnerWithdraw | consignment | token_id | kar-fixed-price | load |
| OwnerWithdraw | recall | token_id | kar-fixed-price | load-or-absent |
| OwnerWithdraw | binding | none | kar-fixed-price | bind |
| OwnerWithdraw | passport_config | passport config of the bound passport | kar-passport | load |
| OwnerWithdraw | asset | token_id | mpl-core | asset |
| OwnerWithdraw | custody | custody PDA of this mode | — | pda |
| OwnerWithdraw | recipient | lot seller | — | wallet |
| OwnerWithdraw | payer | any | — | signer |
| OwnerWithdraw | core | mpl-core | — | exec |
| OwnerWithdraw | system | System | — | system |
| OwnerWithdraw | T-close-answers | token_id | kar-fixed-price | answer |
| AgentWithdraw | agent | lot agent | — | signer |
| AgentWithdraw | consignment | token_id | kar-fixed-price | load |
| AgentWithdraw | recall | token_id | kar-fixed-price | load-or-absent |
| AgentWithdraw | binding | none | kar-fixed-price | bind |
| AgentWithdraw | passport_config | passport config of the bound passport | kar-passport | load |
| AgentWithdraw | asset | token_id | mpl-core | asset |
| AgentWithdraw | custody | custody PDA of this mode | — | pda |
| AgentWithdraw | recipient | lot seller | — | wallet |
| AgentWithdraw | payer | any | — | signer |
| AgentWithdraw | core | mpl-core | — | exec |
| AgentWithdraw | system | System | — | system |
| AgentWithdraw | T-close-answers | token_id | kar-fixed-price | answer |
| EnterCommitted | — | — | — | none |
| Pause | guardian | config.guardian | — | signer |
| Pause | config | none | kar-fixed-price | load |
| Unpause | authority | config.authority | — | signer |
| Unpause | config | none | kar-fixed-price | load |
| ApprovePaymentToken | authority | config.authority | — | signer |
| ApprovePaymentToken | config | none | kar-fixed-price | load |
| ApprovePaymentToken | mint | mint key | Token or Token-2022 | mint |
| ApprovePaymentToken | payment_token | mint | kar-fixed-price | load-or-absent / create |
| ApprovePaymentToken | system | System | — | system |
| ApprovePaymentToken | payer | any | — | signer |
| RevokePaymentToken | caller | config.guardian or config.authority | — | signer |
| RevokePaymentToken | config | none | kar-fixed-price | load |
| RevokePaymentToken | payment_token | mint | kar-fixed-price | load |
| Buy | — | — | — | none (`BuyRetired`) |
| BuyWithLimit | buyer | any | — | signer |
| BuyWithLimit | config | none | kar-fixed-price | load |
| BuyWithLimit | consignment | token_id | kar-fixed-price | load |
| BuyWithLimit | binding | none | kar-fixed-price | bind |
| BuyWithLimit | passport_config | passport config of the bound passport | kar-passport | load |
| BuyWithLimit | asset | token_id | mpl-core | asset |
| BuyWithLimit | custody | custody PDA of this mode | — | pda |
| BuyWithLimit | platform | config.platform_recipient | — | wallet |
| BuyWithLimit | seller | lot seller | — | wallet |
| BuyWithLimit | agent | lot agent | — | wallet |
| BuyWithLimit | recall | token_id | kar-fixed-price | load-or-absent |
| BuyWithLimit | system | System | — | system |
| BuyWithLimit | payer | any | — | signer |
| BuyWithLimit | escrow | token_id | kar-fixed-price | pda / create |
| BuyWithLimit | core | mpl-core | — | exec |
| BuyWithLimit | T-close-answers | token_id | kar-fixed-price | answer |
| BuyWithLimit | payment_token | lot mint; USD lots only | kar-fixed-price | load |
| BuyWithLimit | price_acc | feed of that payment-token record; USD lots only | admitted price program | price |
| BuyWithLimit | T-buy-pull | token lots only | mint’s token program | token / mint / exec |
| BuyWithLimit | T-buy-payout | token lots only | this program / mint’s token program | T-leg |
| SetSettlementNote | caller | lot seller on a direct lot, lot agent on an agented lot | — | signer |
| SetSettlementNote | consignment | token_id | kar-fixed-price | load |
| SetSettlementNote | note | token_id | kar-fixed-price | load-or-absent / create |
| SetSettlementNote | system | System | — | system |
| SetSettlementNote | payer | any | — | signer |
| ConfirmExternalPayment | caller | lot seller or lot agent | — | signer |
| ConfirmExternalPayment | consignment | token_id | kar-fixed-price | load |
| ConfirmExternalPayment | note | token_id | kar-fixed-price | load |
| ConfirmExternalPayment | recall | token_id | kar-fixed-price | load-or-absent |
| ConfirmExternalPayment | binding | none | kar-fixed-price | bind |
| ConfirmExternalPayment | passport_config | passport config of the bound passport | kar-passport | load |
| ConfirmExternalPayment | asset | token_id | mpl-core | asset |
| ConfirmExternalPayment | custody | custody PDA of this mode | — | pda |
| ConfirmExternalPayment | buyer | instruction buyer | — | wallet |
| ConfirmExternalPayment | payer | any | — | signer |
| ConfirmExternalPayment | core | mpl-core | — | exec |
| ConfirmExternalPayment | system | System | — | system |
| ConfirmExternalPayment | T-close-answers | token_id | kar-fixed-price | answer |
| WithdrawClaim | recipient | any | — | signer |
| WithdrawClaim | claim | `[claim, recipient, mint]` | kar-fixed-price | load |
| WithdrawClaim | claim_ata | `[claim-ata, recipient, mint]`; authority = claim PDA | mint’s token program | token |
| WithdrawClaim | dest_ata | recipient + mint; authority = recipient | mint’s token program | token |
| WithdrawClaim | mint | mint of the claim | Token or Token-2022 | mint |
| WithdrawClaim | token_program | mint.owner | — | exec |
| ForceRecallRequestedAt | authority | config.authority | — | signer |
| ForceRecallRequestedAt | config | none | kar-fixed-price | load |
| ForceRecallRequestedAt | recall | token_id | kar-fixed-price | load |
| BindPassportProgram | authority | config.authority | — | signer |
| BindPassportProgram | config | none | kar-fixed-price | load |
| BindPassportProgram | binding | none | kar-fixed-price | create |
| BindPassportProgram | passport_program | executable | — | exec |
| BindPassportProgram | system | System | — | system |
| BindPassportProgram | payer | any | — | signer |
| SetGuardian | authority | config.authority | — | signer |
| SetGuardian | config | none | kar-fixed-price | load |

#### kar-ascending (34)

Retired ordinals 1–5 and 31 load no state. Ordinals 8–10 refuse by name and load no state.

| Ix | Account | Key | Owner program | Proof |
|---|---|---|---|---|
| InitConfig | payer | any | — | signer |
| InitConfig | config | none | this program after create | create |
| InitConfig | authority | any | — | signer |
| InitConfig | platform | any non-zero | — | wallet |
| InitConfig | guardian | any non-zero | — | wallet |
| InitConfig | forfeit | any non-zero | — | wallet |
| InitConfig | system | System | — | system |
| CreateAsset | — | — | — | none |
| ApproveEscrow | — | — | — | none |
| SetMayOpen | — | — | — | none |
| SetVerified | — | — | — | none |
| SetSelfEncumbrance | — | — | — | none |
| ForceAssetOwner | — | — | — | none |
| Grant | owner | Core asset owner | — | signer |
| Grant | binding | none | kar-ascending | bind |
| Grant | asset | token_id | mpl-core | asset |
| Grant | mandate | token_id | kar-ascending | load-or-absent / create |
| Grant | consignment | token_id | kar-ascending | load-or-absent |
| Grant | custody | custody PDA of this mode | — | pda |
| Grant | system | System | — | system |
| Grant | payer | any | — | signer |
| Revoke | owner | Core asset owner | — | signer |
| Revoke | binding | none | kar-ascending | bind |
| Revoke | asset | token_id | mpl-core | asset |
| Revoke | mandate | token_id | kar-ascending | load |
| Revoke | consignment | token_id | kar-ascending | load-or-absent |
| OpenDirect | — | — | — | none |
| OpenFromMandate | — | — | — | none |
| SetPrice | — | — | — | none |
| OpenAscendingDirect | seller | Core asset owner | — | signer |
| OpenAscendingDirect | config | none | kar-ascending | load |
| OpenAscendingDirect | payment_token | lot mint; omitted on a native lot | kar-ascending | load |
| OpenAscendingDirect | binding | none | kar-ascending | bind |
| OpenAscendingDirect | passport_config | passport config of the bound passport | kar-passport | load |
| OpenAscendingDirect | asset | token_id | mpl-core | asset |
| OpenAscendingDirect | challenge | token_id | kar-passport | load-or-absent |
| OpenAscendingDirect | answer[i] | T-may, OpenConsignment | source program | answer |
| OpenAscendingDirect | passport_state | token_id | kar-passport | load |
| OpenAscendingDirect | consignment | token_id | kar-ascending | load-or-absent / create |
| OpenAscendingDirect | custody | custody PDA of this mode | — | pda |
| OpenAscendingDirect | system | System | — | system |
| OpenAscendingDirect | payer | any | — | signer |
| OpenAscendingDirect | core | mpl-core | — | exec |
| OpenAscendingDirect | stake_answer | seller wallet | staking program named in config | stake |
| OpenAscendingDirect | staking_program | config.staking_program | — | exec |
| OpenAscendingDirect | auction | token_id | kar-ascending | load-or-absent / create |
| OpenAscendingFromMandate | agent | mandate.agent | — | signer |
| OpenAscendingFromMandate | config | none | kar-ascending | load |
| OpenAscendingFromMandate | mandate | token_id | kar-ascending | load |
| OpenAscendingFromMandate | payment_token | mandate mint; omitted when mandate.asset is zero | kar-ascending | load |
| OpenAscendingFromMandate | binding | none | kar-ascending | bind |
| OpenAscendingFromMandate | passport_config | passport config of the bound passport | kar-passport | load |
| OpenAscendingFromMandate | asset | token_id | mpl-core | asset |
| OpenAscendingFromMandate | challenge | token_id | kar-passport | load-or-absent |
| OpenAscendingFromMandate | answer[i] | T-may, OpenConsignment | source program | answer |
| OpenAscendingFromMandate | passport_state | token_id | kar-passport | load |
| OpenAscendingFromMandate | consignment | token_id | kar-ascending | load-or-absent / create |
| OpenAscendingFromMandate | custody | custody PDA of this mode | — | pda |
| OpenAscendingFromMandate | system | System | — | system |
| OpenAscendingFromMandate | payer | any | — | signer |
| OpenAscendingFromMandate | core | mpl-core | — | exec |
| OpenAscendingFromMandate | stake_answer | agent wallet | staking program named in config | stake |
| OpenAscendingFromMandate | staking_program | config.staking_program | — | exec |
| OpenAscendingFromMandate | auction | token_id | kar-ascending | load-or-absent / create |
| Bid | bidder | any except lot seller and lot agent | — | signer |
| Bid | config | none | kar-ascending | load |
| Bid | consignment | token_id | kar-ascending | load |
| Bid | auction | token_id | kar-ascending | load |
| Bid | hold | token_id | kar-ascending | load-or-absent |
| Bid | escrow | token_id | kar-ascending | pda / create |
| Bid | system | System | — | system |
| Bid | payer | any | — | signer |
| Bid | bidder_ata | bidder + lot mint; authority = bidder; token lots only | mint’s token program | token |
| Bid | escrow_ata | escrow PDA + lot mint; authority = escrow PDA; token lots only | mint’s token program | escrow-token |
| Bid | mint | lot mint; token lots only | Token or Token-2022 | mint |
| Bid | token_program | mint.owner; token lots only | — | exec |
| Bid | T-bid-refund | outbid only | this program / mint’s token program | wallet / payout / create |
| Settle | caller | any | — | wallet |
| Settle | consignment | token_id | kar-ascending | load |
| Settle | auction | token_id | kar-ascending | load |
| Settle | hold | token_id | kar-ascending | load-or-absent / create |
| Settle | binding | none | kar-ascending | bind |
| Settle | passport_config | passport config of the bound passport | kar-passport | load |
| Settle | asset | token_id | mpl-core | asset |
| Settle | custody | custody PDA of this mode | — | pda |
| Settle | buyer | auction highest bidder | — | wallet |
| Settle | escrow | token_id | kar-ascending | pda |
| Settle | system | System | — | system |
| Settle | payer | any | — | signer |
| Settle | core | mpl-core | — | exec |
| Settle | T-settle-answers | token_id | kar-ascending | create |
| Settle | escrow_ata | escrow PDA + lot mint; authority = escrow PDA; token lots only | mint’s token program | escrow-token |
| ConfirmReceipt | buyer | hold.buyer | — | signer |
| ConfirmReceipt | config | none | kar-ascending | load |
| ConfirmReceipt | consignment | token_id | kar-ascending | load |
| ConfirmReceipt | hold | token_id | kar-ascending | load |
| ConfirmReceipt | challenge | token_id | kar-ascending | load-or-absent |
| ConfirmReceipt | escrow | token_id | kar-ascending | pda |
| ConfirmReceipt | platform | config.platform_recipient | — | wallet |
| ConfirmReceipt | seller | lot seller | — | wallet |
| ConfirmReceipt | agent | lot agent | — | wallet |
| ConfirmReceipt | system | System | — | system |
| ConfirmReceipt | payer | any | — | signer |
| ConfirmReceipt | binding | none | kar-ascending | bind |
| ConfirmReceipt | passport_config | passport config of the bound passport | kar-passport | load |
| ConfirmReceipt | T-close-answers | token_id | kar-ascending | answer |
| ConfirmReceipt | T-auction-payout | token lots only | this program / mint’s token program | escrow-token / mint / exec / T-leg |
| ReleaseFunds | caller | any | — | wallet |
| ReleaseFunds | config | none | kar-ascending | load |
| ReleaseFunds | consignment | token_id | kar-ascending | load |
| ReleaseFunds | hold | token_id | kar-ascending | load |
| ReleaseFunds | challenge | token_id | kar-ascending | load-or-absent |
| ReleaseFunds | escrow | token_id | kar-ascending | pda |
| ReleaseFunds | platform | config.platform_recipient | — | wallet |
| ReleaseFunds | seller | lot seller | — | wallet |
| ReleaseFunds | agent | lot agent | — | wallet |
| ReleaseFunds | system | System | — | system |
| ReleaseFunds | payer | any | — | signer |
| ReleaseFunds | binding | none | kar-ascending | bind |
| ReleaseFunds | passport_config | passport config of the bound passport | kar-passport | load |
| ReleaseFunds | T-close-answers | token_id | kar-ascending | answer |
| ReleaseFunds | T-auction-payout | token lots only | this program / mint’s token program | escrow-token / mint / exec / T-leg |
| CompleteReversal | buyer | hold.buyer | — | signer |
| CompleteReversal | config | none | kar-ascending | load |
| CompleteReversal | consignment | token_id | kar-ascending | load |
| CompleteReversal | hold | token_id | kar-ascending | load |
| CompleteReversal | binding | none | kar-ascending | bind |
| CompleteReversal | passport_config | passport config of the bound passport | kar-passport | load |
| CompleteReversal | asset | token_id | mpl-core | asset |
| CompleteReversal | seller | lot seller | — | wallet |
| CompleteReversal | escrow | token_id | kar-ascending | pda |
| CompleteReversal | system | System | — | system |
| CompleteReversal | payer | any | — | signer |
| CompleteReversal | core | mpl-core | — | exec |
| CompleteReversal | T-close-answers | token_id | kar-ascending | answer |
| CompleteReversal | T-reversal-refund | token lots only | this program / mint’s token program | payout / escrow-token / mint / exec / create |
| AbandonReversal | caller | any | — | wallet |
| AbandonReversal | config | none | kar-ascending | load |
| AbandonReversal | consignment | token_id | kar-ascending | load |
| AbandonReversal | hold | token_id | kar-ascending | load |
| AbandonReversal | escrow | token_id | kar-ascending | pda |
| AbandonReversal | platform | config.platform_recipient | — | wallet |
| AbandonReversal | seller | lot seller | — | wallet |
| AbandonReversal | agent | lot agent | — | wallet |
| AbandonReversal | system | System | — | system |
| AbandonReversal | payer | any | — | signer |
| AbandonReversal | binding | none | kar-ascending | bind |
| AbandonReversal | passport_config | passport config of the bound passport | kar-passport | load |
| AbandonReversal | T-close-answers | token_id | kar-ascending | answer |
| AbandonReversal | T-auction-payout | token lots only | this program / mint’s token program | escrow-token / mint / exec / T-leg |
| OpenChallenge | challenger | hold.buyer | — | signer |
| OpenChallenge | config | none | kar-ascending | load |
| OpenChallenge | consignment | token_id | kar-ascending | load |
| OpenChallenge | hold | token_id | kar-ascending | load |
| OpenChallenge | challenge | token_id | kar-ascending | load-or-absent / create |
| OpenChallenge | system | System | — | system |
| OpenChallenge | payer | any | — | signer |
| WithdrawChallenge | challenger | challenge.challenger | — | signer |
| WithdrawChallenge | config | none | kar-ascending | load |
| WithdrawChallenge | consignment | token_id | kar-ascending | load |
| WithdrawChallenge | hold | token_id | kar-ascending | load |
| WithdrawChallenge | challenge | token_id | kar-ascending | load |
| JudgeChallenge | judge | qualified verifier; not buyer, seller, or agent | — | signer |
| JudgeChallenge | config | none | kar-ascending | load |
| JudgeChallenge | consignment | token_id | kar-ascending | load |
| JudgeChallenge | hold | token_id | kar-ascending | load |
| JudgeChallenge | challenge | token_id | kar-ascending | load |
| JudgeChallenge | bond_recipient | dispute disposition recipient | — | wallet |
| JudgeChallenge | stake_answer | judge wallet | staking program named in config | stake |
| JudgeChallenge | staking_program | config.staking_program | — | exec |
| JudgeChallenge | escrow | token_id | kar-ascending | pda |
| JudgeChallenge | platform | config.platform_recipient | — | wallet |
| JudgeChallenge | seller | lot seller | — | wallet |
| JudgeChallenge | agent | lot agent | — | wallet |
| JudgeChallenge | system | System | — | system |
| JudgeChallenge | payer | any | — | signer |
| JudgeChallenge | binding | none | kar-ascending | bind |
| JudgeChallenge | passport_config | passport config of the bound passport | kar-passport | load |
| JudgeChallenge | T-close-answers | token_id | kar-ascending | answer |
| JudgeChallenge | T-auction-payout | token lots only; when the judgment pays | this program / mint’s token program | escrow-token / mint / exec / T-leg |
| ConcludeChallenge | caller | any | — | wallet |
| ConcludeChallenge | config | none | kar-ascending | load |
| ConcludeChallenge | consignment | token_id | kar-ascending | load |
| ConcludeChallenge | hold | token_id | kar-ascending | load |
| ConcludeChallenge | challenge | token_id | kar-ascending | load |
| ConcludeChallenge | bond_recipient | dispute disposition recipient | — | wallet |
| ConcludeChallenge | escrow | token_id | kar-ascending | pda |
| ConcludeChallenge | platform | config.platform_recipient | — | wallet |
| ConcludeChallenge | seller | lot seller | — | wallet |
| ConcludeChallenge | agent | lot agent | — | wallet |
| ConcludeChallenge | system | System | — | system |
| ConcludeChallenge | payer | any | — | signer |
| ConcludeChallenge | binding | none | kar-ascending | bind |
| ConcludeChallenge | passport_config | passport config of the bound passport | kar-passport | load |
| ConcludeChallenge | T-close-answers | token_id | kar-ascending | answer |
| ConcludeChallenge | T-auction-payout | token lots only; when expiry pays | this program / mint’s token program | escrow-token / mint / exec / T-leg |
| ApprovePaymentToken | authority | config.authority | — | signer |
| ApprovePaymentToken | config | none | kar-ascending | load |
| ApprovePaymentToken | mint | mint key | Token or Token-2022 | mint |
| ApprovePaymentToken | payment_token | mint | kar-ascending | load-or-absent / create |
| ApprovePaymentToken | system | System | — | system |
| ApprovePaymentToken | payer | any | — | signer |
| RevokePaymentToken | caller | config.guardian or config.authority | — | signer |
| RevokePaymentToken | config | none | kar-ascending | load |
| RevokePaymentToken | payment_token | mint | kar-ascending | load |
| WithdrawClaim | recipient | any | — | signer |
| WithdrawClaim | claim | `[claim, recipient, mint]` | kar-ascending | load |
| WithdrawClaim | claim_ata | `[claim-ata, recipient, mint]`; authority = claim PDA | mint’s token program | token |
| WithdrawClaim | dest_ata | recipient + mint; authority = recipient | mint’s token program | token |
| WithdrawClaim | mint | mint of the claim | Token or Token-2022 | mint |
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
| BindPassportProgram | payer | any | — | signer |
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
| kar-passport | 327 520 | 277 304 ([s8 mint admission](../ops/deploys/archive/s8-mint-admission-devnet-upgrade.md)) | 50 216 |
| kar-gateway | 279 880 | 245 696 ([s8-e](../ops/deploys/archive/s8-e-devnet-upgrade.md), 23 Sep 2026) | 34 184 |
| kar-pro-staking | 134 480 | 108 584 (s8-e) | 25 896 |
| kar-pro-pass | 185 680 | 148 184 (s8-e) | 37 496 |
| kar-fixed-price | 465 990 | 372 792 (s8-e) | 93 198 |
| kar-ascending | 503 830 | 403 064 (s8-e) | 100 766 |

S9-B2 upgraded the gateway on 7 Sep 2026 to 223 904 bytes. That size is earlier than S8-E, so 245 696 is the last shipped gateway size.

On-disk `svm/target/deploy-v3` ELFs at 14:58:58Z, not rebuilt: passport 277 304, gateway 245 648, staking 108 584, pass 148 184, fixed-price 375 592, ascending 404 560. Those files are not the source of this ADR. The implementation remeasures shipping ELF size on its head. Every last shipped size fits its live capacity.

Compute baseline, re-read at 14:58:58Z from [`svm/lab/RESULTS.md`](../../svm/lab/RESULTS.md) S7a: foreign-mint receive 73 159 CU against pin 139 638 (headroom 66 479); heaviest Buy 56 103 CU. Address, owner, and discriminator checks add work and no receive account. The implementation remeasures receive, settle, and purchase; receive stays at or below 139 638. If the implementation exceeds that pin or a program’s capacity, it stops and reports before any other change.

### i. SPEC changes (follow-up text, not edited here)

- A loading norm next to §13.7a, generalising the §13.7 answer proof to every commercial program account.
- D-01: a payout token account stands at the associated token address; another address is refused; at that address authority, freeze and the other listed facts decide reachability.
- D-22: payout recipient accounts include the associated token account of each non-zero SPL leg.
- D-30: the token program invoked is the owner of the admitted mint; token accounts bind mint and authority.
- D-44 and D-45: mode custody and settlement load lot, mandate, hold, challenge, escrow, and config through the owner named here.
- Part I and §13.14: purchase spending limit on both VMs; native EVM `WrongValue` remains.
- SVM cells of the commerce invariant index: account binding and purchase limit.
- Fixed-price `EnterCommitted` refuses by name.

### j. Reindex

Not required. SVM ingest reads `Program data:` logs ([`lib/svm/parse-transaction-ingest.ts:107`](../../lib/svm/parse-transaction-ingest.ts)), not instruction bytes. `Bought` field order stays. A Ponder indexing identity changes with schema, handlers, registry, or lockfile ([`docs/indexer/OPERATIONS.md:5`](../../docs/indexer/OPERATIONS.md)).

## Rejected alternatives and why

A check in each instruction. Rejected: the rule would depend on each author and each review, and nothing would fail when one load is forgotten.

Pass the price the buyer saw. Rejected: for a lot priced in USD the price stays the same while the charge follows the feed, so tokens would need a third variant.

## Consequences

- `kargain-account-load` is the only decoder and the only creator of commercial program state, and the only reader of commercial Core assets and token accounts.
- The binding table is the review checklist for the six programs and for later instructions.
- `Buy` refuses by name. Purchase uses `BuyWithLimit`. `EnterCommitted` refuses by name.
- Policy reads `state.manifest.json` after that census lists every program-owned record.
- Follow-up work, by content: one implementation PR for the Solana programs, then the six-program upgrade and `SetGuardian`. The EVM purchase is a later unit with the next EVM contract set. Product purchase screens send the spending limit.
- Tests the implementation adds: for each instruction, an account of another key and an account of another program are refused, and the right account passes; for the purchase, a limit equal to the charge passes and a lower one is refused, for a SOL lot, a token lot, and a USD lot. Each rule has a `cargo test`. A stand run is added to it, not a replacement ([SPEC I.5](../contracts/SPEC.md#i5-commerce-modes-fixedpriceconsignment--ascendingconsignment)).
- If the implementation exceeds the receive pin or a program’s capacity, it stops and reports before any other change.

## Status

Accepted. The maintainer's merge of this ADR PR is the acceptance.
