# 0020 — Metadata is captured once, outside the indexers, and joined at read

## Context

Measured on `795931a`. Ponder line numbers refer to `src/` of `ponder@0.18.2`.

1. **EVM handlers fetch metadata while indexing** (`src/lib/ponder-passport-metadata.ts:88`, `src/lib/ponder-kar-pro-metadata.ts:37`). Every new indexing identity is a backfill (ADR 0016), so every one fetches again. Testnet content is purged after about 3 days (ADR 0017), so a later backfill empties the fields. On mainnet a gateway outage during a backfill does the same.
2. **An unknown VIN reads as "no duplicate".** A failed fetch leaves `duplicateVin` at `false`, and the buy gate (`lib/passport/trust-signals.ts`) does not ask. The chain fallbacks also state `false` without looking (`lib/passport/build-chain-passport-detail.ts:50`, `hooks/use-auction-detail.ts:176`).
3. **A handler that reads a stored document is still not deterministic.** Its row depends on whether the capture finished before the handler ran.
4. **Nothing but Ponder can write Ponder's tables.** A write by another process enters Ponder's reorg log (`database/actions.ts:83–98`), and Ponder's own flush sets every column from its cache (`indexing-store/cache.ts:616–630`).
5. **SVM keeps a subset, not the document** (`lib/svm/capture-metadata-at-ingest.ts:26–38`). Location and cover photo are always lost, and `unavailable` is final.
6. **What is stored today** (public API, 7 Dec 2026): 15 passports, no verifiers. The 12 passports on Base Sepolia have no metadata. One of the 3 on Solana Devnet has fields. No URI of the 15 is an Arweave id.
7. **Documents are small.** The app limits a passport description to 500 characters (`lib/passport/metadata-constants.ts:8`), and photos are references.
8. **Cost of the join.** PostgreSQL 16, 100,000 passports and 100,000 documents, simplified tables without the EVM and SVM union, execution time:

   | Query | Columns in the index | Join |
   |---|---|---|
   | One passport with the duplicate check | 0.05 ms | 0.1 ms |
   | Newest 24 with the duplicate check | 0.03 ms | 0.5 ms |
   | Newest 24 of one make | 0.05 ms | 5 ms |
   | Count of one make | 0.2 ms | 23 ms |

9. **Executable model.** All reachable states of two passports with the same VIN, for one and for two gateways. Events: mint, reorg, and a capture pass in which each gateway gives a correct body, wrong bytes, a body that is proven but not parseable, no body, or a failure.

   - P1: live answers equal a replay with the network blocked.
   - P2: an unknown VIN never reads as "no duplicate".
   - P3: every stored document is complete, proven against its id, and accepted by the parser.
   - P4: no failure is final. A pass in which any gateway serves the correct body captures the document.

   This decision: 16 states for each, no violation. Planted variants, all red:

   | Variant | Red |
   |---|---|
   | Handler fetches | P1 |
   | Handler reads a stored document | P1 |
   | An outage is final | P4 |
   | A proven but unparseable body is stored | P3 |
   | A body is stored without the proof | P3 |
   | Only the first gateway is tried | P4 (two gateways) |
   | Unknown shown as "no duplicate" | P2 |
   | A document written in two steps | P3 |

   Overwriting a stored document is no longer a distinct failure: only the bytes the id commits to can be stored.

