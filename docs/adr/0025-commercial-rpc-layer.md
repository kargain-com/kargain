# 0025 — Commercial RPC layer

Supersedes [ADR 0023](./0023-kargain-history-archive.md).

## Context

The history archive of ADR 0023 is withdrawn before any production use. Nothing replaces it. Production stays as it runs today: the Ponder writer reaches public keyless RPC providers through the Compose `erpc` service, and the production table still carries the Tenderly protected rows.

ADR 0023 superseded ADR 0022 and became the statement of the commercial RPC layer. Without the archive, neither text describes the rules in force. This ADR is that statement. A reader needs neither 0022 nor 0023.

Reindexing does not need a second history store. Ponder keys `ponder_rpc_cache_1` by address and topic (`ponder@0.18.2`, `dist/esm/runtime/fragments.js:246`). Deploy retention never selects `ponder_rpc_cache_1` (`docs/indexer/OPERATIONS.md`, Retention). A later reindex is served from that cache while addresses and events stay the same. Only a new event or address whose history lies below the primary's floor, or an empty database, needs another source.

Line numbers below are the sources on this tree. Pinned eRPC line numbers are tag `0.6.0`, commit `042cd6653481d3df7d9294543f1c5997182a37bc`. `package.json` pins `ponder` at `^0.18.2` (`package.json:189`).

### Writer RPC census

Commercial chains have no websocket URL: the writer RPC is `commercialErpcRpcUrl` (`scripts/lib/ponder-env.ts:134`). `src/` has no `context.client`.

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

Below a primary floor the writer therefore needs the logs of the registry addresses, the full blocks that hold those logs, and the start blocks. On Base Sepolia the start block is served by the protected row. While addresses and events stay the same, later backfill of those reads is served from `ponder_rpc_cache_1`. The band between that start window and the primary floor has no production source (Accepted limits). A writer offline longer than the primary's window cannot start: its last cached block is then below the floor (`ponder/dist/esm/runtime/index.js:50–55`).

`svm-ingest` reads `getFirstAvailableBlock`, `getSignaturesForAddress`, and `getBlock` (`svm-ingest/rpc-client.ts:238–256`, `svm-ingest/ingest-loop.ts:141`, `:181`, `docs/indexer/OPERATIONS.md:114`). Startup refuses when `getFirstAvailableBlock` is above the required start slot.

Deploy preflight reads `eth_chainId`, the start block, and `eth_getLogs` over the writer window for the registry addresses (`scripts/lib/ponder-rpc-probe.ts:443`, `:456–458`, `:480–485`). Preflight does not retry a refused start read.

## Decision

The Ponder writer reaches public keyless RPC providers through a self-hosted eRPC proxy on the Compose internal network. Provider lists, floors, and the protected start-window bounds live in reviewed configuration in git. The probe admits upstreams. Commercial-chain transport has one owner in git.

### a. Pin and supply chain

- Version: eRPC `0.6.0`.
- Image: `ghcr.io/erpc/erpc@sha256:06dfeda4e244bc20e2d194ee86fd72ee5cef64136a1a37872e6cf549a96a277d`.
- License: Apache-2.0.
- Owner: [`lib/architecture/erpc-pin.ts`](../../lib/architecture/erpc-pin.ts). Compose and the evidence harness read that pin. A floating tag without digest is policy-red (`test/erpc-pin-policy.test.ts`).

### b. Writer URL and range

The commercial writer URL and the per-chain `eth_getLogs` range stay in [`lib/architecture/erpc-writer-transport.ts`](../../lib/architecture/erpc-writer-transport.ts). Those ranges are 10 000 on Base Sepolia and 1 000 on Ethereum Sepolia (`:27–28`). The derived URL is `http://erpc:4000/main/evm/<chainId>`. There is no `PONDER_RPC_URLS_*` and no `PONDER_GETLOGS_BLOCK_RANGE_*` in the server `.env`. The module is data-only. A provider change does not change the indexing identity ([ADR 0016](./0016-one-writer-schema-per-indexing-identity.md)).

eRPC does not split one range across two holders (`architecture/evm/eth_getLogs.go:470–474`). The range check requires both ends (`architecture/evm/block_range.go:50–110`). The split threshold is per upstream. Network `getLogsMaxAllowedRange` is the writer range.

### c. Production table

The production table is owned by [`lib/architecture/erpc-upstream-config.ts`](../../lib/architecture/erpc-upstream-config.ts) (`PRODUCTION_ERPC_UPSTREAM_TABLE`, `:335–388`). The production entry is [`scripts/erpc/config/production.ts`](../../scripts/erpc/config/production.ts). Public keyless providers only. No paid or keyed endpoints. No secrets. thirdweb stays excluded.

