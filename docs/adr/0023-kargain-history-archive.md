# 0023 — Kargain history archive

Supersedes [ADR 0022](./0022-erpc-proxy-ponder-rpc.md).

## Context

The Ponder writer and `svm-ingest` can rebuild indexed history only from a store Kargain owns or from a third party's quota. This ADR is the current statement of the commercial RPC layer. Measurements below were taken on 2026-12-21 against keyless public endpoints, read-only, from the worktree of this ADR. Line numbers are the sources on this branch. This PR edits only the ADR files.

### Writer RPC census

Re-checked on this head against every RPC action call site in installed `ponder@0.18.2` `dist/esm`. `package.json` pins `ponder` at `^0.18.2` (`package.json:189`). Commercial chains have no websocket URL: the writer RPC is `commercialErpcRpcUrl` (`scripts/lib/ponder-env.ts:134`). `src/` has no `context.client`.

| Phase | Read | Where it lands | Source |
|---|---|---|---|
| Config build | `eth_chainId` | bootstrap diagnostic | `ponder/dist/esm/build/index.js:491` |
| Config build | `latest`, then finalized-block search with `eth_getBlockByNumber(n, false)` | near the head; the search stays within 900 blocks of the head when viem `blockTime` matches the chain | `utils/finality.js:13–50`, `build/config.js:83–95` |
| Start | start block; last cached block when a cached interval exists | start block is below the Base Sepolia primary floor; the cached block is near the head unless the writer was offline longer than that floor's window | `runtime/index.js:39–56` |
| Start | end block | never: no commercial filter sets `toBlock` | `runtime/index.js:62–64` |
| Backfill | `eth_getLogs` over missing intervals, registry addresses | any range from the start block | `sync-historical/index.js:37–43` |
| Backfill | `eth_getBlockByNumber(n, true)` | only a block that holds a matched log | `sync-historical/index.js:298–299` |
| Backfill | traces, receipts, block filters, transaction filters | never: Kargain registers log filters on fixed addresses; `sync-historical/index.js:344–345` requests traces only when a trace or transfer filter matches, and `rpc/actions.js:176–178` is the receipt helper those filters would use | `sync-historical/index.js:342–355`, `rpc/actions.js:176–178` |
| Realtime | `eth_getBlockByNumber("latest", true)` | near the head, every polling interval | `rpc/index.js:524` |
| Realtime | `eth_getLogs` by block hash; full block by hash | only when the block bloom matches a log filter | `sync-realtime/index.js:128–133`, `:385` |
| Realtime | traces by hash | never: requested only when a trace or transfer filter exists | `sync-realtime/index.js:175–181` |
| Realtime | finalized refetch, `latest` then the finalized-block search | near the head | `runtime/historical.js:204`, `:365`, `:497` |
| Realtime transport | `eth_subscribe` / `eth_unsubscribe` | never on a commercial chain: the subscription path opens only when `chain.ws` is set | `rpc/index.js:544–556` |
| Handler read | `eth_call` | never: no indexing file calls `context.client` | `indexing/client.js:95` |

Below a primary floor the writer therefore needs the logs of the registry addresses, the full blocks that hold those logs, and the start blocks. The cached-block read is the exception named in residual 2.

`svm-ingest` reads `getFirstAvailableBlock`, `getSignaturesForAddress`, and `getBlock` (`svm-ingest/rpc-client.ts:238–256`, `svm-ingest/ingest-loop.ts:141`, `:181`, `docs/indexer/OPERATIONS.md:114`). Startup refuses when `getFirstAvailableBlock` is above the required start slot.

Deploy preflight reads `eth_chainId`, the start block, and `eth_getLogs` over the writer window for the registry addresses (`scripts/lib/ponder-rpc-probe.ts:443`, `:456–458`, `:480–485`).

### Measurements

Commands, all outside the repository:

```bash
node /tmp/kargain-115-measure/floors.mjs day1
node /tmp/kargain-115-measure/floors-repair.mjs
node /tmp/kargain-115-measure/floors-day1-final.mjs
node /tmp/kargain-115-measure/volume.mjs base
node /tmp/kargain-115-measure/volume.mjs eth
docker exec -i kargain-postgres-1 psql -U ponder -d kargain_ponder
```

