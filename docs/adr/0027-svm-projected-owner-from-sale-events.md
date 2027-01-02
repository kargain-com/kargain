# 0027 — Solana projected passport owner follows stored sale events

## Context

After a Solana sale the Core asset belongs to the buyer. The index still names the seller, so the passport stays on the seller profile and is missing from the buyer's. Profile lists read projected `owner` ([`src/api/index.ts:354-357`](../../src/api/index.ts), [`src/lib/ponder-passport-entity.ts:142-144`](../../src/lib/ponder-passport-entity.ts)).

The entity projector writes Solana `owner` only from `KarPassport` events. It skips every other contract ([`lib/svm/passport-entity-projection.ts:196`](../../lib/svm/passport-entity-projection.ts)). Decode also happens only for `KarPassport` ([`lib/svm/project-raw-to-projection.ts:189-209`](../../lib/svm/project-raw-to-projection.ts)). Mint and bridge-mint write `to`; `Transfer` writes `to` and skips a mint from the zero key (`passport-entity-projection.ts:204-247`). `kar-passport` emits `Transfer` only from `TransferPassport` ([`svm/programs/kar-passport/src/entrypoint.rs:1435-1438`](../../svm/programs/kar-passport/src/entrypoint.rs)).

Both sale programs move the Core asset with `TransferV1` through [`svm/crates/kargain-consignment-base/src/core_custody.rs`](../../svm/crates/kargain-consignment-base/src/core_custody.rs). They emit sale events, not a `KarPassport` `Transfer`. Those sale rows are already stored: ingest follows both programs ([`lib/svm/ingest-config.ts:66-76`](../../lib/svm/ingest-config.ts)); raw `contractName` is `FixedPriceConsignment` or `AscendingConsignment` ([`lib/svm/event-discriminators.ts:28-29`](../../lib/svm/event-discriminators.ts)).