10. **The id proves the bytes.** A passport or KarPro document is a top-level ANS-104 data item, signed by the user's wallet: type 3 on EVM and type 4 on Solana (`lib/storage/data-item-signers.ts:5–11`). With `@dha-team/arbundles@1.2.0`, already a dependency, the deep hash rebuilt from the bytes (`GET /raw/{id}`) and the `signature`, `owner`, `target`, `anchor` and `tags` from keyless GraphQL verifies, and SHA-256 of the signature equals the id. Measured on 9 Dec 2026 (#101): a type-4 item verifies on `ar-io.dev` and on `turbo-gateway.com`; a type-3 item verifies on `turbo-gateway.com`. For two type-3 items served by both, `ar-io.dev` GraphQL returns a `signature` that is not the item's (its SHA-256 is not the id) while `/raw/{id}` is correct. A gateway can return a broken header, and the proof detects it.

    Measured on 9–10 Dec 2026 (#101), on the testnet path:
    - The metadata item of a passport created through the product on 84532 (`ar://7ASSbbwfn_gftcCWEaaIxSjh7Xd_yT63ZA7nWBE_Xjc`, type 3, served by `ar-io.dev` only) proves on `ar-io.dev`.
    - `ar-io.dev` GraphQL then answered data queries with HTTP 504 for more than a day, while `/raw/{id}` kept working.
    - The signed item cannot be read from the data path instead: `/raw/{id}` of the product item carries no `X-AR-IO-Data-Item-Offset` or `-Size`, and where `ar-io.dev` does send them, the byte range of the root is not a data item.

## Decision

Indexers store chain facts only. One small service stores documents. Readers join the two.

### a. Indexers

- Ponder handlers and svm-ingest neither fetch nor read metadata. They keep the URI.
- `passport` and `verifier` lose every column that comes from a document, and `duplicate_vin`. `vin_index` is removed. The SVM projection loses the same columns.
- The indexing closure (ADR 0016 §b) contains no metadata parser, no storage gateway module and no network call except Ponder's RPC transport. A policy enforces it.

### b. Store

Schema `kargain_metadata`, written only by the capture service and never dropped:

- `passport_document` and `kar_pro_document`, keyed by `(namespace, uri)`: the exact bytes, the signature header that proves them (`signature`, `owner`, `target`, `anchor`, `tags`), and the fields the existing parser returns. Any stored row can be proven again offline.
- One row with the time of the last completed pass.

A document is one insert. Its bytes never change: the id commits to them. At start the service derives the fields again from the bytes, in one transaction, so a parser change needs no fetch.

A change to the fields is additive, and the service is deployed before the reader that uses it.

### c. Capture service

- A separate process, Compose service `metadata-capture`: the svm-ingest image with its own command, deployed by the svm-ingest deploy. It is not a loop inside svm-ingest, because a Solana incident can end that process, and EVM capture must not stop with it.
- **No queue and no stored attempts.** Each pass reads the current passport and verifier URIs that have no document, from the Ponder schemas (names by the ADR 0016 rule) and the SVM projection. A failed URI is tried again after 1 minute, doubling up to 6 hours, without end. The delays live in memory. URIs with the fewest attempts go first.
- **What is fetched.** `ar://` followed by a 43-character base64url id, in a namespace that has a storage row. Nothing else causes a request.
- **How.** Bytes from `/raw/{id}` and the signature header from `/graphql`, both from the read gateways of the storage row. Every request has a timeout, and the body a 64 KiB limit. Redirects are followed only over https to the same host or its subdomains.
- **What is stored.** A document whose proof holds (Context 10), signed with type 3 or type 4, and that the parser accepts. The header is taken from the first gateway whose signature hashes to the id, and the bytes from the first gateway whose bytes complete the proof. The proof binds both, so they may come from different gateways and gateways are not compared. A broken header or wrong bytes count as no answer from that gateway. Everything else stores nothing and is tried again.
- Two instances are harmless: the second insert of a key does nothing. No lock, no new secret, no new environment variable.

### d. Reads and product

- The passport, consignment and verifier readers join by `(namespace, uri)` through one owner, for both VMs.
- The API replaces `duplicateVin` with `vinCheck`: `duplicate`, `no_duplicate_found` or `unknown`. It is `unknown` without a document or without a VIN in it. The scope stays as today: EVM passports among themselves, SVM passports among themselves.
- `unknown` requires the buy-risk acknowledgment, with its own row in `BuyRiskModal` and in the gated table of `docs/design-spec.md`. A missing field and every chain fallback are `unknown`.
- `by-slug` gets an explicit order, so its answer does not depend on row order. Who owns a slug is not decided here.
- `/read-path-ready` requires the new tables. `GET /metadata-status` returns the last completed pass, the number of URIs without a document, the time of the oldest *recoverable* pending URI, a count of pending URIs past retention on an ephemeral row, and a count of pending URIs that cannot be aged. The #104 canary reads it (see Amendment below).

### e. Existing data

`kargain_svm_raw.metadata_snapshot` stays untouched (ADR 0005) and has no reader any more. It holds no document bytes, so it is not converted: the one Solana passport with fields loses them. Fields are never copied from an old schema.

### f. Rollout: two PRs

1. **Store and service.** No reader changes. It runs in production until every current URI that can be fetched has been tried.
2. **Switch.** Handlers, svm-ingest, readers, API and product. The old SVM capture is deleted.

One PR is not safe: the two deploys of a merge run in either order, and a new Ponder would read tables that do not exist yet. PR 2 leaves the old columns of the live SVM projection table in place, so the `previous` Ponder image still runs after a rollback. They go with the next schema rebuild.

## One rejected alternative and why

**Handlers read stored snapshots, and a post-pass writes fields into the index.** The handler read is not deterministic (Context 3; red in the model). The post-pass needs a second writer on tables that Ponder overwrites and reverts (Context 4).

Also considered:
- An append-only log of every gateway answer, with retry budgets and a stored conflict status. It adds tables and states that no reader needs, and makes absence final.
- Reading the whole signed item through the gateway's offset headers, with no GraphQL. Sandbox items carry no such headers (Context 10).
- Accepting bytes on which every answering gateway agrees. It trusts hosts instead of the signature, and cannot detect a wrong answer when only one gateway answers.

## Consequences

- Contracts, gas, trades, disputes and the bridge do not change. No contract reads metadata.
- Indexing no longer waits for a gateway. #27, #34, #35, #102 and #114 no longer affect metadata.
- If the service stops, trading continues: new passports read `unknown`. If it stops for longer than the testnet retention, the documents created meanwhile are lost.
- Metadata appears seconds after indexing, not with it.
- `no_duplicate_found` speaks only for passports whose document is known.
- The stored bytes are what the id commits to, whichever gateway served them. A gateway that is down, or returns a broken header, only delays capture while another gateway of the row answers. A row with one gateway depends on that gateway's GraphQL. Every testnet row reads from `ar-io.dev` alone: if its GraphQL is down for longer than the sandbox retention, documents created meanwhile are lost and their passports read `unknown`. Capture health for that risk is measured on `/metadata-status` (oldest recoverable pending URI vs the capture-exported bound), not by asking the gateway's own GraphQL which product items exist.
- A document signed with another signature type is not captured. The app signs metadata with types 3 and 4 only; a new signer adds its type here.
- A proven document that the parser rejects is tried again every 6 hours, and never stored.
- `kargain_metadata` cannot be rebuilt on testnet. The recovery source of #115 includes it.
- Adding the service changes `docker-compose.yml`, which is part of the executable identity: Ponder restarts once on the same schema.
- A browser tab opened before PR 2 shows no duplicate warning until it is reloaded.
- **Mainnet:** no change to the design; any read gateway serves. **Another VM** adds one source of URIs, and its wallet's signature type if it is new.
- **Superseded wording:** the `metadata_snapshot` and `duplicateVin` row of `docs/indexer/MIGRATION-V2.md`, and the "re-fetched during replay" row of `docs/indexer/OPERATIONS.md`. PR 2 updates both.

## Amendment (13 Dec 2026) — sandbox capture health

Supersedes any reading that the sandbox gateway canary discovers a product item through that gateway's GraphQL.

**Cause.** Sandbox Turbo items are often served by `/raw` while `transaction(id)` on `ar-io.dev` GraphQL is `null` (Context 10; #129 live evidence). A probe that lists product items through that index cannot see the failure: it prints "not measured" exactly when capture is failing.

**Rule.**

- Rows with permanent data: a pinned settled id, proven through the capture owner (unchanged).
- The sandbox / ephemeral row: measured through capture health. Red when the oldest *recoverable* pending URI is older than a capture bound the capture owner exports (`METADATA_CAPTURE_RECOVERABLE_PENDING_BOUND_MS`). The bound sits above the 6 h in-memory retry ceiling (§c) and well below the shortest retention.
- *Recoverable* means a URI on a permanent storage row, or a URI on an ephemeral row still within that row's retention duration. The retention duration is owned by the storage service row (`retentionMs`), not only the permanent/ephemeral kind (ADR 0017 Context 15).
- The time a URI became current comes from the indexed row (`passport.last_metadata_change_at` and the SVM projection equivalent). Capture memory never supplies it. Verifier URIs have no such time until the indexer records when a verifier URI became current (`joined_at` is stake join; `ProfileUpdated` does not stamp a time). That column is a Ponder schema change and is out of this decision's implementation PR.
- `/metadata-status` adds `oldestRecoverablePendingAt` (ISO, or `null`), `lostPastRetentionCount`, and `unagedPendingCount`. Pending URIs past retention on an ephemeral row are the lost count; they are not part of the recoverable measure. URIs that cannot be aged (no indexed URI-current time, including every verifier URI, or no storage row) are the unaged count. The canary prints `unagedPendingCount`; it is never a finding.
- Registry: `gateway-ario-sandbox` canary is this capture-health check (`metadata-status`). Permanent gateway rows keep the pinned proof canary.

## Status

Accepted. The maintainer's merge of this ADR PR is the acceptance. The amendment above is part of the accepted decision as of 13 Dec 2026 (#104 / #129).
