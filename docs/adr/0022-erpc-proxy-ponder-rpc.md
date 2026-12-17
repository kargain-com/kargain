# 0022 — eRPC proxy for Ponder commercial RPC

## Context

Measured on `f1cc0bc` (incident of 16 Dec 2026) and re-measured on this ADR PR head (`140-erpc-ponder-rpc`, 2026-12-17).

1. **A single-provider list takes the whole indexer down.** Ponder `0.18.2` retries a request up to 10 times (~64 s), re-picks the same provider list each attempt, deactivates on 429/timeout, then exits 75; Compose restarts; every start checks `eth_chainId` before the HTTP server exists, so a refusing provider keeps the public API down. By the evening of 16 Dec 2026 the writer had restarted 324 times since its recreate on 15 Dec.
2. **Every start reads the chain's start block from RPC**, not from Ponder's RPC cache (`ponder/dist/esm/runtime/index.js:39–56`). A provider without the start block cannot serve any start.
3. **The quota is per client address.** The only Base Sepolia history-serving public gateway answered `rate limit exceeded` from the server for hours while answering the same request from another network.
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
7. **Executable routing model** (`test/helpers/erpc-routing-model.mjs`): 5 scenarios, 12 design invariants, 0 failing on the design path; 6/6 planted defects red (D1 route below floor, D2 admit null provider, D3 no split across floor, D4 head on history budget, D5 silent skip, D6 start bypasses cache). Numbers: `{"scenarios":5,"properties":12,"design_failing":0,"mutants":6,"mutants_killed":6,"start_block":46119704,"head_floor":59000000}`.

Today commercial transport is owned by `PONDER_RPC_URLS_<chainId>` (https list) plus `PONDER_GETLOGS_BLOCK_RANGE_<chainId>` ([ADR 0011](./0011-ponder-0-18-upgrade.md), [0012](./0012-deploy-preflight.md), [0013](./0013-preflight-rate-limited.md), choke-point `ponder-rpc-capability`). That model cannot admit head-only providers without risking Context 6.

## Decision

