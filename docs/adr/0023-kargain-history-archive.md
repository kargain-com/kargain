# 0023 — Kargain history archive

Supersedes [ADR 0022](./0022-erpc-proxy-ponder-rpc.md).

## Context

The Ponder writer and `svm-ingest` can rebuild indexed history only from a store Kargain owns or from a third party's quota. This ADR is the current statement of the commercial RPC layer. Measurements below were taken on 2026-12-21 against keyless public endpoints, read-only, from the worktree of this ADR. Line numbers are the sources on this branch. Pinned eRPC line numbers are tag `0.6.0`, commit `042cd6653481d3df7d9294543f1c5997182a37bc`. This PR edits only the ADR files.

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

Deploy preflight reads `eth_chainId`, the start block, and `eth_getLogs` over the writer window for the registry addresses (`scripts/lib/ponder-rpc-probe.ts:443`, `:456–458`, `:480–485`). Preflight does not retry a refused start read.

### Measurements

Commands, all outside the repository. A free-plan timeout was retried; it was not treated as a prune. Floors were measured once. The rate of change comes from the dated points in the sliding-floor model.

```bash
node /tmp/kargain-115-measure/floors.mjs session2
node /tmp/kargain-115-measure/floors-session2-repair.mjs
node /tmp/kargain-115-measure/volume.mjs base
node /tmp/kargain-115-measure/volume.mjs eth
```

Floor pass `node /tmp/kargain-115-measure/floors.mjs session2` started `2026-12-21T21:05:33Z` and ended `2026-12-21T21:07:06Z`. Repair `node /tmp/kargain-115-measure/floors-session2-repair.mjs` started `2026-12-21T21:08:24Z` and ended `2026-12-21T21:09:00Z`. A floor is the lowest block or slot the method served. One step below a positive floor is the negative control. When the start block was served, the indexer-visible floor is 0 and the control is the read at block 0.

Dated Base Sepolia publicnode floor points used as inputs, not re-measured here:

- 59 500 000 on 17 Dec 2026, no head on record
- 60 000 000 at head 73 795 774 on 19 Dec 2026
- 60 500 000 at head 74 333 859 at 17:44 UTC on 20 Dec 2026
- this session's floor and head, below

#### EVM floors

| Endpoint | Head | `eth_getBlockByNumber` floor | `eth_getLogs` floor | Negative control | Measured |
|---|---|---|---|---|---|
| `https://base-sepolia-rpc.publicnode.com` | 74 826 327 | 61 000 000 | 61 000 000 | block 60 999 999: block read `Archive requests require a personal token…`; logs `pruned history unavailable: requested 60999999, earliest available 61000000` | 21:05:44Z |
| `https://base-sepolia.gateway.tenderly.co` | 74 826 381 | 0 | 0 | start block served; block 0 served | 21:05:45Z |
| `https://sepolia.base.org` | 74 826 387 | 61 000 000 | start logs returned an array | block 60 999 999 refused (`earliest available 61000000`); the same block's `eth_getLogs` returned an array of length 2 at 21:08:55Z; start-block logs returned an array of length 237 while the start block itself was refused | 21:05:53Z, logs control 21:08:55Z |
| `https://base-sepolia.drpc.org` | 74 826 423 | 61 000 000 | 61 000 000 | start block `null`; logs at 60 999 999 `Unknown block` at 21:09:40Z; logs at 61 000 000 served, length 11, at 21:11:34Z after free-plan timeout retries | getBlock 21:06:50Z; logs 21:11:35Z |
| `https://sepolia.drpc.org` | 12 385 359 | 0 | 0 | start block served; block 0 served | 21:06:51Z |
| `https://sepolia.rpc.sentio.xyz` | 12 385 359 | 0 | 0 | start block served; block 0 served | 21:06:55Z |
| `https://sepolia.gateway.tenderly.co` | 12 385 359 | 0 | 0 | start block served; block 0 served | 21:06:56Z |
| `https://ethereum-sepolia-rpc.publicnode.com` | 12 385 369 | 0 | ragged | start block served. Repair at 21:08:55Z reported a candidate floor 12 375 297 whose at-floor read was refused; the two below-floor reads disagreed, one refused and one served. The negative control did not pass. | 21:08:58Z |

`sepolia.base.org` is not a history source below its block floor: it answers a log array where the block is refused. dRPC Base Sepolia is not admitted: `eth_getBlockByNumber` one step below the floor returned `null`, and a `null` below the floor is never admitted. The first dRPC `eth_getLogs` pass treated free-plan timeouts as unserved and reported floor 73 914 880; that floor was not served and is not a floor. The repair bisection reported 62 267 659; direct reads afterwards served logs at 61 000 000 and 61 000 001, so 62 267 659 is not the floor. The configured publicnode lower bound remains 59 500 000 (`lib/architecture/erpc-upstream-config.ts:347`); admission measures the floor and does not read that value.

