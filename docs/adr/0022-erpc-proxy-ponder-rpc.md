# 0022 — eRPC proxy for Ponder commercial RPC

## Context

Measured on `f1cc0bc` (incident of 16 Dec 2026) and re-measured on this ADR PR head (`140-erpc-ponder-rpc`, 2026-12-17).

1. **A single-provider list takes the whole indexer down.** Ponder `0.18.2` retries a request up to 10 times (~64 s), re-picks the same provider list each attempt, deactivates on 429/timeout, then exits 75; Compose restarts; every start checks `eth_chainId` before the HTTP server exists, so a refusing provider keeps the public API down. By the evening of 16 Dec 2026 the writer had restarted 324 times since its recreate on 15 Dec.
2. **Every start reads the chain's start block from RPC**, not from Ponder's RPC cache (`ponder/dist/esm/runtime/index.js:39–56`). A provider without the start block cannot serve any start.
3. **The quota is per client address, and the binding limit is bytes.** On 16–17 Dec the Base Sepolia gateway (`base-sepolia.gateway.tenderly.co`) answered `rate limit exceeded` from the server for hours while answering the same request from another network. Corrected on 17 Dec (#140 Context 3): response headers show `x-tdly-limit: 20` per second and `x-tdly-egress-limit: 1000000000` (1 GB of response bytes per client address per day). The 429s match an exhausted **egress** budget, not a request-rate ceiling. A tip measurement with the writer at the tip (#140, 17 Dec) saw `x-tdly-egress-remaining` fall ~8.0 MB in 10 min (~48 MB/h ≈ 1.15 GB/day) when the gateway shared Base Sepolia traffic — above the daily budget if unchecked. Writer tip polls use `eth_getBlockByNumber(["latest"], true)` (full transactions).
4. **Probe of public keyless candidates** (`scripts/lib/ponder-rpc-probe.ts`, windows 100 / 1000 / 10000; verdicts identical across windows unless stated). Re-measured 2026-12-17 on this PR (includes both Base Sepolia history sources):

   | Chain (start block) | Provider | Verdict (2026-12-17) |
   |---|---|---|
   | Base Sepolia (46 119 704) | `base-sepolia.gateway.tenderly.co` | `ok` at window 1000 (was `rate_limited` from the server on 16 Dec; answers again after daily egress reset) |
   | | `base-sepolia.drpc.org` | `history_pruned`: `eth_getBlockByNumber(46119704)` returned `null` |
   | | `base-sepolia-rpc.publicnode.com` | `history_pruned`: earliest available 59 500 000 |
   | | `sepolia.base.org` | `history_pruned`: earliest available 59 500 000 |
   | Ethereum Sepolia (11 591 966) | `sepolia.gateway.tenderly.co` | `ok` at window 100 |
   | | `sepolia.drpc.org` | `ok` at window 100 |
   | | `ethereum-sepolia-rpc.publicnode.com` | `history_pruned` |

   **Correction (2026-12-18, #145 / PR #152):** Context 4 previously listed `84532.rpc.thirdweb.com` as a second Base history source. thirdweb is removed from the production eRPC table (no User-Agent override, no provider keys). The production table’s **one** public keyless history source below a head floor is the Tenderly gateway (protected budget).

5. **Two refusal shapes.** Some providers refuse a range they do not hold with an explicit error; one answers `null` instead. Ponder retries non-protocol errors and retries a `null` block (`retryNullBlockRequest`).
6. **Mixing is not safe as is.** If k of n providers lack a range, a request for it fails all 10 attempts with probability (k/n)^10. The admission rule requires every provider to serve the start block. Head-only peers pruned at 59 000 000 cannot join a raw Ponder list; with eRPC they can sit above that floor.

   **Correction (2026-12-18, #145 / PR #152):** Base Sepolia history below the head-only floor has **one** public keyless source (Tenderly gateway, protected), not two.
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
- A provider that answers `null` or empty for a range it does not hold is **never admitted** (Context 5). The probe verdict `history_pruned` with `returned null` (or empty-for-missing) refuses admission; only explicit refusal-with-error providers may join above a measured floor greater than 0.

**Correction (2026-12-17):** Roles are about **quota**, not history depth. A full-history provider with a usable tip quota is a *primary*, not a protected history peer.

- **Primary** — carries tip traffic and failover. Floor is 0 when the provider holds full history, otherwise the measured head floor (explicit refuse below it). Score `overall: 2`.
- **Protected** — tight quota: low score (`overall: 0.2`), start-block / below-floor history and planned backfill only. Never sized for steady tip.
- **Each chain has at least two primaries from different vendors** when a second keyless primary exists. Where that is not available, this ADR states so for that chain and the consequence (tip falls onto the protected budget when the sole primary fails → writer exit-75 until recovery).

  **Correction (2026-12-18, #145 / PR #152):** Production today has **one primary per commercial chain** — Base Sepolia: `base-sepolia-rpc.publicnode.com`; Ethereum Sepolia: `sepolia.drpc.org`. Sole-primary failure → tip hits the protected Tenderly budget → writer exit-75 until the primary recovers (#142 names it). A second primary joins only via `pnpm erpc:upstream-probe` on a documented keyless path (no secrets, no User-Agent override).

### c. Routing proof

For requests whose block number eRPC can resolve, an upstream whose configured `blockAvailability` does not cover that number is skipped (`erpc/networks.go` `checkEvmUpstreamBlockAvailability`, eRPC `0.6.0` L4839–4904; below-bound refuse at L4897–4904). That covers numeric start-block reads, numeric tip reads, and `eth_getLogs` ranges (range gate requires both `fromBlock` and `toBlock` available — `architecture/evm/block_range.go` L50–110).

**Exception:** when the request does not yield a positive block number (for example `eth_getBlockByHash` for a hash eRPC has not mapped), the gate fail-opens and the upstream is tried (`erpc/networks.go` L4879–4895, fail-open return at L4893–4894). Safety for those requests is not the availability gate. It is:

1. **Admission:** only explicit refusal-with-error providers may sit above a floor >0 — never `null` or empty-for-missing (Decision §b).
2. **Classification:** eRPC treats numeric-block `null` as missing data (`architecture/evm/eth_getBlockByNumber.go` L263–275) and matches pruned-history error text (`architecture/evm/util.go` `IsMissingDataError`, L52–54), so the attempt fails closed on that upstream and the network retries another.

The Docker harness sends a below-floor request by hash through eRPC: a primary with a head floor refuses; a covering primary or protected upstream answers.

### d. Budgets and primary preference

A rate budget alone does not keep tip traffic off a full-history peer: that peer has no upper `blockAvailability` bound, so it remains a candidate for every head request unless score + role separate tip from protected quota. eRPC rate-limit rules count **requests** (`maxCount` + `period`, `common/config.go` L2813–2822); there is **no byte-budget primitive**. Rules can only be scoped per IP, per user or per network (`common/config.go` L2715–2717 at `0.6.0`) — **not per upstream**. One budget id is therefore one counter for every upstream that references it. The gateway’s binding limit is bytes (Context 3). Protection is traffic shape + request budgets sized from the writer’s real rate and each provider’s quota scope.

**Correction (2026-12-17) — budgets match the provider’s quota scope.** Upstreams that draw on one vendor quota share one budget id. The Tenderly gateway’s per-address egress covers both commercial chains, so its two upstreams share one protected budget. Every other provider has its own budget. A budget that tip traffic can reach must carry tip.

**Correction (2026-12-17) — roles drive score, not “history vs head-only”.** Primaries carry `routing.scoreMultipliers.overall: 2`; protected carry `overall: 0.2`. eRPC exposes those weights as `u.scoreMultipliers`; `sortByScore` merges them over the base weights (`common/config.go` L1053–1115: `overall` >1 prefers, <1 avoids). The default policy ranks by score (`internal/policy/default_policy.js` L54: `.sortByScore(PREFER_FASTEST)` after health excludes). Tip prefers primaries while any are healthy. Failover tip is **primary → primary**. Protected is not tip failover. `tier:fallback` is **not** used for protected, because `preferTag('!tier:fallback', …)` (`internal/policy/default_policy.js` L52) would drop it from the candidate set whenever any primary is healthy, and below-floor numeric requests would then exhaust with no protected attempt.

**Which requests may reach a protected upstream**

| May | Must not (while any primary is healthy) |
|---|---|
| Start-block / below-floor reads (when no primary covers the block) | Writer tip polls `eth_getBlockByNumber(..., true)` (full transactions) — Context 3’s egress driver |
| Planned backfill under the hour budget | Failover tip while a primary is healthy (second primary only after probe; today sole-primary failure → protected → exit-75) |

eRPC’s own state poller uses `eth_getBlockByNumber` with `params:["…", false]` (header only — `architecture/evm/evm_state_poller.go` L2817), not full transactions.

**State poller tax (from source):** each poll tick asks for **latest and finalized concurrently**, and checks `eth_syncing` until `FullySyncedThreshold` (4) consecutive synced answers (`architecture/evm/evm_state_poller.go` L502–~600; threshold at L29). After sync, steady tax is **2 requests per tick**. Default interval is 30 s (`common/defaults.go` L2175–2179) → **240 req/h per upstream with the default interval**.

**Correction (2026-12-17) — tip path sized.** Writer tip ≈ **3600 req/h per chain** (1 s poll, #140 / #141). Each **primary** budget must carry tip + that upstream’s poller tax: `3600 + 240 + margin` → **`maxCount: 10000`, `period: 1h`**. Primaries keep the default state-poller interval (tip vote must be fresh).

**Correction (2026-12-17, #145 cutover evidence) — measured Base tip-on-primary.** A 600 s tip-poll sample through production eRPC (`eth_getBlockByNumber(["latest"], true)` at 1 Hz, concurrent with a fresh-DB backfill) measured Base Sepolia tip on `84532-publicnode` at **596 / 600 s ≈ 3576/h**, with protected tip delta **0** on Base. **Primary `10000/h` still covers tip + poller + margin when the primary is healthy.**

**Correction (2026-12-18, #145 / PR #152):** Tip-sample rows that assumed two Eth primaries (including thirdweb) are withdrawn. Eth tip → protected under sole-primary pressure remains the named sole-primary failure mode (tip hits protected budget → exit-75). No budget constant change.

**Decision — protected `statePollerInterval: 5m`** (`common/config.go` L1496). Steady poller tax: `2 × 12 ticks/h = 24/h`. **Cost:** protected’s observed tip/finalized can lag up to ~5 m. Acceptable: tip preference is score-based on primaries; protected `blockAvailability.lower` is a static floor; protected is not the tip vote. **`skipStatePoller` is not used** on protected — that would drop known-block state entirely (`common/config.go` L1528–1535).

**Protected request budget** (no tip room — correction 2026-12-17; the former “failover tip room 60/h” cannot carry tip at 3600/h and is removed):

| Component | Count |
|---|---|
| State poller tax at 5 m (2 req/tick) | **24 / h** |
| Planned backfill room | **60 / h** |
| **Budget** | **`maxCount: 84`, `period: 1h`** |

This protects the Tenderly gateway’s daily **byte** budget (Context 3): tip full-tx stays on primaries; poller headers are small; there is no tip allocation on the protected counter. Using Context 3’s tip measurement (~8 MB / 10 min ≈ 1.15 GB/day if tip egress hits one address unchecked), keeping full-tx tip off the gateway is what keeps that source under 1 GB/day.

**When a primary budget is spent or the sole primary of a chain refuses:** tip may reach protected and spend its tight budget quickly → eRPC returns `ErrUpstreamRateLimitRuleExceeded` (HTTP 429) → writer exit-75.

**Correction (2026-12-18, #145 / PR #152):** Production has one primary per commercial chain, so tip failover is **not** primary→primary today. When the sole primary is healthy, tip stays on it (Docker harness: tip on primary only; protected budget sees no tip reads). When the sole primary fails, tip hits protected — the named exit-75 failure mode until recovery. A second primary (and primary→primary failover) returns only after `pnpm erpc:upstream-probe` admits another keyless peer.

### e. Cache

- **Store:** in-process `memory` connector only (`common/defaults.go` L1225–1233). Bounded by `maxItems: 10000` and `maxTotalSize: "64MB"`. **No Postgres (or any) cache credential** — #140 requires that eRPC adds no secret. Postgres is not used by eRPC.
- **Policies (transport-needed only):**
  - finalized `eth_getBlockByNumber|eth_getBlockByHash`, **`ttl: 0`** (no expiry). Finalized blocks are immutable; a TTL would make “writer restart: yes” time-bounded. Growth is bounded only by `maxItems` / `maxTotalSize`.
- **What survives:**
  - Writer restart while eRPC keeps running: **yes**, for as long as the entry is not size-evicted.
  - Size eviction of the start block: **costs one history re-read** for that block.
  - eRPC process restart (deploy or host reboot): **costs one history read per chain** to re-warm.
- **Residual:** an eRPC restart while the history provider refuses → start/preflight fail until history recovers.
- **Ponder** keeps `ponder_rpc_cache_1` ([ADR 0011](./0011-ponder-0-18-upgrade.md)) as the indexer's pipeline cache — sole owner of that fact. eRPC memory cache is a transport edge for the process lifetime; never a second permanent history store on disk.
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

- **Writer-facing facts (in the indexing identity once wired at #145):** [`lib/architecture/erpc-writer-transport.ts`](../../lib/architecture/erpc-writer-transport.ts) — Compose service, port, project id, per-chain range map, `commercialErpcRpcUrl(chainId)`, `commercialErpcGetLogsMaxAllowedRange(chainId)`. **Data only — no imports**, so eRPC’s esbuild (`common/compiler.go` L10–40) loads a single file and never pulls the network registry. Imported by the writer (`ponder-env` at #145) and by the eRPC TypeScript config (`cmd/erpc/main.go` L78, L282–283). **No generated file.** Agreement between this owner’s chain set and `commercialEip155Ids()` is a **policy test**, not a runtime import; the writer validates chain ids against the registry on its own side.
- **eRPC-only (never imported by the writer):** upstream HTTPS endpoints, `blockAvailability` floors, rate budgets, score multipliers, cache connector, split thresholds, `statePollerInterval`. A **provider change never changes the indexing identity** ([ADR 0016](./0016-one-writer-schema-per-indexing-identity.md) §b; [`scripts/lib/ponder-executable-fingerprint.ts`](../../scripts/lib/ponder-executable-fingerprint.ts)). This ADR does **not** edit [`lib/web3/commercial-active.ts`](../../lib/web3/commercial-active.ts) (pause-class registry; in the writer’s indexing identity today).
- **Commercial URL:** derived as `http://erpc:<port>/main/evm/<chainId>` — **no `PONDER_RPC_URLS_*` in the server `.env`.** Local Hardhat stays local-only.
- **Probe:** admits *upstreams* (floors, refusal shape, chain id). Deploy preflight checks eRPC end-to-end under [ADR 0013](./0013-preflight-rate-limited.md).
- **Chain-id refusal:** eRPC refuses a configured `evm.chainId` mismatch at bootstrap (`upstream/upstream.go` L1528–1537, `ErrUpstreamChainIdMismatch`, `NewTaskFatal`).
- **Reindex at cutover:** switching onto `erpc-writer-transport` (replacing env URL/range resolution in `ponder-env.ts`) is a new indexing identity — one automatic schema switch / backfill at implementation deploy.
- **Correction (2026-12-18, #138):** cache repair for the 15 Dec wrong-network cache is **dropped** — that ingress path is unreachable after cutover (git-owned transport + bootstrap chain-id refusal). Hand-pointing Ponder at a raw public URL is removed by this owner, not left as an operational path.

### h. Deploy and failure

- Compose service on the internal `kargain` network only; no host publish of eRPC. eRPC does **not** depend on Postgres. The pinned image is distroless, so Compose uses `depends_on: service_started` for `ponder` → `erpc` (no in-container HTTP healthcheck).
- **Correction (2026-12-18, #138):** the **deploy** owns eRPC reconcile, recreate-by-identity, and health — not Compose alone and not a manual `up erpc`. One configuration identity ([`lib/architecture/erpc-config-identity.ts`](../../lib/architecture/erpc-config-identity.ts)) digests the image pin plus the production mount file bytes from [`ERPC_PRODUCTION_CONFIG_MOUNT_PATHS`](../../lib/architecture/erpc-config-mounts.ts) (no second path list). On every `operation=deploy` **and** `operation=rollback` run (including writer `unchanged`): observe **running** state; when the identity differs from `.ponder-deploy/erpc-identity`, `compose up -d --no-build --force-recreate erpc` (Compose does not see mount file contents); when it matches, `compose up -d --no-build erpc` so Compose applies service-definition drift and restarts a stopped container. Then wait until every commercial network answers `GET /main/evm/<chainId>/healthcheck` with HTTP 200. Evidence: `deploy_evidence erpc=<digest> action=<started|recreated|unchanged>`. Rollback needs the same ensure because the previous writer still talks to Compose `erpc` on the checkout’s mounts.
- When every upstream of a chain refuses (or the history budget is spent), eRPC fails the request; Ponder's existing retry/exit-75 behaviour remains. Preflight must refuse a deploy whose admitted upstream set cannot serve the registry start block through eRPC.
- **Correction (2026-12-18, #138):** end-to-end preflight classifies eRPC JSON-RPC **causes** from the `ErrUpstreamsExhausted` node wherever it sits under `error.data` (including under `ErrFailsafeRetryExceeded` after network retries; requires `server.includeErrorDetails: true` in the config builder). Rules: (1) `budget_exhausted` when **any** asked upstream’s cause is a budget / capacity rule (including the 18 Dec shape: spent protected budget **plus** a primary below its floor); (2) `history_pruned` only when **every** asked upstream answered missing data or below its floor — bare `ErrUpstreamRequestSkipped` alone is not missing history; (3) otherwise `unreachable` when any asked upstream failed on transport / timeout / server error (do not name that `history_pruned`). Distinct from ADR 0013 `rate_limited` (tip contention without budget causes; does not refuse).
- **eRPC TypeScript config mounts (read-only, file-by-file):** sole owner [`lib/architecture/erpc-config-mounts.ts`](../../lib/architecture/erpc-config-mounts.ts) lists every path the eRPC container may bind. That list is exactly the static-import closure of the evidence configs under `scripts/erpc-adr-evidence/config/` plus the data-only writer-transport module — never the repository root (which holds `.env` and keypairs). Policy proves the Compose `erpc` service mounts that set and only that set. Production at #145 mounts the same shape (config entry + writer-transport). **No YAML generation** — the pinned image loads `.ts` directly (`--config /work/scripts/erpc-adr-evidence/config/<profile>.ts`).
- Evidence harness project: `kargain-erpc-adr` ([`scripts/erpc-adr-evidence.sh`](../../scripts/erpc-adr-evidence.sh)).

### i. Scope

- Same design on mainnet and a third EVM network: add upstreams + floors in eRPC-only config; add the chain’s writer range on `erpc-writer-transport`; derivation picks up the new chain id. At 10× traffic, raise head peer count and head budgets; history stays low-score under its hour budget and traffic-shape rules.
- **Correction (2026-12-18, #145 / PR #152):** Below block 59 000 000 on Base Sepolia, public keyless history has **one** source (Context 4 corrected: Tenderly gateway, protected). Planned backfills below the head-only floor stay bound to that source under the protected budget and byte-egress rules in §d. Choosing a replacement source is out of scope for this ADR. Recovering history without RPC remains **#115**.

### j. Rollout

1. **Harness** — [#144](https://github.com/kargain-com/kargain/issues/144): port planted cases onto the real admission/probe owners.
2. **Implementation** — [#145](https://github.com/kargain-com/kargain/issues/145): production Compose eRPC with in-process memory cache, eRPC TypeScript config importing `erpc-writer-transport`, wire `ponder-env`, amend `ponder-rpc-capability`, delete `PONDER_RPC_URLS_*` and `PONDER_GETLOGS_BLOCK_RANGE_*`, probe/preflight/docs, reindex at cutover.

## One rejected alternative and why

**A self-hosted Base Sepolia node.** Rejected: terabytes of disk and a long sync, depends on L1 Sepolia RPC itself, and adds a node to operate on the host.

## Consequences

- Primaries (full-history or head-floor) carry tip under budgets sized for 3600/h + poller; protected peers stay low-score under an 84/h budget with no tip room; hash requests that fail-open still fail closed on admitted refusal shapes.
- Cross-floor `eth_getLogs` is served whole by a covering upstream; per-upstream splitting only addresses provider window limits.
- In-process cache (`ttl: 0`, size-bounded) covers writer restarts for the process lifetime; eRPC restart re-warms from a covering upstream once per chain; no eRPC secret; no second permanent history store.
- Protected `statePollerInterval: 5m` and budget (84/h) leave room after poller tax without tip; score routing keeps full-tx tip on primaries while any are healthy so gateway byte egress stays under Context 3’s daily budget; spent request budget → refuse → writer exit-75.
- Commercial RPC URLs and writer ranges leave `.env` via one git owner; provider churn stays outside the indexing identity; cutover is one reindex.
- **This ADR PR** ships the decision, the pin owner, the writer-transport owner, and the Docker harness (sole executable model). It does not cut over production Compose — that is #145.
- Follow-up work in Decision §j is out of scope for this ADR PR.

## Status

Proposed. The maintainer's merge of this ADR PR is the acceptance.