Floor pass started `2026-12-21T19:27:07Z` and the last control ended `2026-12-21T19:53:40Z`. A floor is the lowest block or slot the method served. One step below a positive floor is the negative control. When the start block was served, the indexer-visible floor is 0 and the control is the read at block 0. A free-plan timeout was retried; it was not treated as a prune.

A second floor pass at least one day later was not run. That pass would measure each floor's rate of change. The rates below are therefore absent. Prior published floors (59 500 000 on 17 Dec, 60 000 000 on 19 Dec, 60 500 000 on 20 Dec) are not re-measured here and are not inputs of the model.

#### EVM floors

| Endpoint | Head | `eth_getBlockByNumber` floor | `eth_getLogs` floor | Negative control | Measured |
|---|---|---|---|---|---|
| `https://base-sepolia-rpc.publicnode.com` | 74 796 794 | 61 000 000 | 61 000 000 | block 60 999 999: block read `Archive requests require a personal token…`; logs `pruned history unavailable: requested 60999999, earliest available 61000000` | 19:27:16Z |
| `https://base-sepolia.gateway.tenderly.co` | 74 796 839 | 0 | 0 | start block served; block 0 served | 19:27:17Z |
| `https://sepolia.base.org` | 74 796 847 | 61 000 000 | start logs returned an array | block 60 999 999 refused (`earliest available 61000000`); the same block's `eth_getLogs` returned an array of length 2; start-block logs returned an array of length 237 while the start block itself was refused | 19:27:25Z, logs control 19:30:14Z |
| `https://base-sepolia.drpc.org` | 74 804 701 | 61 000 000 | 61 000 000 | start block `null`; logs at 60 999 999 and at the start block `Unknown block`; logs at 61 000 000 served, length 11 | 19:53:39Z |
| `https://sepolia.drpc.org` | 12 384 906 | 0 | 0 | start block served; block 0 served | 19:27:48Z |
| `https://sepolia.rpc.sentio.xyz` | 12 384 906 | 0 | 0 | start block served; block 0 served | 19:27:50Z |
| `https://sepolia.gateway.tenderly.co` | 12 384 906 | 0 | 0 | start block served; block 0 served | 19:27:52Z |
| `https://ethereum-sepolia-rpc.publicnode.com` | 12 385 020 | 0 | ragged | start block served. `eth_getLogs` prune edge moved during the read: at 19:53:00Z block 12 374 944 served and 12 374 945 refused; at 19:53:28Z the candidate floor 12 374 950 was refused on one of two consecutive reads. The negative control did not pass. | 19:53:28Z |

`sepolia.base.org` is not a history source below its block floor: it answers a log array where the block is refused. dRPC Base Sepolia is not a history source below 61 000 000 on this measurement. The configured publicnode lower bound remains 59 500 000 (`lib/architecture/erpc-upstream-config.ts:347`); admission measures the floor and does not read that value.

The table still records the Base Sepolia Tenderly upper bound 46 129 703 and the Ethereum Sepolia Tenderly upper bound 11 592 965 (`lib/architecture/erpc-upstream-config.ts:357`, `:384`). Those rows share budget `budget-tenderly-gateway` at 84 requests per hour (`:99`, `:338`).

Base Sepolia band with no primary source on this measurement: from 46 129 704 through 60 999 999, which is 14 870 296 blocks. Registry start is 46 119 704 (`lib/web3/commercial-active.ts:314`). Writer `eth_getLogs` range is 10 000 on Base Sepolia and 1 000 on Ethereum Sepolia (`lib/architecture/erpc-writer-transport.ts:27–28`).

Block interval, two headers 10 000 blocks apart, `2026-12-21T20:45:21Z`–`20:45:22Z`:

- Base Sepolia publicnode, head 74 820 266: 2 000 s, mean 200 ms, 432 000 blocks per day.
- Ethereum Sepolia dRPC, head 12 385 261: 128 412 s, mean 12 841.2 ms, 6 728.34 blocks per day.

At 432 000 blocks per day the measured Base Sepolia primary window, head 74 796 794 minus floor 61 000 000, is 13 796 794 blocks, 31.94 days of chain time. That figure is the window on the measurement day. It is not a floor rate.

#### SVM floors

`https://api.devnet.solana.com`, documented default (`.env.example:216`). Production `SOLANA_RPC_URL` was not read.