| Chain | Id | Endpoint | Role | Lower | Upper | Split |
|---|---|---|---|---|---|---|
| Base Sepolia | `84532-publicnode` | `https://base-sepolia-rpc.publicnode.com` | primary | 59 500 000 | — | 1 000 |
| Base Sepolia | `84532-tenderly` | `https://base-sepolia.gateway.tenderly.co` | protected | 0 | 46 129 703 | 10 000 |
| Ethereum Sepolia | `11155111-drpc` | `https://sepolia.drpc.org` | primary | 0 | — | 100 |
| Ethereum Sepolia | `11155111-sentio` | `https://sepolia.rpc.sentio.xyz` | primary | 0 | — | 100 |
| Ethereum Sepolia | `11155111-tenderly` | `https://sepolia.gateway.tenderly.co` | protected | 0 | 11 592 965 | 100 |

Registry start blocks are 46 119 704 on Base Sepolia and 11 591 966 on Ethereum Sepolia (`lib/web3/commercial-active.ts:314`, `:410`). Each protected upper bound is the last block of the writer start window: start block + writer range − 1.

Admission (`pnpm erpc:upstream-probe`): a provider that answers `null` or a log array below its floor is never admitted. Head-floor admission measures the floor by bisection between the registry start block and the endpoint head. The block at that floor and the tip must be served. One block below a positive floor, `eth_getBlockByNumber` and `eth_getLogs` must each answer with an error. Any explicit error below the floor is a refusal. A configured floor does not decide admission.

Vendor rule: vendor identity is the registrable domain of the endpoint host (`erpcVendorFromEndpoint`). No free vendor is a primary on more than one chain. Two primaries on the same chain do not share a vendor. No primary shares a vendor with a protected row.

### d. Roles, scores, and the protected start window

Roles are about quota, not history depth.

- **Primary** carries tip traffic and failover. Floor is 0 when the provider holds full history, otherwise the measured head floor. Score `overall: 2`. Keyless primaries carry no Kargain budget.
- **Protected** is a tight quota: score `overall: 0.2`, start window only. It carries `blockAvailability.upper.exactBlock` at the last block of that window. Production keeps one protected row per chain and the default selection policy.

While a primary is registered, tip never reaches a protected row. Ethereum Sepolia has two primaries from different vendors, so tip failover is primary → primary while either is healthy. Base Sepolia has one primary. When that primary has no live head, the capped protected row votes with its cap and `latest` resolves to that cap; the shared budget is then spent and the writer exits 75 until the primary recovers.

The Base Sepolia band between the start window and the primary floor is a named gap. Planned backfill through that band is withdrawn.

### e. Budgets and the protected poller

eRPC rate-limit rules count requests, not bytes. One budget id is one counter for every upstream that references it. The Tenderly gateway's per-address egress covers both commercial chains, so the two protected rows share `budget-tenderly-gateway`.

The protected budget is `maxCount: 84`, `period: 1h` (`ERPC_PROTECTED_BUDGET_MAX_COUNT`, `ERPC_PROTECTED_BUDGET_PERIOD`). Permit takers are each protected row's `finalized` poll (one permit per poll; head asks take no permit) and the start and preflight reads. The value stays 84 unless a measurement shows it is wrong.

Protected `statePollerInterval` is `5m`. `skipStatePoller` is not set. No `statePollerDebounce` is configured. The writer poll interval stays at Ponder's default 1 000 ms.

### f. Cache

eRPC caches finalized `eth_getBlockByNumber|eth_getBlockByHash` in process memory for the process lifetime: connector `memory`, `ttl: "0"`, bounded by `maxItems: 10000` and `maxTotalSize: "64MB"` (`lib/architecture/erpc-upstream-config.ts:102–127`). There is no Postgres cache and no eRPC secret.

The writer's tip reads are never cached. The cache holds `eth_getBlockByNumber|eth_getBlockByHash` only, not `eth_getLogs`. The Base Sepolia start block is read from the protected row once per eRPC process lifetime; later writer starts in that lifetime hit the cache. If `erpc` is recreated while the protected provider refuses, a writer start fails until that provider answers. A deploy that changes the writer depends on that provider every time, because the preflight reads `eth_getLogs` over the start window and the cache holds blocks only. The running writer is not affected. No indexed data is lost.

`ponder_rpc_cache_1` stays the indexer pipeline cache. eRPC memory is a transport edge for the process lifetime. Neither replaces the other. Never drop `ponder_rpc_cache_1`.

### g. Routing, deploy, and preflight

For requests whose block number eRPC can resolve, an upstream whose `blockAvailability` does not cover that number is skipped. When the request does not yield a positive block number, the gate fail-opens. Safety for those requests is admission of explicit refusal-with-error providers, and eRPC treating numeric-block `null` as missing data.

A configured `evm.chainId` that differs from the detected chain id is fatal at bootstrap (`upstream/upstream.go:1528–1537`).

