# 0022 — eRPC proxy for Ponder commercial RPC

## Context

Measured on `f1cc0bc` (incident of 16 Dec 2026) and re-measured on this ADR PR head (`140-erpc-ponder-rpc`, 2026-12-17).

1. **A single-provider list takes the whole indexer down.** Ponder `0.18.2` retries a request up to 10 times (~64 s), re-picks the same provider list each attempt, deactivates on 429/timeout, then exits 75; Compose restarts; every start checks `eth_chainId` before the HTTP server exists, so a refusing provider keeps the public API down. By the evening of 16 Dec 2026 the writer had restarted 324 times since its recreate on 15 Dec.
2. **Every start reads the chain's start block from RPC**, not from Ponder's RPC cache (`ponder/dist/esm/runtime/index.js:39–56`). A provider without the start block cannot serve any start.
3. **The quota is per client address.** The only Base Sepolia history-serving public gateway answered `rate limit exceeded` from the server for hours while answering the same request from another network. Sustained load of a few requests per second exhausted that quota within hours.
4. **Probe of public keyless candidates** (`scripts/lib/ponder-rpc-probe.ts`, windows 100 / 1000 / 10000; verdicts identical across windows unless stated). Re-measured 2026-12-17 on this PR:

   | Chain (start block) | Provider | Verdict (2026-12-17) |
   |---|---|---|
   | Base Sepolia (46 119 704) | `base-sepolia.gateway.tenderly.co` | `ok` at 100 / 1000 / 10000 (was `rate_limited` from the server on 16 Dec) |
   | | `base-sepolia.drpc.org` | `history_pruned`: `eth_getBlockByNumber(46119704)` returned `null` |
   | | `base-sepolia-rpc.publicnode.com` | `history_pruned`: earliest available 59 000 000 |
   | | `sepolia.base.org` | `history_pruned`: earliest available 59 000 000 |
   | Ethereum Sepolia (11 591 966) | `sepolia.gateway.tenderly.co` | `ok` at 100 / 1000; `rpc_error` (`invalid params`) at 10000 |
   | | `sepolia.drpc.org` | `ok` at 100; `window_rejected` above 100 (free plan) |
   | | `ethereum-sepolia-rpc.publicnode.com` | `history_pruned` |

5. **Two refusal shapes.** Some providers refuse a range they do not hold with an explicit error; one answers `null` instead. Ponder retries non-protocol errors and retries a `null` block (`retryNullBlockRequest`).
6. **Mixing is not safe as is.** If k of n providers lack a range, a request for it fails all 10 attempts with probability (k/n)^10. The current admission rule requires every provider to serve the start block, which leaves Base Sepolia with one provider.
7. **Executable model = Docker harness on the pinned image** (`pnpm erpc:adr-evidence`). Design properties green. Planted configuration defects each turn the harness red: (P1) head-only `blockAvailability` floor set below the true floor; (P2) an upstream that answers empty `eth_getLogs` below its floor is admitted; (P3) cache disabled — start fails after history stop. Numbers on the PR head go in Evidence; design properties and planted defects are reported separately.

Today commercial transport is owned by `PONDER_RPC_URLS_<chainId>` (https list) plus `PONDER_GETLOGS_BLOCK_RANGE_<chainId>` ([ADR 0011](./0011-ponder-0-18-upgrade.md), [0012](./0012-deploy-preflight.md), [0013](./0013-preflight-rate-limited.md), choke-point `ponder-rpc-capability`). That model cannot admit head-only providers without risking Context 6.

## Decision