| Read | Result | Measured |
|---|---|---|
| `getSlot` | 535 607 795 | 19:27:56Z |
| `getFirstAvailableBlock` | 116 113 408 | 19:27:56Z |
| `getBlock(116113408)` | served | 19:27:56Z |
| `getBlock(116113407)` | refused: `Slot 116113407 was skipped, or missing in long-term storage` | 19:27:56Z |
| `getBlock(490463509)` | served | 19:27:56Z |
| `getSignaturesForAddress` | oldest slot equals each program start: 490 463 509, 490 463 617, 490 505 668, 490 505 773, 493 100 976, 493 101 099 | 19:30:15Z–19:30:18Z |

The earliest registry start slot is 490 463 509 (`lib/web3/commercial-active.ts:445`). On this endpoint and this day, Devnet retention covers every commercial start. The unused-address control returned an array.

#### Archive volume

Registry addresses indexed by Ponder, from `ponder.config.ts:75–127` and the commercial stacks. Volume reads used the Tenderly gateways, the only measured keyless source that served Base Sepolia history below 61 000 000. Log scan range was the writer range.

| Chain | Window | Head | Logs | Distinct blocks | Full-block bytes | Start block |
|---|---|---|---|---|---|---|
| Base Sepolia, start 46 119 704 | 19:44:13Z–19:52:42Z | 74 801 927 | 111 | 54 | 3 551 786 | 40 109 bytes, held no indexed log |
| Ethereum Sepolia, start 11 591 966 | 19:44:13Z–19:46:03Z | 12 384 978 | 27 | 19 | 7 025 159 | 415 934 bytes, held no indexed log |

Log JSON bytes were not measured separately. The full-block bytes are `eth_getBlockByNumber(n, true)` response sizes.

#### Store sizes

`2026-12-21T19:27:20Z`, local Compose database `kargain-postgres-1`, project `kargain`. This database is not a production size. `kargain_metadata` was absent. The live raw schema still had `kargain_svm_raw.metadata_snapshot` (5 rows); current `svm-ingest/db/schema.sql` does not create that table.

| Schema | Bytes | Contents seen |
|---|---|---|
| `kargain_svm_raw` | 425 984 | 13 payloads, 24 refusals, 1 cursor |
| `ponder_rpc_cache_1` | 868 352 | 66 logs: 60 on chain 84532, blocks 46 119 751–46 432 694; 6 on chain 11155111, blocks 11 591 986–11 642 147 |
| `kargain_metadata` | absent | — |

### Sliding-floor model

A published copy is usable while `newest cut − primary floor` is at least the chain's writer `eth_getLogs` range. eRPC does not split a range across the cut (ADR 0022 §f, carried here): a request that spans the archive and a primary has no single upstream that holds both ends.

On the Base Sepolia measurement, a cut at head 74 796 794 and floor 61 000 000 leaves a margin of 13 796 794 blocks, above the 10 000-block range. The canary threshold is that range: the daily check is red when `newest cut − measured primary floor` is below 10 000 on Base Sepolia or below 1 000 on Ethereum Sepolia.

A calendar and a day-denominated margin need the floor's rate of change. That rate was not measured, so this ADR does not restate the earlier 14-day / 7-day rule as a result of this PR. Publication is due when the canary is red.

Two residuals remain:

1. An abrupt retention cut below the copy's age opens a gap at once. Only the server's `ponder_rpc_cache_1` still holds that band.
2. A writer offline longer than the primary window cannot start: its cached block is below the floor and is not in the copy.

## Decision

Kargain keeps one history archive per commercial EVM chain, and each publication also dumps `kargain_svm_raw` and `kargain_metadata`. The writer reaches the EVM archive as one eRPC upstream row per chain. The archive replaces the Tenderly rows.

### a. RPC layer carried forward

These ADR 0022 rules stay in force, with the production table still owned by [`lib/architecture/erpc-upstream-config.ts`](../../lib/architecture/erpc-upstream-config.ts) until the implementation PR:

- eRPC `0.6.0`, image digest in [`lib/architecture/erpc-pin.ts`](../../lib/architecture/erpc-pin.ts).
- Public keyless primaries only. Base Sepolia primary: `https://base-sepolia-rpc.publicnode.com`. Ethereum Sepolia primaries: `https://sepolia.drpc.org` and `https://sepolia.rpc.sentio.xyz` (`erpc-upstream-config.ts:343–376`).
- A provider that answers `null` or a log array below its floor is never admitted. `sepolia.base.org` stays excluded on the measurement above.
- Writer range and commercial URL stay in [`lib/architecture/erpc-writer-transport.ts`](../../lib/architecture/erpc-writer-transport.ts).
- Finalized block answers may be cached in eRPC memory for the process lifetime. `ponder_rpc_cache_1` stays the indexer pipeline cache.
- Keyless primaries carry no Kargain budget.
- Deploy owns eRPC reconcile. Preflight stays the ADR 0012 check, amended in §h below.

### b. What the archive holds

One Kargain-format archive per EVM chain. A segment holds, as raw node JSON:

- every log of the segment's address set in the segment's range, all topics;
- every full block that holds one of those logs;
- each registry start block in the range;
- the segment's boundary block.

Segments are immutable and append-only. A new segment runs from the previous cut to a finalized block. The owner of the format and of the cut is the manifest module named in §f. The writer and restore never skip a range: a block that is outside the archive and outside every primary's measured window is an explicit error.

### c. Serving component

A Compose JSON-RPC process on the internal `kargain` network answers the archive row. It is not published on a host port. Before it listens, restore loads every segment the manifest names, checks byte size and SHA-256, and refuses to serve when a segment is missing or a digest fails. A refused restore leaves the process down; eRPC then has no archive upstream, and a read that only the archive can answer fails explicitly.

The process answers only what the loaded segments hold, plus the eRPC probes in §d. Any other request returns JSON-RPC error message `requested data is not available`. eRPC `0.6.0` classifies that text as missing data (`architecture/evm/util.go:26–60`, the phrase at `:59`).

### d. Answers to eRPC's own requests

Pinned eRPC `0.6.0` source:

- Bootstrap calls `eth_chainId` (`upstream/evm_upstream_ops.go:21`). The archive returns the chain id of the loaded segments.
- The state poller asks `eth_getBlockByNumber` for `latest` (`architecture/evm/evm_state_poller.go:1306`) and `finalized` (`:2208`), as a header (`:2817`). The archive returns the newest cut block for both tags.
- The sync probe is `eth_syncing` (`architecture/evm/evm_state_poller.go:2864`). The archive returns `false`.
- A numbered read the archive does not hold uses the refusal in §c.

The archive row sets `blockAvailability.upper.exactBlock` to the newest cut. A static-capped upstream does not vote while any live head is present (`erpc/network_intake.go:706–751`). The row therefore never votes on the head. Its lower bound is 0.

Tip reads stay on primaries. The archive row's cap keeps `latest` and tip `eth_getLogs` off the archive while a primary has a live head.

### e. Address-set change

Each segment records the address set it was built for. An old segment stays valid for that set.

When a contract is added to indexing and its start block is below the newest cut, publication writes a new segment for that address from its start through the current cut, appends that segment to the manifest, and restore loads it. Only after that restore does the writer index the new address. The old segments are not rewritten.

### f. File format, manifest, and cut

The manifest in git is the trust anchor. For each segment it records chain, inclusive range, address set, format version, byte size, and SHA-256. Restore checks every byte against that record before the process serves.

The eRPC row's upper bound is the newest cut in the manifest for that chain. The manifest is the one owner of the cut. The upstream table reads that bound; it does not store a second copy.

Segment files are public GitHub release assets of this repository. The manifest names the asset and the digest.

### g. Publication path

Two paths were compared.

A scheduled workflow can build a segment with the repository token and no new secret. The current provider-canary workflow grants `contents: read` (`.github/workflows/provider-canaries.yml:13–14`). Publishing a release asset needs content write. This ADR does not add a repository setting. A workflow that also edited the manifest would move the trust anchor without a reviewed merge.

The maintainer command builds the segment from keyless sources, and the first Base Sepolia seed may read the Tenderly gateway once, within that gateway's measured budget. The command runs on the maintainer's machine with credentials the maintainer already has. It uploads the release asset. The manifest change lands only through a reviewed merge. After the merge, restore uses the merged manifest.