The table still records the Base Sepolia Tenderly upper bound 46 129 703 and the Ethereum Sepolia Tenderly upper bound 11 592 965 (`lib/architecture/erpc-upstream-config.ts:357`, `:384`). Those rows share budget `budget-tenderly-gateway` at 84 requests per hour (`:99`, `:338`).

Base Sepolia band with no admitted primary source on this measurement: from 46 129 704 through 60 999 999, which is 14 870 296 blocks. Registry start is 46 119 704 (`lib/web3/commercial-active.ts:314`). Writer `eth_getLogs` range is 10 000 on Base Sepolia and 1 000 on Ethereum Sepolia (`lib/architecture/erpc-writer-transport.ts:27–28`).

Block interval, two headers 10 000 blocks apart, `2026-12-21T21:05:36Z`–`21:05:37Z`:

- Base Sepolia publicnode, head 74 826 341: 2 000 s, mean 200 ms, 432 000 blocks per day.
- Ethereum Sepolia dRPC, head 12 385 353: 128 460 s, mean 12 846 ms, 6 725.829 blocks per day.

#### SVM floors

`https://api.devnet.solana.com`, documented default (`.env.example:216`). Production `SOLANA_RPC_URL` was not read.

| Read | Result | Measured |
|---|---|---|
| `getSlot` | 535 632 640 | 21:07:00Z–21:07:06Z |
| `getFirstAvailableBlock` | 116 113 408 | 21:07:06Z |
| `getBlock(116113408)` | served | 21:07:06Z |
| `getBlock(116113407)` | refused: `Slot 116113407 was skipped, or missing in long-term storage` | 21:07:06Z |
| `getBlock(490463509)` | served | 21:07:06Z, again 21:08:59Z |
| `getSignaturesForAddress` | oldest slot equals each program start: 490 463 509, 490 463 617, 490 505 668 at 21:07:06Z; 490 505 773, 493 100 976, 493 101 099 at 21:08:58Z–21:08:59Z | those times |

The earliest registry start slot is 490 463 509 (`lib/web3/commercial-active.ts:445`). On this endpoint and this day, Devnet retention covers every commercial start. The unused-address control returned an array.

#### Archive volume

Registry addresses indexed by Ponder, from `ponder.config.ts:75–127` and the commercial stacks. Volume reads used the Tenderly gateways, the only measured keyless source that served Base Sepolia history below 61 000 000. Log scan range was the writer range.

| Chain | Window | Head | Logs | Distinct blocks | Full-block bytes | Start block |
|---|---|---|---|---|---|---|
| Base Sepolia, start 46 119 704 | 21:09:49Z–21:18:34Z | 74 827 606 | 111 | 54 | 3 551 786 | 40 109 bytes, held no indexed log |
| Ethereum Sepolia, start 11 591 966 | 21:07:37Z–21:09:49Z | 12 385 362 | 27 | 19 | 7 025 159 | 415 934 bytes, held no indexed log |

Log JSON bytes were not measured separately. The full-block bytes are `eth_getBlockByNumber(n, true)` response sizes.

#### Store sizes

Production, maintainer read-only query on the production database, 21 Dec 2026, read before 21:15 UTC, posted on the issue:

| Schema | Size |
|---|---|
| `kargain_metadata` | 208 kB |
| `kargain_svm_raw` | 304 kB |
| `ponder_rpc_cache_1` | 1 072 kB |

| Table | Chain | Rows | Min block | Max block |
|---|---|---|---|---|
| `ponder_rpc_cache_1.blocks` | 84532 | 29 | 46 119 751 | 70 793 180 |
| `ponder_rpc_cache_1.blocks` | 11155111 | 4 | 11 591 986 | 11 642 147 |
| `ponder_rpc_cache_1.logs` | 84532 | 66 | 46 119 751 | 70 793 180 |
| `ponder_rpc_cache_1.logs` | 11155111 | 6 | 11 591 986 | 11 642 147 |

The production cache holds fewer logs than this volume: 66 against 111 on Base Sepolia, and 6 against 27 on Ethereum Sepolia. The cache keeps the logs of the events the writer handles. The volume counted every topic of the registry addresses. The seed check is one way: every cached log is in the archive, and the archive may hold more. Every cached block hash matches.

Local Compose database `kargain-postgres-1`, project `kargain`, read-only at `2026-12-21T21:13:22Z`. These sizes are local. They are not production sizes. `kargain_metadata` was absent. Schema bytes are the sum of `pg_total_relation_size` over each schema's relations.

