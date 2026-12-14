# 0021 — Indexed time a metadata URI became current

## Context

Measured on `7915965`.

1. **Passports have a URI-current time.** Mint and every URI update set `lastMetadataChangeAt` from the block through one owner (`lib/passport/trust-fields.ts:10–16`, `:115–120`). The SVM projection shares that owner. Capture reads it as `becameCurrentAtSec` (`lib/metadata-capture/pending-uris.ts:60–81`).
2. **"Unchanged URI keeps the time" is not held by the passport owner today.** `passportUriUpdatedTrustFields` stamps on every call. For passports the contracts hold SameURI: `setPassportURI` reverts (`contracts/KarPassport.sol:350–352`), `bridgeResetOnUnlock` emits only on a change (`:293–296`), and SVM `kar-passport` matches (`svm/programs/kar-passport/src/uri.rs:35`). `KarProPass.updateProfile` has no such guard (`contracts/KarProPass.sol:107–117`): a name or category edit emits `ProfileUpdated` with the same URI.
3. **Passport bridge arrival stamps every time.** `bridgeMintArrivalTrustFields` always sets `lastMetadataChangeAt` (`lib/passport/trust-fields.ts:94–101`; EVM `src/index.ts:146`; SVM `lib/svm/passport-entity-projection.ts:218`). Capture keys documents by origin namespace and URI (`pending-uris.ts:61–69`), so a crossing makes an unchanged pending document look younger and can hide its loss. `showFixedAfterDisputeBanner` (`lib/passport/trust-signals.ts:17–39`) shows "Fixed after dispute" after a plain crossing of a passport that had a dispute, with no metadata change.
4. **Verifiers have no URI-current time.** The `verifier` table has `joinedAt` and `leftAt` only (`ponder.schema.ts:64–78`). `KarProPass:ProPassMinted` writes `metadataURI` with `joinedAt: 0n` (`src/index.ts:424`; `src/lib/ponder-verifier-lifecycle.ts:149`). `ProfileUpdated` replaces `metadataURI` and stamps nothing (`src/index.ts:436–446`; `proPassProfilePatch`, `ponder-verifier-lifecycle.ts:172–177`). `joinedAt` is the stake join: using it would date an edited profile by the join. Capture lists verifier rows with no time (`pending-uris.ts:88–95`), and `canAge` refuses `kar_pro` (`lib/metadata-capture/pending-capture-health.ts:30–38`). ADR 0020's amendment records the gap and leaves the column out of that decision's implementation.
5. **Capture reads schemas of other identities.** It lists every owned schema (`pending-uris.ts:157–169`, ADR 0020 §c); the previous schema is retained (ADR 0016 §j); capture and Ponder deploy independently. A reader that names a new column fails on any schema without it, which breaks `/ready` (`countPendingUris`) and `/metadata-status`. In a model of the switch (both deploy orders, rollback, a later identity, retention of two), a reader without a per-schema check errors in 144 of 456 steps; with the check, in none.
6. **Duplicate pending URIs.** `dedupePending` keeps the first row seen (`pending-uris.ts:142–152`). The same `(kind, namespace, uri)` can come from the current and the previous schema, or from an EVM schema and the SVM projection, with different times or none; first-wins picks by schema name order.
7. **Rule model.** Every legal sequence of join / profile update / leave on three URI values, up to six events, at every indexer start point (3,322 runs): owner rule 0 violations; planted unconditional stamp on `ProfileUpdated` 494; time from `joinedAt` 792; conflict-update path not stamping a new URI 178; mint always stamping a same-URI rejoin 166.
8. **SVM today.** `kar-pro-pass` has mint and close only (`svm/programs/kar-pro-pass/src/entrypoint.rs:35–41`); the projection has no verifier table. Verifier URIs are written only by the EVM `KarProPass` handlers.

## Decision

The time a passport or verifier metadata URI became current is an indexed fact, owned once for both kinds.