The projection is rebuilt from `kargain_svm_raw` without a chain read ([ADR 0005](./0005-svm-raw-never-dropped.md), [SPEC §I.13.12](../contracts/SPEC.md#1312-indexer-projection-rebuild)). `svm-ingest` replays raw at every start ([`svm-ingest/main.ts:37-39`](../../svm-ingest/main.ts)). Startup replay replaces one namespace's rows ([`svm-ingest/projection-rebuild.ts:51-66`](../../svm-ingest/projection-rebuild.ts)); the ops path drops the projection schema and fills from raw (`projection-rebuild.ts:82-96`). Live writing calls [`projectStructuredPayload`](../../lib/svm/project-raw-to-projection.ts) ([`svm-ingest/projection-projector.ts:53`](../../svm-ingest/projection-projector.ts)). Start replay and ops rebuild call `projectStructuredPayloadsOrderedWithState`, which folds each row through that same `projectStructuredPayload` (`project-raw-to-projection.ts:268`). A throw from the fold fails start (`main.ts:121-123` exits 1).

EVM already updates `passport.owner` from `KarPassport:Transfer` ([`src/index.ts:393-403`](../../src/index.ts)). Opening a lot `transferFrom`s the passport into the sale contract ([`contracts/FixedPriceConsignment.sol:330-331`](../../contracts/FixedPriceConsignment.sol), [`contracts/AscendingConsignment.sol:655-656`](../../contracts/AscendingConsignment.sol)). A buy releases custody, then emits `Bought` (`FixedPriceConsignment.sol:250-252`). On EVM a live lot therefore stores the sale contract as owner. On Solana a live lot stores the custody PDA as Core owner ([SPEC D-25](../contracts/SPEC.md)).

SPEC D-28 is structured event encoding (name, field order, payload) ([SPEC D-28](../contracts/SPEC.md)). Rebuild-from-raw is ADR 0005 and SPEC §I.13.12, not D-28.

The page strip is a later change. On this base it hides itself when it has fewer than two cells ([`components/passport/passport-data-strip.tsx:104`](../../components/passport/passport-data-strip.tsx)). Its owner cell uses projected `passport.owner` through [`resolvePassportCustody`](../../lib/marketplace/passport-custody.ts) ([`components/passport/passport-detail-view.tsx:114-120`](../../components/passport/passport-detail-view.tsx)). SVM SSR does not overlay a Core owner: `confirmOwnerOnChain` returns the index owner when the namespace is not EVM ([`lib/passport/fetch-passport-detail.ts:282-283`](../../lib/passport/fetch-passport-detail.ts)). The HTTP observation in #202 is not re-measured here; this code path is.

Projector files sit outside the Ponder indexing and executable closure (`collectPonderGraph`). [`lib/passport/trust-fields.ts`](../../lib/passport/trust-fields.ts) sits inside it, because [`src/index.ts:28-35`](../../src/index.ts) imports it. `src/` does not import the projector.

## Decision

One owner writes Solana projected `passport.owner`: the entity projector, from stored events only. Live fold and rebuild stay that same path. No chain read at write time.

Events that **change** the projected owner:

| Event | New projected owner |
|---|---|
| `KarPassport` `PassportMinted`, `PassportBridgeMinted` | `to` (already in force) |
| `KarPassport` `Transfer` | `to`, skip mint-from-zero (already in force) |
| `FixedPriceConsignment` `Bought` | `buyer` ([`events.manifest.json:839-865`](../../svm/crates/kargain-events/events.manifest.json)) |
| `FixedPriceConsignment` `ExternalPaymentConfirmed` | `buyer` (`events.manifest.json:1129-1150`) |
| `AscendingConsignment` `Settled` | `buyer` (`events.manifest.json:798-824`) |
| `AscendingConsignment` `ReversalCompleted` | seller from the latest stored `AscendingConsignment` `ConsignmentOpened` for that `tokenId` |

`ReversalCompleted` carries `tokenId` and `buyer` only (`events.manifest.json:757-773`). The Core move is buyer → seller ([`svm/programs/kar-ascending/src/ix.rs:2047-2056`](../../svm/programs/kar-ascending/src/ix.rs)). `FixedPriceConsignment` also emits `ConsignmentOpened`; that row is not the reversal seller.

Sale-program payloads are decoded on this same fold. Today a payload that cannot be decoded becomes `null` and the fold continues (`project-raw-to-projection.ts:196-204`). A throw from one stored row would fail the start replay on every boot, because raw is never rewritten.

When a stored sale event of the table cannot be used — the payload does not decode, a required owner field is absent, or `ReversalCompleted` has no stored `AscendingConsignment` `ConsignmentOpened.seller` — the fold keeps the last projected `owner`, invents no address, and does not throw. It returns a refusal with the raw event id and a named cause. Live writing, start replay, and ops rebuild produce that same row and that same refusal. `svm-ingest` reports each refusal. A refusal never stops the service. `kargain_svm_raw.ingest_refusal` stays the ingest vocabulary; this rule adds no table and no column.

While a lot is open, the projected owner **stays the seller**. Open, withdraw, and recall move the Core asset. This rule does not write those moves. EVM stores the sale contract as owner during a live lot. The later lots projection (#179) may switch Solana to that listed-lot behaviour. Until then the seller profile still lists the passport.

The custody account, the sale program id, and a contract address are never written as the projected owner under this rule.

### Every sale instruction that moves the passport

Custody helpers are the sole Core move. After each move the table names the Core owner and the projected owner under this rule.

#### `kar-fixed-price`

Live purchase is `BuyWithLimit`. Ordinal `Buy` refuses `BuyRetired` ([`svm/programs/kar-fixed-price/src/ix.rs:125-126`](../../svm/programs/kar-fixed-price/src/ix.rs), `:302-303`). The purchase handler is `buy` at `:1466`.

| Instruction | Move | Event | Core owner after | Projected owner after |
|---|---|---|---|---|
| `OpenDirect` | `transfer_owner_to_custody` [`ix.rs:855`](../../svm/programs/kar-fixed-price/src/ix.rs) | `ConsignmentOpened` `:891` | custody PDA | seller (unchanged) |
| `OpenFromMandate` | `transfer_delegate_to_custody` `:973` | `ConsignmentOpened` `:1007` | custody PDA | seller (unchanged) |
| `ForceRecall` | `transfer_custody_to_recipient` `:1201` | `ConsignmentClosed` Recalled `:1223-1226` | seller | seller (unchanged) |
| `OwnerWithdraw` | `transfer_custody_to_recipient` `:1289` | `ConsignmentClosed` Returned `:1310-1313` | seller | seller (unchanged) |
| `AgentWithdraw` | `transfer_custody_to_recipient` `:1352` | `ConsignmentClosed` Returned `:1373-1376` | seller | seller (unchanged) |
| `BuyWithLimit` | `transfer_custody_to_recipient` `:1666` | `Bought` `:1751-1756` | buyer | buyer |
| `ConfirmExternalPayment` | `transfer_custody_to_recipient` `:2279` | `ExternalPaymentConfirmed` `:2304-2308` | buyer | buyer |

`ConsignmentClosed` carries `tokenId` and `reason` only (`events.manifest.json:913-929`). It does not name the new owner. This rule never wrote the custody PDA as owner, so a return can leave the projected seller in place. Buy and external confirmation also emit `ConsignmentClosed` (`ix.rs:1770`, `:2311`); the owner change is `Bought.buyer` or `ExternalPaymentConfirmed.buyer`.

#### `kar-ascending`

| Instruction | Move | Event | Core owner after | Projected owner after |
|---|---|---|---|---|
| `OpenAscendingDirect` | `transfer_owner_to_custody` [`ix.rs:1320`](../../svm/programs/kar-ascending/src/ix.rs) | `ConsignmentOpened` `:1357` | custody PDA | seller (unchanged) |
| `OpenAscendingFromMandate` | `transfer_delegate_to_custody` `:1467` | `ConsignmentOpened` `:1502` | custody PDA | seller (unchanged) |
| `Settle` | `transfer_custody_to_recipient` `:1799` | `Settled` `:1831-1836` | buyer | buyer |
| `CompleteReversal` | `transfer_owner_to_recipient` `:2047` | `ReversalCompleted` `:2108` | seller | seller from `AscendingConsignment` `ConsignmentOpened.seller` |

`Settle` refuses `NotBinding` when `ends_at == 0` (`ix.rs:1726-1728`). SVM Ascending has no `OwnerWithdraw`, `ForceRecall`, or `AgentWithdraw`. Those EVM exits live on [`ConsignmentBase.sol:290-302`](../../contracts/lib/ConsignmentBase.sol) and [`Recall.sol:45-53`](../../contracts/lib/Recall.sol). An auction with no bid has no SVM instruction that returns the Core asset.

The #202 table listed the four sale events that name a buyer or a reversal. It omitted open, withdraw, and recall. Those moves do emit `ConsignmentOpened` or `ConsignmentClosed`. They do not change the projected owner under this rule.

## One rejected alternative and why

Read the Core asset when the projection is written. Rejected: rebuild from raw would then need a chain read, which [ADR 0005](./0005-svm-raw-never-dropped.md) and [SPEC §I.13.12](../contracts/SPEC.md#1312-indexer-projection-rebuild) forbid.

## Consequences

The later implementation changes the projector, not the programs, not the Ponder schema, and not EVM `KarPassport:Transfer`. Both Ponder indexing identities stay unchanged only if the sale-owner fold stays in projector modules that `collectPonderGraph` does not include. Putting that fold in [`lib/passport/trust-fields.ts`](../../lib/passport/trust-fields.ts) would change those identities.

The same implementation, after this ADR is accepted:

- Writes projected owner from the events in the Decision table. A return to the seller leaves the owner unchanged.
- Passport page: always shows who owns the passport, from [`lib/passport/passport-holder.ts`](../../lib/passport/passport-holder.ts) (`usePassportHolder`). While the chain has not answered, the index owner is not presented as confirmed. While a sale holds the passport, in a lot or an auction, the cell says Seller and names the seller. A contract, program, or custody account is never named as the owner. EVM listed-lot display stays Seller, including auctions.
- One function answers whether a sale holds the passport. Today `passportHeldByModeCustody` compares EVM mode contracts and SVM custody PDAs ([`lib/passport/passport-holder.ts:548-575`](../../lib/passport/passport-holder.ts)). `resolvePassportCustody` compares program and contract ids ([`lib/marketplace/passport-custody.ts:35-57`](../../lib/marketplace/passport-custody.ts)) and already iterates both modes ([`lib/commerce/mode.ts:26`](../../lib/commerce/mode.ts)). Its test plants the SVM program id as holder ([`test/passport-custody.test.ts:64-76`](../../test/passport-custody.test.ts)). A live Solana lot holds the custody PDA, so that compare never fires. The page passes only a fixed-price listing ([`lib/passport/fetch-passport-detail.ts:444-446`](../../lib/passport/fetch-passport-detail.ts)), so an EVM auction can show the auction contract as Owner.
- Without a lot, the contact block speaks of the owner. Today it still says seller ([`listing-detail-client-island.tsx:151-155`](../../components/marketplace/listing-detail-client-island.tsx), [`seller-contact-button.tsx:60`](../../components/marketplace/seller-contact-button.tsx)).
- Removes unused [`PassportInstrumentReadouts`](../../components/passport/passport-instrument-readouts.tsx) and its rows in [`docs/design-spec.md`](../design-spec.md). Its test covers explorer URL helpers only ([`test/passport-instrument-readouts-policy.test.ts`](../../test/passport-instrument-readouts-policy.test.ts)); those cases move to the test of the links' owner.

Replay tests already exist ([`test/svm-projection-replay.test.ts`](../../test/svm-projection-replay.test.ts)). Their fixtures have no sale events. The stand asserts Core owner after buy and settle. New sale-owner cases land with that implementation, not in a separate harness PR: the replay harness already proves live fold equals rebuild. Named cases: mint → open → buy → the buyer opens again → second buyer; external confirmation; auction settle; completed reversal; withdrawal; a sale event that cannot be decoded; `ReversalCompleted` without a stored `AscendingConsignment` `ConsignmentOpened.seller`. Owner after every step, equal for live and rebuild. The two refusal cases keep the last owner, return the event id and cause, and leave the service running. The stand compares projected owner with the Core asset after each sale. Red on a plant: a table event ignored; the seller written after `Bought`; the strip hidden with one cell; the owner taken from the index; the custody account shown as the owner; a refusal that throws.

Rollback: the previous `svm-ingest` image replays the previous rows from raw. No schema drop of `kargain_svm_raw`.

Docs the implementation updates:

- [`docs/indexer/README.md`](../indexer/README.md): SVM projected owner versus EVM sale-contract owner while a lot is open. The S7c-2 sentence "no passport entity UNION" (`README.md:38`) is stale; entity UNION is S7c-4 ([`docs/indexer/MIGRATION-V2.md:21`](../indexer/MIGRATION-V2.md)). Line 21 still names `deployments/svm-{eid}.json`; runtime addresses come from [`lib/web3/commercial-active.ts`](../../lib/web3/commercial-active.ts).
- [`docs/design-spec.md`](../design-spec.md) §4.14 and §12.6: page owner cell; unused instrument readouts. §4.14 still says MRZ (`design-spec.md:608`).
- SPEC Part I sale behaviour is unchanged. A projection-owner sentence in §I.13.12 is the candidate if the implementation records this SVM rule there.

This ADR does not change EVM handlers.

Limits of this rule:

- A wallet `Transfer` of the Core asset outside the Kargain programs writes no Kargain event. The page reads the chain. How the lists learn of it is #179.
- `kar-gateway` send moves the Core asset to the gateway config ([`svm/programs/kar-gateway/src/entrypoint.rs:589-597`](../../svm/programs/kar-gateway/src/entrypoint.rs)) and emits `ONFTSent` (`fromAddress`, `tokenId`). Unlock home moves the Core asset to the recipient (`entrypoint.rs:465-473`) and emits `ONFTReceived` (`toAddress`, `tokenId`). `RecoverLockedHome` moves the Core asset to the recipient (`entrypoint.rs:777-785`) and emits neither gateway event. It CPIs `BridgeResetOnUnlock`, which may emit `VerificationReset` (`tokenId`, `author`) and always emits `CustodyLockSet` (`tokenId`, `locked`) ([`svm/programs/kar-passport/src/entrypoint.rs:883-886`](../../svm/programs/kar-passport/src/entrypoint.rs)). Those events do not name the recipient. Arrival mint is `PassportBridgeMinted`. This sale rule does not write gateway moves. A passport that returns home to another wallet, by unlock or by recovery, keeps the old projected owner in the lists. That belongs to the bridge work (#177).
- SVM lots, bids, and payouts stay unprojected (#179).
- SVM Ascending has no withdraw or recall, and an unsold auction has no return instruction.

Follow-up is by content, not by an unfiled issue number.

## Status

Accepted. The maintainer's merge of this ADR PR is the acceptance.