| Schema | Bytes | Contents seen |
|---|---|---|
| `kargain_svm_raw` | 425 984 | 13 payloads, 24 refusals, 1 cursor; the live schema still had `metadata_snapshot` (5 rows), which current `svm-ingest/db/schema.sql` does not create |
| `ponder_rpc_cache_1` | 860 160 | 66 logs: 60 on chain 84532, blocks 46 119 751–46 432 694; 6 on chain 11155111, blocks 11 591 986–11 642 147. Blocks: 26 on 84532 and 4 on 11155111, same spans |
| `kargain_metadata` | absent | — |

### Sliding-floor model

A published copy stays usable while the newest cut stays at least the writer `eth_getLogs` range above the primary floor. eRPC does not split one `eth_getLogs` range across two upstreams: a failed piece fails that upstream's attempt, and the network gives the whole range to the next upstream (`architecture/evm/eth_getLogs.go:470–474`). The range check requires both `fromBlock` and `toBlock` (`architecture/evm/block_range.go:17–18`, `:50–110`). A request that spans the archive and a primary therefore has no single holder.

On the Base Sepolia measurement, head 74 826 327 minus floor 61 000 000 is a window of 13 826 327 blocks. At 432 000 blocks per day that window is 32.01 days of chain time. The dated points that record a head give the same order of window:

| Date | Head | Floor | Window |
|---|---|---|---|
| 19 Dec 2026 | 73 795 774 | 60 000 000 | 13 795 774 |
| 20 Dec 2026, 17:44 UTC | 74 333 859 | 60 500 000 | 13 833 859 |
| 21 Dec 2026, this session | 74 826 327 | 61 000 000 | 13 826 327 |

The floor step on those points is 500 000 blocks. The 17 Dec point, floor 59 500 000, has no head on record and is not a window.

Ethereum Sepolia primaries measured floor 0 this session. No earlier Ethereum Sepolia floor point is on record. The window is treated as constant, the floor moves with the head, and the margin canary is the instrument that measures the floor from then on. While that floor remains 0, a Base Sepolia step is not copied onto Ethereum Sepolia.

Canary interval is one day (`.github/workflows/provider-canaries.yml:9–10`). Writer ranges are 10 000 and 1 000 (`lib/architecture/erpc-writer-transport.ts:27–28`). Publication latency is the maintainer's decision of 22 Dec 2026: 7 days for a red canary to be built, reviewed, merged, and deployed on the path in §g.

Base Sepolia threshold, in blocks:

500 000 + 432 000 + 7 × 432 000 + 10 000 = 3 966 000

At 432 000 blocks per day that threshold is 9.18 days. The canary turns red when `newest cut − measured primary floor` is below 3 966 000. The writer range stays the point at which a spanning `eth_getLogs` has no single holder. The canary does not wait for that range.

Inequality. A green canary has margin at least 3 966 000. One 500 000-block step immediately after leaves at least 3 466 000. 3 466 000 equals one canary interval, plus 7 days of publication, plus the writer range: 432 000 + 3 024 000 + 10 000. The gap cannot open before the new cut is deployed.

Publication interval implied by this session's window: margin falls from 13 826 327 to the threshold 3 966 000, a drop of 9 860 327 blocks, which is 22.82 days at 432 000 blocks per day. The worst margin the rule allows while the canary is still green is the threshold, 3 966 000 blocks.

Ethereum Sepolia threshold, while the canary still measures floor 0 and no step has been observed: one canary interval plus 7 days of publication plus the writer range, at this session's rate. One day is 6 725.829 blocks. The threshold is 8 × 6 725.829 + 1 000 = 54 806.632 blocks, 8.15 days. If the canary later measures a positive floor and a step, the threshold adds that measured step. Until then the margin is the newest cut itself.

Two residuals remain:

1. An abrupt retention cut below the copy's age opens a gap at once. Only the server's `ponder_rpc_cache_1` still holds that band.
2. A writer offline longer than the primary window cannot start: its cached block is below the floor and is not in the copy.

### Archive row and the head ballot

Pinned eRPC `0.6.0`:

- `evmTipObservation` sets `boundCapped` only when `head > 0 && *exact < head`, and `head` is that row's state-poller value (`erpc/networks.go:726–750`). `latest = cut = exactBlock` leaves the row a live voter at `cut` (`erpc/network_intake.go:728–751`).
- Default quorum is 2 (`common/defaults.go:2637`). With two voters the served tip is the lower head (`common/served_tip.go:143–157`, quorum `Of` at `:47–56`). On Base Sepolia that lower head is the cut. The regression guard has nothing remembered at cold start (`erpc/networks.go:2102–2127`). Ethereum Sepolia's third voter hides the same defect.
- A static cap does not vote while a live head is present, and it does vote when no live head is present (`erpc/network_intake.go:700–720`).
- `skipStatePoller` leaves no poller. The `eth_getLogs` range check requires one (`architecture/evm/block_range.go:42–47`) and reads `LatestBlock()` (`:64`, `:71`). `EvmHeadReaches` is `head + headLagToleranceBlocks >= bn` (`common/architecture_evm.go:118–120`); the default tolerance is 0 (`common/config.go:1536–1541`). A head of 0 does not reach a history `toBlock`.
- The range check also runs when the upstream split threshold is above 0 (`architecture/evm/eth_getLogs.go:483–493`). Production thresholds are above 0 (`lib/architecture/erpc-upstream-config.ts:348`, `:367`, `:375`).
- A voter needs a poller, a state other than syncing, and a head above 0 (`erpc/network_intake.go:600–605`, `:728–738`). `skipWhenSyncing` defaults to false (`common/defaults.go:2261–2265`), so a syncing row is still forwarded (`upstream/upstream.go:1625–1628`).
- Initial syncing state is `Unknown` (`common/architecture_evm.go:227–233`). The poller marks `Syncing` only after an `eth_syncing` answer of true (`architecture/evm/evm_state_poller.go:599–613`). Until that answer, a polled head can vote.

The local run of the pinned image is in §d. Answering `eth_syncing` true, with `latest` and `finalized` equal to the cut, still resolved `latest` to the cut while the primary withheld its head. A selection policy that returned only the primary for method `*` also resolved `latest` to the cut. Both are rejected.

## Decision

Kargain keeps one history archive per commercial EVM chain, and each publication also dumps `kargain_svm_raw` and `kargain_metadata`. The writer reaches the EVM archive as one eRPC upstream row per chain. The archive replaces the Tenderly rows.

### a. RPC layer

This section states the rules this ADR keeps. The production table stays owned by [`lib/architecture/erpc-upstream-config.ts`](../../lib/architecture/erpc-upstream-config.ts) until the implementation PR.

- Pin. eRPC `0.6.0`, image `ghcr.io/erpc/erpc@sha256:06dfeda4e244bc20e2d194ee86fd72ee5cef64136a1a37872e6cf549a96a277d`, owner [`lib/architecture/erpc-pin.ts`](../../lib/architecture/erpc-pin.ts). Compose and the evidence harness read that pin.
- Upstreams. Public keyless primaries only. No paid or keyed endpoints. Base Sepolia primary: `https://base-sepolia-rpc.publicnode.com`. Ethereum Sepolia primaries: `https://sepolia.drpc.org` and `https://sepolia.rpc.sentio.xyz` (`lib/architecture/erpc-upstream-config.ts:343–385`). The Tenderly rows in that table stay until the implementation deletes them (§i).
- Admission. A provider that answers `null` or a log array below its floor is never admitted. The block at the measured floor and the tip must be served. One block below a positive floor, `eth_getBlockByNumber` and `eth_getLogs` must each answer with an error. `sepolia.base.org` stays out on this session's measurement. Base Sepolia dRPC stays out because the block one step below its floor returned `null`.
- Writer URL and range. The commercial writer URL and the per-chain `eth_getLogs` range stay in [`lib/architecture/erpc-writer-transport.ts`](../../lib/architecture/erpc-writer-transport.ts). Those ranges are 10 000 on Base Sepolia and 1 000 on Ethereum Sepolia (`:27–28`).
- Range split. eRPC does not split one range across two holders (`architecture/evm/eth_getLogs.go:470–474`). The range check requires both ends (`architecture/evm/block_range.go:50–110`). The split threshold is per upstream. Network `getLogsMaxAllowedRange` defaults to 30 000 (`common/defaults.go:2767–2769`). The production builder sets the chain ranges above.
- Cache. Finalized block answers are cached in eRPC memory for the process lifetime: connector `memory`, methods `eth_getBlockByNumber|eth_getBlockByHash`, finality `finalized`, `ttl: "0"` (`lib/architecture/erpc-upstream-config.ts:116–123`). `ponder_rpc_cache_1` stays the indexer pipeline cache.
- Budgets. Keyless primaries carry no Kargain budget (`lib/architecture/erpc-upstream-config.ts:332–333`).
- Deploy. The deploy owns eRPC reconcile and waits until every commercial network answers `GET /main/evm/<chainId>/healthcheck` with HTTP 200 (`scripts/lib/erpc-deploy-health.ts:23`, `scripts/lib/ponder-deploy-switch.ts:81`). Config mounts stay file-by-file: production mounts `lib/architecture/erpc-writer-transport.ts`, `lib/architecture/erpc-upstream-config.ts`, and `scripts/erpc/config/production.ts` (`lib/architecture/erpc-config-mounts.ts:31–35`). The server sets `includeErrorDetails: true` (`lib/architecture/erpc-upstream-config.ts:232`).
- Preflight causes. eRPC JSON-RPC causes are classified from the `ErrUpstreamsExhausted` node: `budget_exhausted` when any asked upstream's cause is a budget or capacity rule; `history_pruned` only when every asked upstream answered missing data or below its floor; otherwise `unreachable` when any asked upstream failed on transport, timeout, or server error (`scripts/lib/ponder-rpc-probe.ts:329–349`). After the start-block probe, deploy preflight checks the chain block-time invariant through eRPC.
- Chain id. A configured chain id that differs from the detected chain id is fatal at bootstrap (`upstream/upstream.go:1528–1537`).
- Missing data. The archive refusal text `requested data is not available` is on eRPC's missing-data list (`architecture/evm/util.go:59`).
- Identities. The indexing identity is the static-import closure of `ponder.config.ts`, `ponder.schema.ts`, and the indexing glob, plus `Dockerfile.ponder`, `pnpm-lock.yaml`, and the runtime slice of `package.json` (`docs/adr/0016-one-writer-schema-per-indexing-identity.md:102`, `scripts/lib/ponder-executable-fingerprint.ts:24–34`). The executable identity adds the `src/api/index.ts` closure and `docker-compose.yml` (`0016:103`, `ponder-executable-fingerprint.ts:36–39`). A new segment changes neither digest. Adding the archive service changes `docker-compose.yml`.