### a. Column

`verifier.lastMetadataChangeAt`, with the same name and meaning as on `passport`: the block time at which the row's current metadata URI became current.

### b. One owner

One pure function in `lib/`, shared by the EVM handlers and the SVM projection the way `lib/passport/trust-fields.ts` is today.

- **Input:** the row's previous URI and time (or no row), the new URI, the event's block time.
- **Rule:** no row or a different URI → the block time; the same URI → the previous time.

Passport mint, URI update and bridge arrival, and verifier `ProPassMinted` (insert and conflict-update paths) and `ProfileUpdated` take the time from it. Nothing else writes either column. A policy test enforces that.

### c. Burn, leave, join

Burn and leave do not touch the column. A burn keeps the URI on the row (`src/lib/ponder-verifier-lifecycle.ts:179–181`), so a rejoin with the same URI keeps the time and a rejoin with a new URI stamps it.

`joinedAt` and `leftAt` stay stake-lifecycle facts. `ProPassMinted` is emitted before `VerifierJoined` in the same transaction (`contracts/KarProStaking.sol:103–105`): the mint row is written with `joinedAt` 0 and the join completes it. Dating a URI by the join would date a later profile edit by the join.

### d. Reader

Each owned schema is read by its own shape, as tables already are (`schemaHasRelation`, `pending-uris.ts:29–41`): verifier rows from a schema without the column carry no time and are unaged. Duplicates merge as follows: a known time beats none, and the earliest known time wins (the conservative side for loss). The `kar_pro` refusal in `canAge` (`lib/metadata-capture/pending-capture-health.ts:30–38`) is deleted.

### e. SVM

When the SVM projection gains Kar Pro profiles, it writes the same column through the same owner. The passport arrival change reaches the SVM projection at the next `svm-ingest` start, which replays it from `kargain_svm_raw` without RPC (`svm-ingest/main.ts:39`; `svm-ingest/projection-rebuild.ts:1–4`). Building the Kar Pro projection itself is out of scope here.

### f. Reindex

The schema and handler change makes a new indexing identity: the next Ponder deploy starts a fresh `k_` schema and backfills it from the RPC cache ([ADR 0016](./0016-one-writer-schema-per-indexing-identity.md); `docs/indexer/OPERATIONS.md:5`). No start-block change. A local backfill from start blocks on public RPC is not available (#115); the local proof is the e2e on the local chain. Re-dating passport URIs as a data migration is out of scope: the reindex recomputes every value.

### g. Rollout

1. **Harness** (own PR after this ADR merges): planted cases for the owner rule, bridge arrival with unchanged URI, reader without the column, and earliest-time dedupe.
2. **Implementation** (own PR after the harness): schema, handlers, owner, capture reader, delete `canAge` `kar_pro` refusal; ADR 0020 amendment wording and `docs/indexer/README.md` follow.

## One rejected alternative and why

**A first-seen time recorded by capture in `kargain_metadata`.** Rejected: it is the time of observation, not of change. A capture outage would shift every age forward and hide losses, and [ADR 0020](./0020-metadata-captured-outside-indexers.md) keeps no stored attempts.

## Consequences

- Kar Pro profile documents age by the same rule as passports once the implementation lands: recoverable, lost, or unaged without a per-kind special case in capture health.
- An unchanged-URI `ProfileUpdated` (name/category only) does not move the time; the owner compares URIs and does not rely on the emitter.
- A passport bridged with an unchanged URI keeps its time; "Fixed after dispute" stays off after a plain crossing.
- Capture stays up across Ponder identity switches: schemas without the column yield unaged verifier URIs and no error.
- Nothing in this ADR changes contracts, gas, trades, disputes, or the bridge surface. No contract change is required for SameURI on Kar Pro.
- Follow-up work named in Decision §g is out of scope for this ADR PR.

## Status

Proposed. The maintainer's merge of the PR that adds this file is the acceptance.