The deploy owns eRPC reconcile. One configuration identity ([`lib/architecture/erpc-config-identity.ts`](../../lib/architecture/erpc-config-identity.ts)) digests the image pin plus the production mount file bytes from [`ERPC_PRODUCTION_CONFIG_MOUNT_PATHS`](../../lib/architecture/erpc-config-mounts.ts). Production mounts `lib/architecture/erpc-writer-transport.ts`, `lib/architecture/erpc-upstream-config.ts`, and `scripts/erpc/config/production.ts`. On every deploy and rollback the deploy recreates `erpc` when that identity differs, otherwise starts it, then waits until every commercial network answers `GET /main/evm/<chainId>/healthcheck` with HTTP 200. The server sets `includeErrorDetails: true`.

End-to-end preflight classifies eRPC JSON-RPC causes from the `ErrUpstreamsExhausted` node (`scripts/lib/ponder-rpc-probe.ts:339–349`): `budget_exhausted` when any asked upstream's cause is a budget or capacity rule; `history_pruned` only when every asked upstream answered missing data or below its floor; otherwise `unreachable` when any asked upstream failed on transport, timeout, or server error. After the start-block probe, deploy preflight checks the chain block-time invariant through eRPC.

When every upstream of a chain refuses, eRPC fails the request. Ponder's existing retry and exit-75 behaviour remains. Preflight refuses a deploy whose admitted upstream set cannot serve the registry start block through eRPC.

### h. Identities

The indexing identity is the static-import closure of `ponder.config.ts`, `ponder.schema.ts`, and the indexing glob, plus `Dockerfile.ponder`, `pnpm-lock.yaml`, and the runtime slice of `package.json` ([ADR 0016](./0016-one-writer-schema-per-indexing-identity.md) §b, `scripts/lib/ponder-executable-fingerprint.ts:24–34`). The executable identity adds the `src/api/index.ts` closure and `docker-compose.yml`. A provider or eRPC-config change does not change those digests. It does change the eRPC configuration identity, so the deploy recreates `erpc`.

### i. Invariants and gates

1. The writer starts, restarts, and rolls back on the production table. Gate: `pnpm ponder:writer-start` and deploy preflight.
2. Start and backfill reads from the start block are served by `ponder_rpc_cache_1` while addresses and events stay the same. Primaries serve reads near the head; the protected row serves the start window; `svm-ingest` uses its configured Solana RPC; metadata capture uses its gateways. Named exceptions: Base Sepolia between the start window and the primary floor has no production source; a writer offline longer than the primary's window cannot start, because its last cached block is then below the floor (`ponder/dist/esm/runtime/index.js:50–55`). Gate: `pnpm erpc:adr-evidence` and preflight.
3. Tip reads stay on primaries while a primary is registered. Gate: `pnpm erpc:adr-evidence` (tip on primaries only; planted P1–P3 red).
4. A provider that answers `null` or empty for a range it does not hold is never admitted. Gate: `pnpm erpc:upstream-probe`.
5. The eRPC process uses in-memory cache only. Gate: `test/erpc-upstream-config-policy.test.ts` is red when the emitted production cache has any connector other than `memory`; the cache property of `pnpm erpc:adr-evidence` holds in-process reuse.

### j. Accepted limits

- The Base Sepolia start block comes from one protected provider. eRPC keeps it in memory for its process lifetime. If `erpc` is recreated while that provider refuses, a writer start fails until it answers. A deploy that changes the writer depends on that provider every time, because the preflight reads `eth_getLogs` over the start window and the cache holds blocks only. The running writer is not affected and no indexed data is lost.
- A writer offline longer than the primary's window cannot start: its last cached block is then below the floor.
- Base Sepolia between the start window and the primary's floor has no source in the production table. An empty database, or a new event or address whose history lies there, needs a reviewed source first.
- `kargain_svm_raw` has no second copy. On 21 Dec 2026 the Devnet endpoint still served every commercial program from its start slot (ADR 0023, SVM floors).
- Mainnet history is decided by its own ADR (#187).

## Rejected alternatives and why

- **A maintainer-run archive.** Recurring manual publication work.
- **An archive published by CI.** A second, Kargain-operated source of history, while the chain is the source of truth.
- **A persistent eRPC cache in Postgres.** Gives a third-party proxy the credential of the database that holds `kargain_svm_raw`.

## Consequences

- Production Compose, the production eRPC table, and the indexing and executable identities stay as they run today.
- Removing the unused archive changes the bytes of `erpc-upstream-config.ts`, so the next deploy recreates `erpc` once with the same emitted configuration.
- The memory-only cache gate is red when any emitted production connector is not `memory`.
- ADR 0022 stays superseded by ADR 0023. ADR 0023 is superseded by this ADR.
- Follow-up work, by content: a reviewed source for the Base Sepolia band between the start window and the primary floor, when an empty database or a new event or address needs that history; mainnet history.

## Status

Accepted. The maintainer's merge of this ADR PR is the acceptance.