The Ponder writer reaches public keyless RPC providers through a self-hosted [eRPC](https://github.com/erpc/erpc) proxy on the Compose internal network. Provider lists and floors move into reviewed configuration in git; the probe admits upstreams; commercial-chain transport has one owner in git (no environment URL).

### a. Pin and supply chain

- **Version:** eRPC `0.6.0` (tag commit `042cd665`, 2026-12-14).
- **Image:** `ghcr.io/erpc/erpc@sha256:06dfeda4e244bc20e2d194ee86fd72ee5cef64136a1a37872e6cf549a96a277d` — the **OCI index** digest from `docker buildx imagetools inspect ghcr.io/erpc/erpc:0.6.0` (platform manifests differ; see Evidence).
- **License:** Apache-2.0.
- **Owner:** [`lib/architecture/erpc-pin.ts`](../../lib/architecture/erpc-pin.ts) — sole source of version, digest, repository, and `erpcImageRef()`. Compose and the evidence harness read the pin; a floating tag without digest is policy-red (`test/erpc-pin-policy.test.ts`).

### b. Upstreams per chain

- Public keyless providers only. No paid or keyed endpoints. No secrets.
- Each upstream declares `evm.blockAvailability` floors from probe measurements (Context 4).
- A provider that answers `null` or empty for a range it does not hold is **never admitted** (Context 5). The probe verdict `history_pruned` with `returned null` (or empty-for-missing) refuses admission; only explicit refusal-with-error head-only providers may join above their measured floor.

### c. Routing proof

For requests whose block number eRPC can resolve, an upstream whose configured `blockAvailability` does not cover that number is skipped (`erpc/networks.go` `checkEvmUpstreamBlockAvailability`, eRPC `0.6.0` L4839–4904; below-bound refuse at L4897–4904). That covers numeric start-block reads, numeric tip reads, and `eth_getLogs` ranges (range gate requires both `fromBlock` and `toBlock` available — `architecture/evm/block_range.go` L50–110).

**Exception:** when the request does not yield a positive block number (for example `eth_getBlockByHash` for a hash eRPC has not mapped), the gate fail-opens and the upstream is tried (`erpc/networks.go` L4879–4895, fail-open return at L4893–4894). Safety for those requests is not the availability gate. It is:

1. **Admission:** only explicit refusal-with-error head-only providers are admitted — never `null` or empty-for-missing (Decision §b).
2. **Classification:** eRPC treats numeric-block `null` as missing data (`architecture/evm/eth_getBlockByNumber.go` L263–275) and matches pruned-history error text (`architecture/evm/util.go` `IsMissingDataError`, L52–54), so the attempt fails closed on that upstream and the network retries another.

The Docker harness sends a below-floor request by hash through eRPC: the head-only upstream refuses; the history upstream answers.

### d. Budgets and head preference

A rate budget alone does not keep tip traffic off history: history has no upper `blockAvailability` bound, so it remains a candidate for every head request.

**Mechanism:** both history and head-only upstreams stay in the selection set. Head-only upstreams carry `routing.scoreMultipliers.overall: 2`; history carries `overall: 0.2`. eRPC exposes those weights to the selection policy as `u.scoreMultipliers`; `sortByScore` merges them over the base weights (`common/config.go` L1053–1115: `overall` >1 prefers, <1 avoids). The default policy ranks by score (`internal/policy/default_policy.js` L54: `.sortByScore(PREFER_FASTEST)` after health excludes), so tip traffic prefers head-only while they are healthy. When head-only is skipped for a block (`ErrUpstreamBlockUnavailable`) or fails health, the next ordered upstream is history — `tier:fallback` is **not** used for history, because `preferTag('!tier:fallback', …)` (`internal/policy/default_policy.js` L52) would drop history from the candidate set whenever any primary is healthy, and below-floor numeric requests would then exhaust with no history attempt.

**History budget** (period enum `common/config.go` L2813–2822):

| Component | Count |
|---|---|
| State poller tax (default `StatePollerInterval` 30 s — `common/defaults.go` L2175–2179; eRPC polls **every** upstream regardless of score) | ≤2 polls / 30 s ≈ **120 / h** |
| Failover tip room | **60 / h** |
| Planned backfill room | **60 / h** |
| **Budget** | **`maxCount: 240`, `period: 1h`** (≈0.067 RPS) |

That average is an order of magnitude below the Dec 16 sustained few-RPS exhaustion (Context 3). Head-only budgets stay high (match free-plan ceilings after probe).

**When the budget is spent:** eRPC returns `ErrUpstreamRateLimitRuleExceeded` (HTTP 429). The writer’s existing retry then exit-75 behaviour applies; the public API stays down until the budget window recovers or an operator acts. The Docker harness shows an exhausted history budget refuses rather than forwarding.

### e. Cache

- **Store:** in-process `memory` connector only (`common/defaults.go` L1225–1233). Bounded by `maxItems` and `maxTotalSize`. **No Postgres (or any) cache credential** — #140 requires that eRPC adds no secret. Postgres is not used by eRPC.
- **Policies (transport-needed only):**
  - finalized `eth_getBlockByNumber|eth_getBlockByHash`, `ttl: 24h` — covers the start-block read across **writer** restart loops while the eRPC process stays up (Context 2 / 16 Dec loop). Not `method: "*"` and not permanent unbounded growth beside `ponder_rpc_cache_1`.
- **What survives:**
  - Writer restart while eRPC keeps running: **yes** (memory cache still holds the start block).
  - eRPC process restart (deploy or host reboot): **costs one history read per chain** to re-warm.
- **Residual:** an eRPC restart while the history provider refuses → start/preflight fail until history recovers.
- **Ponder** keeps `ponder_rpc_cache_1` ([ADR 0011](./0011-ponder-0-18-upgrade.md)) as the indexer's pipeline cache — sole owner of that fact. eRPC memory cache is a short-lived transport edge; never a second permanent history copy.
- **One owner per fact:** eRPC memory owns transport-edge answers for the process lifetime; Ponder owns indexer-pipeline caching. Neither replaces the other; never drop `ponder_rpc_cache_1`.

The Docker harness warms the start block, stops the history upstream, and shows the start read still served from cache. Planted defect: cache disabled → the same sequence is red.

### f. `eth_getLogs` windows

eRPC does **not** split a cross-floor range at the floor. The range check requires the upstream to hold both ends (`architecture/evm/block_range.go` L50–110). A failed attempt gives the **whole** range to the next upstream (`architecture/evm/eth_getLogs.go` L470–474). A range that crosses a head-only floor therefore goes entirely to an upstream that covers both ends (history), not piece-wise to head-only.

What eRPC *does* split is a range larger than an upstream's `getLogsAutoSplittingRangeThreshold` into pieces **pinned to that same upstream** (same L470–474). Network `getLogsMaxAllowedRange` defaults to 30 000 (`common/defaults.go` L2767–2769) and hard-refuses larger requests before splitting.

**Writer-facing range** (sole owner [`lib/architecture/erpc-writer-transport.ts`](../../lib/architecture/erpc-writer-transport.ts)):

- Delete `PONDER_GETLOGS_BLOCK_RANGE_*` from `.env` at cutover.
- `commercialErpcGetLogsMaxAllowedRange(chainId)` is both Ponder’s `ethGetLogsBlockRange` and eRPC’s network `getLogsMaxAllowedRange` — one value, two importers (writer + eRPC TypeScript config). No second copy.
- Per-upstream `getLogsAutoSplittingRangeThreshold` stays in eRPC-only config (probe windows: Context 4), **outside** the writer import closure.

### g. Ownership

- **Writer-facing facts (in the indexing identity once wired):** [`lib/architecture/erpc-writer-transport.ts`](../../lib/architecture/erpc-writer-transport.ts) — Compose service, port, project id, `commercialErpcRpcUrl(chainId)`, `commercialErpcGetLogsMaxAllowedRange(chainId)`. Imported by the writer (`ponder-env` at #145) and by the eRPC TypeScript config (`cmd/erpc/main.go` accepts TypeScript — L78, L282–283). **No generated file.**
- **eRPC-only (never imported by the writer):** upstream HTTPS endpoints, `blockAvailability` floors, rate budgets, score multipliers, cache connector, split thresholds. A **provider change never changes the indexing identity** ([ADR 0016](./0016-one-writer-schema-per-indexing-identity.md) §b; [`scripts/lib/ponder-executable-fingerprint.ts`](../../scripts/lib/ponder-executable-fingerprint.ts)).
- **Commercial URL:** derived as `http://erpc:<port>/main/evm/<chainId>` — **no `PONDER_RPC_URLS_*` in the server `.env`.** Local Hardhat stays local-only.
- **Probe:** admits *upstreams* (floors, refusal shape, chain id). Deploy preflight checks eRPC end-to-end under [ADR 0013](./0013-preflight-rate-limited.md).
- **Chain-id refusal:** eRPC refuses a configured `evm.chainId` mismatch at bootstrap (`upstream/upstream.go` L1528–1537, `ErrUpstreamChainIdMismatch`, `NewTaskFatal`).
- **Reindex at cutover:** switching onto `erpc-writer-transport` (replacing env URL/range resolution in `ponder-env.ts`) is a new indexing identity — one automatic schema switch / backfill at implementation deploy.
- **#138 scope left:** cache repair for the already-corrupted wrong-network cache from the 15 Dec incident; docs cleanup of dead provider examples; any Ponder-side guard still useful as defense-in-depth. Hand-pointing Ponder at a raw public URL is removed by this owner, not left as an operational path.

### h. Deploy and failure

- Compose service on the internal `kargain` network only; no host publish of eRPC. Healthcheck + `depends_on` so Ponder starts after eRPC is serving. eRPC does **not** depend on Postgres.
- When every upstream of a chain refuses (or the history budget is spent), eRPC fails the request; Ponder's existing retry/exit-75 behaviour remains. Preflight must refuse a deploy whose admitted upstream set cannot serve the registry start block through eRPC.
- Evidence harness project: `kargain-erpc-adr` ([`scripts/erpc-adr-evidence.sh`](../../scripts/erpc-adr-evidence.sh)).

### i. Scope

- Same design on mainnet and a third EVM network: add upstreams + floors in eRPC-only config; add the chain’s writer range on `erpc-writer-transport`; derivation picks up the new chain id. At 10× traffic, raise head peer count and head budgets; history stays low-score under its hour budget.
- Residual: below block 59 000 000 on Base Sepolia, public keyless history has one source — planned backfills below that floor stay bound to it under the history budget. Recovering history without RPC remains **#115**.

### j. Rollout

1. **Harness** — [#144](https://github.com/kargain-com/kargain/issues/144): port planted cases onto the real admission/probe owners.
2. **Implementation** — [#145](https://github.com/kargain-com/kargain/issues/145): production Compose eRPC with in-process memory cache, eRPC TypeScript config importing `erpc-writer-transport`, wire `ponder-env`, amend `ponder-rpc-capability`, delete `PONDER_RPC_URLS_*` and `PONDER_GETLOGS_BLOCK_RANGE_*`, probe/preflight/docs, reindex at cutover.

## One rejected alternative and why

**A self-hosted Base Sepolia node.** Rejected: terabytes of disk and a long sync, depends on L1 Sepolia RPC itself, and adds a node to operate on the host.

## Consequences

- Head-only public providers can join above their measured floor; tip traffic prefers them via score multipliers while history stays in the set for below-floor and failover; hash requests that fail-open still fail closed on admitted refusal shapes.
- Cross-floor `eth_getLogs` is served whole by a covering upstream; per-upstream splitting only addresses provider window limits.
- In-process cache covers writer restarts; eRPC restart re-warms from history once per chain; no eRPC secret; no second permanent history store.
- History budget (240/h) keeps Dec 16–class exhaustion from becoming the default path; spent budget → refuse → writer exit-75.
- Commercial RPC URLs and writer ranges leave `.env` via one git owner; provider churn stays outside the indexing identity; cutover is one reindex.
- **This ADR PR** ships the decision, the pin owner, the writer-transport owner, and the Docker harness (sole executable model). It does not cut over production Compose — that is #145.
- Follow-up work in Decision §j is out of scope for this ADR PR.

## Status

Proposed. The maintainer's merge of this ADR PR is the acceptance.