The pick is the maintainer command. The daily canary says when publication is due, so the command runs when the margin requires it. The manifest stays the reviewed trust anchor.

The seed is checked against the server's `ponder_rpc_cache_1`: every cached log of the registry addresses is in the archive, and every cached block hash matches.

### h. Identities, restore, and preflight

The archive files and the manifest are inputs of neither identity in ADR 0016 §b. The indexing identity is the static-import closure of `ponder.config.ts`, `ponder.schema.ts`, and the indexing glob, plus `Dockerfile.ponder`, `pnpm-lock.yaml`, and the runtime slice of `package.json` (`docs/adr/0016-one-writer-schema-per-indexing-identity.md:102`, `scripts/lib/ponder-executable-fingerprint.ts:24–34`). The executable identity adds the `src/api/index.ts` closure and `docker-compose.yml` (`0016:103`, `ponder-executable-fingerprint.ts:36–39`). A new segment changes neither digest, so it does not reindex. Adding the archive Compose service changes `docker-compose.yml`, which is an executable-identity input: the writer restarts once on the same schema.

Restore order on deploy and rollback:

1. Restore and digest-check EVM segments, then start the archive process.
2. Start eRPC, whose archive row upper bound comes from the manifest.
3. Restore `kargain_svm_raw` and `kargain_metadata` dumps.
4. Run preflight, then start the writer, `svm-ingest`, and metadata capture.

Scenarios:

- Normal start, cache warm or cold, primary healthy: history at or below the newest cut is served by the archive row; tip stays on primaries.
- Archive segment missing or digest mismatch: the archive process does not serve; preflight refuses; the running writer is left in place.
- Primary floor rises but stays at least one writer range below the newest cut: the archive still covers the band; the canary stays green.
- Residual 1: the canary turns red, and a read in the gap is an explicit error unless `ponder_rpc_cache_1` holds it.
- Residual 2: writer start reads the cached block (`runtime/index.js:50–55`). If that block is below the primary floor and above the newest cut, neither the archive nor the primary holds it, and start fails explicitly.

Preflight keeps the start-block read and the start-window `eth_getLogs` (`scripts/lib/ponder-rpc-probe.ts:456–485`) and the block-time check (ADR 0012 correction of 2026-12-20). After this decision those start reads are served by the archive row when the primary does not hold the start block. Preflight also refuses when the manifest digest check fails or the archive process is not answering. ADR 0022 §h's rule that every upstream of a chain refusing fails the request stays: the archive is one of those upstreams, and its refusal is missing data, not a silent skip.

### i. Tenderly rows leave the RPC statement

The implementation deletes, from the production table and its builder:

- protected rows `84532-tenderly` and `11155111-tenderly` (`erpc-upstream-config.ts:351–358`, `:378–385`);
- the protected role, its required upper bound, and its score (`:25`, `:60–68`, `:90`);
- budget `budget-tenderly-gateway` and the 84/h constants (`:99–100`, `:338`);
- protected `statePollerInterval` default `5m` (`:85`, `:163`).

What still names those rows today is the owner module, the provider registry entries `rpc-erpc-base-sepolia-tenderly` and `rpc-erpc-ethereum-sepolia-tenderly` (`lib/architecture/providers.ts:367–384`), the eRPC harness tables, and the policy tests of that table. No handler in `src/`, no wallet read, and no ingest path calls the Tenderly gateway. Product reads use eRPC or the registry RPC owners. After the rows are deleted, those registry entries and harness rows go with them. Nothing else depends on the protected role, the shared budget, or the protected poller interval.

Until that implementation lands, the current table remains the running configuration. This ADR PR changes no runtime file.

### j. Margin canary

The daily provider canaries (`lib/architecture/providers.ts:15`, `.github/workflows/provider-canaries.yml:9–10`) gain one row per commercial EVM primary. The row measures that primary's floor by the same bisection admission uses, and reads the newest cut from the manifest. It turns red when `newest cut − floor` is below the writer range in §f of the writer-transport owner: 10 000 on Base Sepolia, 1 000 on Ethereum Sepolia.

### k. Invariants and gates