### b. What the archive holds

One Kargain-format archive per EVM chain. A segment holds, as raw node JSON:

- every log of the segment's address set in the segment's range, all topics;
- every full block that holds one of those logs;
- each registry start block in the range;
- the segment's boundary block.

Segments are immutable and append-only. A new segment runs from the previous cut to a finalized block. The owner of the format and of the cut is the manifest module named in §f. The writer and restore never skip a range: a block that is outside the archive and outside every primary's measured window is an explicit error.

### c. Serving component

A Compose JSON-RPC process on the internal `kargain` network answers the archive row. It is not published on a host port. Before it listens, restore loads every segment the manifest names, checks byte size and SHA-256, and refuses to serve when a segment is missing or a digest fails. A refused restore leaves the process down; eRPC then has no archive upstream, and a read that only the archive can answer fails explicitly.

The process answers only what the loaded segments hold, plus the eRPC probes in §d. Any other request returns JSON-RPC error message `requested data is not available`.

**Correction (2026-12-22, maintainer decision on #174):** the process serves only the set that restore last verified: a copy of the manifest and the segments it names, switched as one step. It never reads the manifest from the checkout. A failed restore refuses the deploy and leaves the previous verified set in service. Preflight compares the digest of the served manifest with the committed one. Reason, from a model of the deploy with a crash after every mutation, with and without a host reboot, plus a failed restore and an archive that does not start (48 end states, 24 of them for a new segment on a running archive): container file mounts resolve the checkout again on restart, and a refused deploy leaves the checkout at the new commit. A server that reads the manifest from the checkout leaves 9 of 24 new-segment end states red, because a refused restore followed by a reboot leaves the archive down and the writer cannot start. A restore that is not atomic leaves 9 of 30 red. A server that reads only the last verified set leaves 5 of 24 red, all the same fault: a verified set whose server does not start.

### d. Answers to eRPC's own requests

Pinned eRPC `0.6.0` source:

- Bootstrap calls `eth_chainId` (`upstream/evm_upstream_ops.go:21`). The archive returns the chain id of the loaded segments.
- The state poller asks `eth_getBlockByNumber` for `latest` (`architecture/evm/evm_state_poller.go:1306`) and `finalized` (`:2208`), as a header (`:2817`). The archive answers both tags with `requested data is not available`. It does not return the cut, and it does not report the chain head.
- The sync probe is `eth_syncing` (`architecture/evm/evm_state_poller.go:2864`). The archive returns `false`.
- A numbered read the archive does not hold uses the refusal in §c.

The archive row keeps its state poller. `skipStatePoller` stays unset. `skipWhenSyncing` stays false. Because `latest` and `finalized` are missing data, the poller head stays 0. `tipVoterRank` casts no vote for a head of 0 (`erpc/network_intake.go:738–740`). The row is not on the latest ballot and not on the finalized ballot.

The archive row sets `blockAvailability.upper.exactBlock` to the newest cut. A numbered read or an `eth_getLogs` range above the cut skips the row (`erpc/networks.go:4929–4936`). The lower bound is 0.

The range check reads the poller head. With head 0 and the default tolerance 0, a history `toBlock` does not pass. The archive row sets `headLagToleranceBlocks` to the same newest cut. `EvmHeadReaches` then holds for every `toBlock` at or below the cut (`common/architecture_evm.go:118–120`). A `toBlock` above the cut is already outside `upper.exactBlock`. The tolerance is the cut, read from the manifest. It is not a second cut, and it is not a reported head. The archive still refuses `latest` and `finalized`.

Tip reads stay on primaries. While no primary has a head, `latest` fails with missing data. The archive does not supply that head.

Local run of the pinned image `ghcr.io/erpc/erpc@sha256:06dfeda4e244bc20e2d194ee86fd72ee5cef64136a1a37872e6cf549a96a277d`, Compose project `kargain-115-erpc`, mocks and config under `/tmp/kargain-115-measure/erpc-run/`. Command `node /tmp/kargain-115-measure/erpc-run/run.mjs`, started `2026-12-21T21:11:25Z`, ended `2026-12-21T21:11:56Z`. Primary head 1 000 000, archive cut 800 000. The primary withheld `latest` and `finalized` until the hold file was written. Readiness was the first successful `eth_chainId`. The run used no sleep. After the run, `docker compose -p kargain-115-erpc down -v` left no container of that project. The run built no image.

| Profile | While the primary withheld tip | After the primary answered | History `eth_getLogs` 100 000–100 010 |
|---|---|---|---|
| Archive refuses `latest` and `finalized`; `headLagToleranceBlocks` 800 000; `upper.exactBlock` 800 000 | `latest` and `finalized` returned `requested data is not available` | `latest`, `finalized`, and `eth_blockNumber` were 1 000 000 on the first request | served, length 1; numbered read 100 000 served; cut block 800 000 served |
| Same refusal, tolerance 0 | tip refused | tip 1 000 000 | refused: `block not found for eth_getLogs, requested toBlock 100010 is not yet available on the node (latestBlock: 0, finalizedBlock: 0)`. Numbered reads 100 000 and 800 000 still served |
| `eth_syncing` true, `latest` = `finalized` = cut = `exactBlock` | `latest` and `finalized` 800 000 | `latest` and `finalized` 1 000 000 | served |
| `eth_syncing` false, `latest` = cut = `exactBlock` | 800 000 | 800 000 | served |
| `skipStatePoller` true | 800 000 | 800 000 | served on this run |
| Selection policy returns only the primary when `ctx.method === "*"` | 800 000 | 800 000 | served |

The refuse-tip row is the decision. The zero-tolerance row is the negative control for the range check: numbered history reads do not need the tolerance, and history `eth_getLogs` does. The syncing row, the current cut answers, `skipStatePoller`, and the selection policy each resolved `latest` to the cut on cold start. The start-block read of the scaled mock, block 100 000, was served on the first request in the refuse-tip profile.

### e. Address-set change

Each segment records the address set it was built for. An old segment stays valid for that set.

When a contract is added to indexing and its start block is below the newest cut, publication writes a new segment for that address from its start through the current cut, appends that segment to the manifest, and restore loads it. Only after that restore does the writer index the new address. The old segments are not rewritten.

**Correction (2026-12-25, maintainer decision on #174):** the manifest states, per chain, the addresses that are indexed now and the start block of each. Publication writes them from the registry. Segments of a contract that left the registry stay valid, immutable and served. They are not rewritten or removed.

### f. File format, manifest, and cut

The manifest in git is the trust anchor. For each segment it records chain, inclusive range, address set, format version, byte size, and SHA-256. Restore checks every byte against that record before the process serves.

The eRPC row's `upper.exactBlock` and `headLagToleranceBlocks` are the newest cut in the manifest for that chain. The manifest is the one owner of the cut. The upstream table reads that bound; it does not store a second copy.

Segment files are public GitHub release assets of this repository. The manifest names the asset and the digest.

**Correction (2026-12-22, maintainer decision on #174):** the manifest also records the two dumps of the newest publication, `kargain_svm_raw` and `kargain_metadata`: store, format version, byte size, SHA-256, and asset. Without that record restore cannot check them.

**Correction (2026-12-25, maintainer decision on #174):** the cut of a chain is the lowest contiguous covered end over the addresses the manifest states for that chain, each counted from its own start. An address that is not in that list does not bound the cut. Every registry address, with its start, is in the list and is covered from its start through the cut.

### g. Publication path

Two paths were compared on the constraint that holds.

[GitHub's `GITHUB_TOKEN` note](https://docs.github.com/en/actions/concepts/security/github_token): when a workflow using `GITHUB_TOKEN` creates or updates a pull request, the resulting `pull_request` event with activity type `opened`, `synchronize`, or `reopened` creates workflow runs in an approval-required state. A workflow `permissions:` key is in the reviewed file. It is not the blocker. The issue forbids a new token or secret. A merge to `master` requires the `gates` job (`.github/workflows/ci.yml:349`).

A scheduled workflow can build a segment and upload the release asset with `GITHUB_TOKEN`. Its manifest pull request, opened with that token, leaves `gates` in the approval-required state. That pull request does not get an ungated `gates` run, so it cannot merge under the ruleset. The maintainer would still approve the workflow runs, and the manifest would still need a reviewed merge.

The maintainer command builds the segment from keyless sources. The first Base Sepolia seed may read the Tenderly gateway once, within that gateway's measured budget. The command runs on the maintainer's machine with credentials the maintainer already has. It uploads the release asset and opens a pull request for the manifest. That pull request is not opened by `GITHUB_TOKEN`, so its `gates` run starts without an approval banner. The manifest lands only through a reviewed merge with `gates` green. After the merge, restore uses the merged manifest.

The pick is the maintainer command. Per publication the maintainer runs that command, reviews the manifest pull request, and merges it. On the Base Sepolia interval implied by this session's window, that is about once every 22.82 days. The daily canary says when the command is due. The manifest stays the trust anchor.

The seed is checked against the server's `ponder_rpc_cache_1`: every cached log of the registry addresses is in the archive, and every cached block hash matches. The archive may hold more logs than the cache.

### h. Identities, restore, and preflight

The archive files and the manifest are inputs of neither identity in §a. A new segment changes neither digest, so it does not reindex. Adding the archive Compose service changes `docker-compose.yml`, which is an executable-identity input: the writer restarts once on the same schema.

Restore order on deploy and rollback:

1. Restore and digest-check EVM segments, then start the archive process.
2. Start eRPC, whose archive row upper bound and head-lag tolerance come from the manifest.
3. Restore `kargain_svm_raw` and `kargain_metadata` dumps.
4. Run preflight, then start the writer, `svm-ingest`, and metadata capture.

**Correction (2026-12-22, maintainer decision on #174):** step 1 restores into a new verified set and switches the served set in one step only after every segment passed the check (§c correction). A failed restore refuses the deploy, and the previous verified set stays in service. Preflight compares the served manifest with the committed one.

**Correction (2026-12-22, maintainer decision on #174):** the dumps of step 3 are restored by the deploy that starts `svm-ingest` and `metadata-capture`, before those services start, and only into an empty store. A store that holds rows is never changed; restore reports it as kept.

Scenarios:

- Normal start, cache warm or cold, primary healthy: history at or below the newest cut is served by the archive row; tip stays on primaries. A cold start with one primary plus the archive resolves `latest` to the primary head.
- Archive segment missing or digest mismatch: the archive process does not serve; preflight refuses; the running writer is left in place.
- Primary floor rises but stays at least the canary threshold below the newest cut: the archive still covers the band; the canary stays green.
- Residual 1: the canary turns red, and a read in the gap is an explicit error unless `ponder_rpc_cache_1` holds it.
- Residual 2: writer start reads the cached block (`runtime/index.js:50–55`). If that block is below the primary floor and above the newest cut, neither the archive nor the primary holds it, and start fails explicitly.

Preflight keeps the start-block read and the start-window `eth_getLogs` (`scripts/lib/ponder-rpc-probe.ts:456–485`) and the block-time check. After this decision those start reads are served by the archive row when the primary does not hold the start block. Preflight also refuses when the manifest digest check fails or the archive process is not answering. When every upstream of a chain refuses, the request fails. The archive is one of those upstreams, and its refusal is missing data, not a silent skip. Preflight does not retry. The local run served the scaled start-block read on the first request.

### i. Tenderly rows leave the RPC statement

The implementation deletes, from the production table and its builder:

- protected rows `84532-tenderly` and `11155111-tenderly` (`erpc-upstream-config.ts:351–358`, `:378–385`);
- the protected role, its required upper bound, and its score;
- budget `budget-tenderly-gateway` and the 84/h constants (`:99–100`, `:338`);
- protected `statePollerInterval` default `5m`.

What still names those rows today is the owner module, the provider registry entries `rpc-erpc-base-sepolia-tenderly` and `rpc-erpc-ethereum-sepolia-tenderly` (`lib/architecture/providers.ts:367–384`), the eRPC harness tables, and the policy tests of that table. No handler in `src/`, no wallet read, and no ingest path calls the Tenderly gateway. Product reads use eRPC or the registry RPC owners. After the rows are deleted, those registry entries and harness rows go with them. Nothing else depends on the protected role, the shared budget, or the protected poller interval.

Until that implementation lands, the current table remains the running configuration. This ADR PR changes no runtime file.

### j. Margin canary

The daily provider canaries (`.github/workflows/provider-canaries.yml:9–10`) gain one row per commercial EVM primary. The row measures that primary's floor by the same bisection admission uses, and reads the newest cut from the manifest. It turns red when `newest cut − floor` is below the threshold in the sliding-floor model: 3 966 000 blocks on Base Sepolia, and 54 806.632 blocks on Ethereum Sepolia while that chain's measured floor remains 0 and no step has been observed. The writer range is not the canary threshold.

### k. Invariants and gates

1. The writer starts, restarts, and rolls back on the production table. Gate: `pnpm ponder:writer-start` and deploy preflight.
2. Every read in the census has a source: primaries near the head, the archive row at and below the newest cut, `svm-ingest` on its configured Solana RPC, metadata capture on its gateways. Gate: the harness in the follow-up list, and preflight.
3. Tip reads reach primaries only. Gate: the archive row refuses `latest` and `finalized`, and the harness case that a cold start resolves `latest` to the primary head.
4. Recovery depends on no third party's quota. Gate: a fresh index from the start blocks with no Tenderly row, and restore of the two dumps.

### l. Dump columns

Every published byte is public chain data or a field the public indexer API already serves.

`kargain_svm_raw.structured_payload` (`svm-ingest/db/schema.sql:11–24`): `id`, `namespace`, `slot`, `tx_index_in_block`, `log_index`, `tx_signature`, `emitting_program`, `discriminator`, `event_name`, `contract_name`, `payload_bytes`, `observed_at`. The payload, signature, program, slot, and order are observed chain data. `observed_at` is the ingest clock of that observation.

`kargain_svm_raw.ingest_refusal` (`:35–53`): refusal identity, optional chain coordinates, kind, discriminator, detail, `observed_at`. These are ingest observations of chain transactions, including a refused one.

`kargain_svm_raw.ingest_cursor` (`:64–70`): namespace, last contiguous slot, bootstrap and catch-up state, `updated_at`. The slot is chain progress. The state fields are required to restore that progress.

`kargain_metadata.passport_document` (`lib/metadata-capture/schema.ts:20–34`, additive columns `:58–68`): namespace and URI are on-chain document identity. `bytes` is the document the URI commits to (ADR 0020). `signature`, `owner`, `target`, `anchor`, and `tags` are the capture proof of that public document. `vin`, `make`, `model`, `year`, `fields`, `cover_photo_uri`, and `location_label` are served on passport reads (`src/lib/ponder-metadata-join.ts:73–92`).

`kargain_metadata.kar_pro_document` (`schema.ts:37–48`, `:71–72`): the same proof columns, plus `slug` and `fields`, served on Kar Pro reads (`ponder-metadata-join.ts:96–104`).

`kargain_metadata.capture_pass` (`schema.ts:51–54`): `id` and `completed_at`. `completed_at` is served as `lastPassCompletedAt` (`src/api/lib/ponder-metadata-status.ts:37–44`).

The retired table `kargain_svm_raw.metadata_snapshot` is not published: it has no reader and is not converted ([ADR 0020](./0020-metadata-captured-outside-indexers.md)).

The EVM archive holds node JSON of logs and blocks. Those objects are public chain data. `ponder_rpc_cache_1` is not published; the seed check reads it on the server. Its log and block columns (`node_modules/ponder/dist/esm/sync-store/schema.js:34–54`, `:108–120`) are chain fields Ponder cached.

### m. Extension

Mainnet, a further EVM chain, and the SVM follow the same shape: a new chain or program adds segments from its own start; another provider or an own node joins as an upstream row; the archive grows with Kargain's logs and the blocks that hold them. At 10× activity the archive grows with that activity. Head traffic stays on primaries.

## One rejected alternative and why

Keeping the Tenderly protected rows as the history source. A cold backfill of the Base Sepolia band below the primary floor depends on that gateway's request budget and daily byte egress, and the band between the start window and the measured floor had no admitted primary source on 2026-12-21. Recovery would still depend on that third party's quota.

## Consequences

- The production table loses the Tenderly rows, the protected role, the shared 84/h budget, and the protected poller interval, in the implementation that follows this ADR.
- The Base Sepolia primary floor measured on 2026-12-21 is 61 000 000. The configured table value 59 500 000 stays unused by admission.
- `sepolia.base.org` remains inadmissible below its floor. Base Sepolia dRPC remains inadmissible because the block below its floor returned `null`.
- A new segment does not change the indexing identity or the executable identity. Adding the archive service to Compose restarts the writer once on the same schema.
- Follow-up work, by content, after this ADR is merged:
  - Harness: a simulated eRPC with the archive row, and planted cases shown red: an address outside the set, a range across the cut, a missing block, a corrupted byte. Planted case: eRPC cold start with the Base Sepolia pool, one primary plus the archive, resolves `latest` to the primary head.
  - Implementation proof: `pnpm ponder:writer-start` green with no Tenderly row; a fresh local Docker index from the start blocks, with no Tenderly row, reaches `/ready` and `/read-path-ready` on both EVM chains; SVM raw and metadata restored from the archive, with `pnpm svm-raw:replay-digest` matching; a timed restore drill, with its command.
- This ADR PR ships the decision and the measurements. It does not add the archive process, the manifest, or the table change.

## Status

Accepted (2026-12-22). The corrections dated 2026-12-22 and 2026-12-25 are the maintainer decisions on #174.