The Ponder writer reaches public keyless RPC providers through a self-hosted [eRPC](https://github.com/erpc/erpc) proxy on the Compose internal network. Provider lists and floors move into reviewed configuration in git; the probe admits upstreams; Ponder sees one internal URL per commercial chain.

### a. Pin and supply chain

- **Version:** eRPC `0.6.0` (tag commit `042cd665`, 2026-12-14).
- **Image:** `ghcr.io/erpc/erpc@sha256:06dfeda4e244bc20e2d194ee86fd72ee5cef64136a1a37872e6cf549a96a277d`.
- **License:** Apache-2.0.
- **Owner:** [`lib/architecture/erpc-pin.ts`](../../lib/architecture/erpc-pin.ts) — sole source of version, digest, repository, and `erpcImageRef()`. Compose and the evidence harness read the pin; a floating tag without digest is policy-red (`test/erpc-pin-policy.test.ts`).

### b. Upstreams per chain

- Public keyless providers only. No paid or keyed endpoints. No secrets.
- Each upstream declares `evm.blockAvailability` floors from probe measurements (Context 4).
- A provider that answers `null` or empty for a range it does not hold is **never admitted** (Context 5). The probe verdict `history_pruned` with `returned null` (or empty-for-missing) refuses admission; only explicit refusal-with-error head-only providers may join above their measured floor.

### c. Routing proof

eRPC skips an upstream whose configured `blockAvailability` does not cover the request (`erpc/networks.go` `checkEvmUpstreamBlockAvailability`, eRPC `0.6.0` ≈ L4839–4904; `ErrUpstreamBlockUnavailable`). That covers:

- the start-block read at every start (Context 2);
- `eth_getLogs` ranges that cross a floor (split — §f);
- realtime polling;
- catch-up of the gap after downtime.

No request below an upstream's floor reaches that upstream. The executable model encodes the same rule; planted D1 is red. Local Docker evidence (`pnpm erpc:adr-evidence`) runs the writer request patterns through the pinned image against recorded mocks and asserts head-only upstreams see no below-floor hits.

### d. Budgets

Per-upstream `rateLimitBudget` rules (`upstream/upstream.go` rate-limit acquire, eRPC `0.6.0`) keep head traffic off the only history-serving provider (Context 3). Head-capable upstreams take realtime; the history budget is reserved for below-floor work. Model invariant `history_budget_free_of_head`; planted D4 is red.

### e. Cache

- **eRPC** caches finalized JSON-RPC responses permanently (`database.evmJsonRpcCache`, `finality: finalized`, `ttl: 0`) and short-lived unfinalized tips. The start block, once finalized and cached, satisfies subsequent starts without hitting the history provider (Context 2). Reorgs: unfinalized TTLs expire; finalized entries are immutable under eRPC's finality buckets.
- **Ponder** keeps `ponder_rpc_cache_1` ([ADR 0011](./0011-ponder-0-18-upgrade.md)) as the indexer's own RPC response cache for its sync pipeline.
- **One owner per fact:** eRPC owns *transport-edge* caching of public upstream answers (including the start-block read before Ponder's sync cache is warm). Ponder owns *indexer-pipeline* caching keyed by its sync protocol. Neither replaces the other; the implementation must not treat eRPC cache as a substitute for never dropping `ponder_rpc_cache_1`.

### f. `eth_getLogs` windows

Per-upstream `getLogsAutoSplittingRangeThreshold` plus network `getLogsSplitOnError` (`architecture/evm/eth_getLogs.go`, eRPC `0.6.0`) replace the single lowest-common `PONDER_GETLOGS_BLOCK_RANGE_<chainId>` window. Cross-floor ranges are split so each piece goes only to covering upstreams (model D3). After implementation, the commercial getLogs env keys are removed or reduced to a documentation note that splitting is owned by eRPC config in git.

### g. Ownership

- **In git (reviewed):** eRPC Compose service, `erpc.yaml` (or equivalent) with upstream endpoints, `blockAvailability`, budgets, split thresholds; pin module.
- **In server `.env`:** the single internal URL Ponder uses per chain (e.g. `http://erpc:4000/main/evm/84532`), once the https-only gate in [`scripts/lib/ponder-env.ts`](../../scripts/lib/ponder-env.ts) is amended to allow the internal eRPC hop. No provider API keys. No eRPC exposure outside the host.
- **Probe:** remains the admission tool for *upstreams* (floors, refusal shape, chain id). Deploy preflight probes the eRPC URL's end-to-end capability and refuses on evidence verdicts under [ADR 0013](./0013-preflight-rate-limited.md) (rate_limited still does not refuse deploy).
- **Chain-id refusal:** eRPC refuses a configured `evm.chainId` that does not match the upstream at bootstrap (`upstream/upstream.go` `ErrUpstreamChainIdMismatch`, eRPC `0.6.0` ≈ L1528–1537, `NewTaskFatal`). That closes the silent wrong-network path for traffic through eRPC. **#138 Task 1** still owns any residual Ponder-side refusal and cache repair for hand-recreate bypasses that point Ponder at a raw public URL; after this ADR's implementation, commercial Ponder must not list raw public URLs.

### h. Deploy and failure

- Compose service on the internal `kargain` network only; no host publish of eRPC. Healthcheck + `depends_on` so Ponder starts after eRPC is serving.
- When every upstream of a chain refuses, eRPC fails the request; Ponder's existing retry/exit-75 behaviour remains — the public API still goes down, but the blast radius is "all upstreams exhausted", not "the one history gateway 429'd while head-only peers sat unused". Preflight must refuse a deploy whose admitted upstream set cannot serve the registry start block through eRPC.
- Evidence harness project: `kargain-erpc-adr` ([`scripts/erpc-adr-evidence.sh`](../../scripts/erpc-adr-evidence.sh)).

### i. Scope

- Same design on mainnet and a third EVM network: add upstreams + floors in git; one more eRPC network id; Ponder gains one internal URL. At 10× traffic, raise per-upstream budgets and head peer count; history budget stays isolated.
- Residual: below block 59 000 000 on Base Sepolia, public keyless history has one source — planned backfills below that floor stay bound to it under a rate budget. Recovering history without RPC remains **#115**.

### j. Rollout

1. **Harness** — [#144](https://github.com/kargain-com/kargain/issues/144): port `erpc-routing-model.mjs` onto the real admission/probe owners; planted defects stay red.
2. **Implementation** — [#145](https://github.com/kargain-com/kargain/issues/145): production Compose eRPC service, git-owned upstream config, amend `ponder-rpc-capability` / `ponder-env` for the internal URL, probe/preflight/docs, delete obsolete multi-URL-only assumptions this ADR retires.

## One rejected alternative and why

**A self-hosted Base Sepolia node.** Rejected: terabytes of disk and a long sync, depends on L1 Sepolia RPC itself, and adds a node to operate on the host.

## Consequences

- Head-only public providers can join above their measured floor without receiving below-floor traffic.
- Provider lists become reviewed configuration; the probe admits upstreams by floor and refusal shape.
- `#138` and `#141` remain blocked on this ADR's acceptance and the implementation that follows; chain-id bootstrap refusal through eRPC addresses the transport half of #138 Task 1.
- **This ADR PR** ships the decision, the pin owner, the executable model, fixtures, and local Docker evidence (`pnpm erpc:adr-evidence`). It does **not** cut over production Compose or amend the commercial https-only gate — that is #145. The evidence writer is the Ponder request-pattern client through eRPC; the product HTTPS owner in `ponder-env` still refuses an internal `http://erpc:…` URL until #145.
- Follow-up work in Decision §j is out of scope for this ADR PR.

## Status

Proposed. The maintainer's merge of this ADR PR is the acceptance.