1. The writer starts, restarts, and rolls back on the production table. Gate: `pnpm ponder:writer-start` and deploy preflight.
2. Every read in the census has a source: primaries near the head, the archive row at and below the newest cut, `svm-ingest` on its configured Solana RPC, metadata capture on its gateways. Gate: the harness in the follow-up list, and preflight.
3. Tip reads reach primaries only. Gate: the archive row's cap and the harness case that a `latest` read does not land on the archive while a primary is healthy.
4. Recovery depends on no third party's quota. Gate: a fresh index from the start blocks with no Tenderly row, and restore of the two dumps.

### l. Dump columns

Every published byte is public chain data or a field the public indexer API already serves.

`kargain_svm_raw.structured_payload` (`svm-ingest/db/schema.sql:11–24`): `id`, `namespace`, `slot`, `tx_index_in_block`, `log_index`, `tx_signature`, `emitting_program`, `discriminator`, `event_name`, `contract_name`, `payload_bytes`, `observed_at`. The payload, signature, program, slot, and order are observed chain data. `observed_at` is the ingest clock of that observation.

`kargain_svm_raw.ingest_refusal` (`:35–53`): refusal identity, optional chain coordinates, kind, discriminator, detail, `observed_at`. These are ingest observations of chain transactions, including a refused one.

`kargain_svm_raw.ingest_cursor` (`:64–70`): namespace, last contiguous slot, bootstrap and catch-up state, `updated_at`. The slot is chain progress. The state fields are required to restore that progress.

`kargain_metadata.passport_document` (`lib/metadata-capture/schema.ts:20–34`, additive columns `:58–68`): namespace and URI are on-chain document identity. `bytes` is the document the URI commits to (ADR 0020). `signature`, `owner`, `target`, `anchor`, and `tags` are the capture proof of that public document. `vin`, `make`, `model`, `year`, `fields`, `cover_photo_uri`, and `location_label` are served on passport reads (`src/lib/ponder-metadata-join.ts:73–92`).

`kargain_metadata.kar_pro_document` (`schema.ts:37–48`, `:71–72`): the same proof columns, plus `slug` and `fields`, served on Kar Pro reads (`ponder-metadata-join.ts:96–104`).

`kargain_metadata.capture_pass` (`schema.ts:51–54`): `id` and `completed_at`. `completed_at` is served as `lastPassCompletedAt` (`src/api/lib/ponder-metadata-status.ts:37–44`).

The EVM archive holds node JSON of logs and blocks. Those objects are public chain data. `ponder_rpc_cache_1` is not published; the seed check reads it on the server. Its log and block columns (`ponder/dist/esm/sync-store/schema.js:34–54`, `:108–120`) are chain fields Ponder cached.

### m. Extension

Mainnet, a further EVM chain, and the SVM follow the same shape: a new chain or program adds segments from its own start; another provider or an own node joins as an upstream row; the archive grows with Kargain's logs and the blocks that hold them. At 10× activity the archive grows with that activity. Head traffic stays on primaries.

## One rejected alternative and why

Keeping the Tenderly protected rows as the history source. A cold backfill of the Base Sepolia band below the primary floor depends on that gateway's request budget and daily byte egress, and the band between the start window and the measured floor had no primary source on 2026-12-21. Recovery would still depend on that third party's quota.

## Consequences

- The production table loses the Tenderly rows, the protected role, the shared 84/h budget, and the protected poller interval, in the implementation that follows this ADR.
- The Base Sepolia primary floor measured on 2026-12-21 is 61 000 000. The configured table value 59 500 000 stays unused by admission.
- `sepolia.base.org` remains inadmissible below its floor.
- A new segment does not change the indexing identity or the executable identity. Adding the archive service to Compose restarts the writer once on the same schema.
- Follow-up work, by content, after this ADR is merged:
  - Harness: a simulated eRPC with the archive row, and planted cases shown red: an address outside the set, a range across the cut, a missing block, a corrupted byte.
  - Implementation proof: `pnpm ponder:writer-start` green with no Tenderly row; a fresh local Docker index from the start blocks, with no Tenderly row, reaches `/ready` and `/read-path-ready` on both EVM chains; SVM raw and metadata restored from the archive, with `pnpm svm-raw:replay-digest` matching; a timed restore drill, with its command.
- This ADR PR ships the decision and the measurements. It does not add the archive process, the manifest, or the table change.

## Status

Proposed. The maintainer's merge of this ADR PR is the acceptance.
