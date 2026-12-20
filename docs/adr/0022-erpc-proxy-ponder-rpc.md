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
  **Correction (2026-12-20):** head-floor admission measures the floor by bisection between the registry start block and the endpoint head. The block at that floor and the tip must be served. One block below the measured floor, `eth_getBlockByNumber` and `eth_getLogs` must each answer with an error. Any explicit error below the floor is a refusal, whatever its text. `null` or a log array below the floor is `silent_prune` and is never admitted. A configured floor below or above the measured floor does not refuse admission.

**Correction (2026-12-17):** Roles are about **quota**, not history depth. A full-history provider with a usable tip quota is a *primary*, not a protected history peer.

- **Primary** — carries tip traffic and failover. Floor is 0 when the provider holds full history, otherwise the measured head floor (explicit refuse below it). Score `overall: 2`.
  **Correction (2026-12-20):** a head-floor primary is admitted from the floor the probe measures, not from a parsed error phrase or the configured table value.
- **Protected** — tight quota: low score (`overall: 0.2`), start-block / below-floor history and planned backfill only. Never sized for steady tip.
  **Correction (2026-12-20):** a protected row serves the start window only. It carries `blockAvailability.upper.exactBlock` at the last block of that window. Tip never reaches a protected row while a primary is registered. On Base Sepolia the band between the start window and the primary floor is a named gap (#115).
- **Each chain has at least two primaries from different vendors** when a second keyless primary exists. Where that is not available, this ADR states so for that chain and the consequence (tip falls onto the protected budget when the sole primary fails → writer exit-75 until recovery).
  **Correction (2026-12-20):** while a primary is registered, tip never reaches a protected row. When every registered primary of a chain has no live head, the capped protected rows vote with their cap and `latest` resolves to that cap. Measured on the #164 head outage: each Tenderly row served 41 writer-shaped cap reads, then the shared budget refused (522 refusals). After a recreate, a numbered read above the cap answered `result: null`; Ponder retries that as a null block (`retryNullBlockRequest` in `ponder@0.18.2`). The writer then walks back past its unfinalized blocks and throws `Encountered unrecoverable ... reorg beyond finalized block` before any write (`ponder/dist/esm/sync-realtime/index.js:612–634`, `ponder@0.18.2`). During such an outage the shared budget can be spent, so a writer start with a cold eRPC cache (eRPC restarted) can be refused until the budget's hour rolls over.

  **Correction (2026-12-18, #145 / PR #152):** Production today has **one primary per commercial chain** — Base Sepolia: `base-sepolia-rpc.publicnode.com`; Ethereum Sepolia: `sepolia.drpc.org`. Sole-primary failure → tip hits the protected Tenderly budget → writer exit-75 until the primary recovers (#142 names it). A second primary joins only via `pnpm erpc:upstream-probe` on a documented keyless path (no secrets, no User-Agent override).

  **Correction (2026-12-20, #154):** Vendor rule: vendor identity is the registrable domain of the endpoint host (`erpcVendorFromEndpoint` in [`lib/architecture/erpc-upstream-config.ts`](../../lib/architecture/erpc-upstream-config.ts)). No free vendor is a primary on more than one chain. Two primaries on the same chain do not share a vendor. No primary shares a vendor with a protected row. Probe admission is unchanged. Existing production rows stay. A refused existing primary is recorded, not replaced. thirdweb stays excluded by the 18 Dec 2026 maintainer decision.

  Production table on this correction:
  - **Base Sepolia** keeps **one** primary: `https://base-sepolia-rpc.publicnode.com` (existing head-floor row). No remaining documented keyless Base candidate passed admission. thirdweb is excluded by the 18 Dec 2026 maintainer decision. Sole-primary failure remains: tip hits the protected Tenderly budget → writer exit-75 until the primary recovers.
    **Correction (2026-12-20):** while that primary is registered, tip never reaches the protected row. When the primary has no live head, the outage mode is the one defined in §b.
  - **Ethereum Sepolia** has **two** primaries from different vendors: `https://sepolia.drpc.org` and `https://sepolia.rpc.sentio.xyz` (both floor 0, split threshold 100). Failover tip is primary → primary while either is healthy.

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
| Planned backfill under the hour budget | Failover tip while a primary is healthy (Ethereum Sepolia: second primary; Base Sepolia: sole-primary failure → protected → exit-75) |

**Correction (2026-12-20):** a protected row serves the start window only. Below-floor history above that window and planned backfill through that band are withdrawn. Tip never reaches a protected row while a primary is registered.

eRPC’s own state poller uses `eth_getBlockByNumber` with `params:["…", false]` (header only — `architecture/evm/evm_state_poller.go` L2817), not full transactions.

**State poller tax (from source):** each poll tick asks for **latest and finalized concurrently**, and checks `eth_syncing` until `FullySyncedThreshold` (4) consecutive synced answers (`architecture/evm/evm_state_poller.go` L502–~600; threshold at L29). After sync, steady tax is **2 requests per tick**. Default interval is 30 s (`common/defaults.go` L2175–2179) → **240 req/h per upstream with the default interval**. *Superseded by the correction of 2026-12-19 (#157) at the end of §d: the poll is request-driven, once per block.*

**Correction (2026-12-17) — tip path sized.** Writer tip ≈ **3600 req/h per chain** (1 s poll, #140 / #141). Each **primary** budget must carry tip + that upstream’s poller tax: `3600 + 240 + margin` → **`maxCount: 10000`, `period: 1h`**. Primaries keep the default state-poller interval (tip vote must be fresh). *Superseded by the correction of 2026-12-19 (#157): keyless primaries carry no Kargain budget.*

**Correction (2026-12-17, #145 cutover evidence) — measured Base tip-on-primary.** A 600 s tip-poll sample through production eRPC (`eth_getBlockByNumber(["latest"], true)` at 1 Hz, concurrent with a fresh-DB backfill) measured Base Sepolia tip on `84532-publicnode` at **596 / 600 s ≈ 3576/h**, with protected tip delta **0** on Base. **Primary `10000/h` still covers tip + poller + margin when the primary is healthy.** *Superseded by the correction of 2026-12-19 (#157): the 1 Hz sample counted only `latest`; the writer also fetches every skipped block by number.*

**Correction (2026-12-18, #145 / PR #152):** Tip-sample rows that assumed two Eth primaries (including thirdweb) are withdrawn. Eth tip → protected under sole-primary pressure remains the named sole-primary failure mode (tip hits protected budget → exit-75). No budget constant change.

**Correction (2026-12-20, #154):** The 2026-12-18 withdrawal of a second Ethereum Sepolia primary is superseded. Ethereum Sepolia now has two admitted primaries (`sepolia.drpc.org`, `sepolia.rpc.sentio.xyz`). Base Sepolia keeps one primary (`base-sepolia-rpc.publicnode.com`).

**Decision — protected `statePollerInterval: 5m`** (`common/config.go` L1496). Steady poller tax: `2 × 12 ticks/h = 24/h`. **Cost:** protected’s observed tip/finalized can lag up to ~5 m. Acceptable: tip preference is score-based on primaries; protected `blockAvailability.lower` is a static floor; protected is not the tip vote. **`skipStatePoller` is not used** on protected — that would drop known-block state entirely (`common/config.go` L1528–1535). *The poller arithmetic is superseded by the correction of 2026-12-19 (#157); the 5 m interval stays, for the reason given there.*

**Protected request budget** (no tip room — correction 2026-12-17; the former “failover tip room 60/h” cannot carry tip at 3600/h and is removed). *Derivation superseded by the correction of 2026-12-19 (#157): the poller takes no permit, and the 24/h is restart and preflight room.* *Correction (2026-12-20):* head asks take no permit. The `finalized` fetch takes one permit per poll (`architecture/evm/evm_state_poller.go:2208`).

| Component | Count |
|---|---|
| State poller tax at 5 m (2 req/tick) | **24 / h** |
| Planned backfill room | **60 / h** |
| **Budget** | **`maxCount: 84`, `period: 1h`** |

This protects the Tenderly gateway’s daily **byte** budget (Context 3): tip full-tx stays on primaries; poller headers are small; there is no tip allocation on the protected counter. Using Context 3’s tip measurement (~8 MB / 10 min ≈ 1.15 GB/day if tip egress hits one address unchecked), keeping full-tx tip off the gateway is what keeps that source under 1 GB/day.

**When a primary budget is spent or the sole primary of a chain refuses:** tip may reach protected and spend its tight budget quickly → eRPC returns `ErrUpstreamRateLimitRuleExceeded` (HTTP 429) → writer exit-75. *Corrected 2026-12-19 (#157):* there is no primary budget. A registered but failing sole primary no longer sends tip to protected (§d correction item 4). Tip reaches protected only when no primary of the chain is registered. *Correction (2026-12-20):* item 4 is not applied. Production keeps the default selection policy and one protected row per chain. Sole-primary failure remains the mode named in §b: tip hits the protected budget until the primary recovers. Why some tip reads reach the protected row while the primary is healthy is not established; no design depends on that until production data shows it matters.
**Correction (2026-12-20):** production now bounds each protected row to the start window. Tip never reaches a protected row while a primary is registered. When no registered primary has a live head, the outage mode is the one defined in §b.

**Correction (2026-12-18, #145 / PR #152):** Production has one primary per commercial chain, so tip failover is **not** primary→primary today. When the sole primary is healthy, tip stays on it (Docker harness: tip on primary only; protected budget sees no tip reads). When the sole primary fails, tip hits protected — the named exit-75 failure mode until recovery. A second primary (and primary→primary failover) returns only after `pnpm erpc:upstream-probe` admits another keyless peer.

**Correction (2026-12-20, #154):** Ethereum Sepolia tip failover is primary→primary (`sepolia.drpc.org`, `sepolia.rpc.sentio.xyz`). Base Sepolia still has one primary, so Base sole-primary failure remains tip → protected → exit-75.

**Correction (2026-12-20):** tip never reaches a protected row while a primary is registered. Base Sepolia still has one primary. When that primary has no live head, the outage mode is the one defined in §b.

**Correction (2026-12-19, #157) — budgets and poller follow measured traffic.** This supersedes, in §d: the state-poller tax (30 s, 2 requests per tick, 240/h); the primary `10000/h` and its `3600 + 240 + margin` derivation; and the poller row of the protected budget. Inputs:
- the steady-state sample posted on #157 (production `d30cce7`, 15 minutes starting 90 s after an eRPC restart, before any budget was reached);
- Ponder `0.18.2` source;
- eRPC source pinned at `0.6.0`;
- keyless local runs of the pinned image (#157 PR Evidence).

The constants live only in [`lib/architecture/erpc-upstream-config.ts`](../../lib/architecture/erpc-upstream-config.ts). This ADR records how they are derived; it is not a second copy of them.

1. **Measured basis.**
   - **Block times.** Base Sepolia has produced a block every 200 ms since the Denim upgrade (21 Oct 2026, around block 48 418 650), measured from on-chain timestamps on three keyless providers. Ethereum Sepolia produces one about every 12.8 s. eRPC's healthcheck figure, `blockTimeMs: 201`, is correct.
   - **The poll is driven by requests.** While a client has read `latest` within the last 2 W, the network's block clock runs and asks for a head at every block (`architecture/evm/head_clock.go:1118–1139`). A voter polled once a block or more often always has budget. When no voter has budget, the fetch goes to any candidate (`:1056–1115`). `statePollerInterval` therefore does not bound a network that clients read. A local run with one Base Sepolia primary measured a poller of 168/h with no client, and 13 752/h with a 1 Hz `latest` client.
   - **Counters count real sends.** The budget check (`upstream/upstream.go:682–710`) runs before the request counter (`:847`).
   - **Head-ask fetches take no budget permit.** These are the `latest` and numbered head fetches (`architecture/evm/evm_state_poller.go:989`, `:1306`; skip at `upstream/upstream.go:682`). Catch-up tracker fetches take a permit only while the budget is more than half free (`architecture/evm/chain_fetch.go:98–100`; `upstream/upstream.go:691–693`).
2. **Poller debounce: not expressible on the pinned eRPC.** The bound would be derived from the writer's `latest` poll interval: tip fresher than one poll has no reader. That interval is Ponder's default 1 000 ms (`ponder/dist/esm/build/config.js:697`). *Correction (2026-12-20):* #141 was closed on 19 Dec without a decision. The interval stays at that default. `statePollerDebounce` only spaces the clock's tail fires (`architecture/evm/head_clock.go:1677–1684`); it does not change the per-block fire that a client's `latest` read keeps alive (`:1118–1139`). Measured on the Base Sepolia primary with `statePollerDebounce: "1s"`, the poller ran at 14 088/h, against 13 752/h without it. **No `statePollerDebounce` is configured.** The design load below carries the poller at one header per block instead.
3. **Primary design load.**

   On Base Sepolia, per hour:

   | Source | Derivation (Ponder `0.18.2`) | Per hour | Sample |
   |---|---|---|---|
   | Writer `eth_getBlockByNumber("latest", true)` | one per polling interval, 1 000 ms (`build/config.js:697`; poll loop `rpc/index.js:522–538`) | 3 600 | 17 860 (both rows) |
   | Writer `eth_getBlockByNumber(n, true)` | every block between two polls is fetched by number (`sync-realtime/index.js:715–732`): 5 blocks per second, minus the one `latest` | 14 400 | (in the row above) |
   | Writer `eth_getLogs` by `blockHash` | only when the block's bloom matches a source (`sync-realtime/index.js:105–134`) | measured | 580 |
   | eRPC poller headers (`false`) | one per block while the writer reads `latest` (item 1) | at most 18 000 | 15 356 |
   | Chain tracker and probe | measured | measured | 16 |
   | **Total** | | **at most 36 600** | **33 812** |

   The response volume is measured from 20 blocks near the tip. A full-transaction block averages 8.3 KB (p90 11.3 KB), so the writer receives about 150 MB/h. A header averages 2.2 KB, so the poller receives about 40 MB/h at most.

   On Ethereum Sepolia the sample is:
   - writer: 3 544 block fetches and 92 `eth_getLogs` per hour;
   - poller: 132 per hour;
   - probe: 8 per hour;
   - total: about 3 776 per hour.

   A full block there averages 358 KB (p90 483 KB), so the writer receives about 1.3 GB/h.

   **Decision: the Ethereum Sepolia volume is a named risk on the sole primary, and the lever is the writer's poll interval.** *Correction (2026-12-20, #154):* Ethereum Sepolia now has two primaries. One vendor’s refusal moves tip to the other primary. This correction does not claim a measured split of the volume. The poll interval remains Ponder's default 1 000 ms.
   - **Why the two chains differ.** On Base Sepolia a block arrives every 200 ms, so every 1 s poll brings new blocks and the volume follows the block rate: 18 000 blocks × 8.3 KB ≈ 150 MB/h, whatever the interval. On Ethereum Sepolia one block arrives per 12.8 s, so about 12 of every 13 one-second `latest` polls return a block the writer already holds. The new blocks alone are 281 × 358 KB ≈ 100 MB/h; the repeats bring the total to about 1.3 GB/h, about 31 GB/day.
   - **Risk.** The whole volume goes to one keyless provider that publishes no quota. A provider that throttles or blocks a client address by volume refuses the chain's only primary. Item 4 keeps tip off the protected row, so tip then fails, and the writer exits 75 (§b). eRPC cannot absorb the repeats, because the cache stores finalized answers only (§e). *Correction (2026-12-20):* item 4 is not applied. Sole-primary refusal still sends tip to the protected budget (§b). *Correction (2026-12-20, #154):* Ethereum Sepolia has two primaries from different vendors, so one vendor refusal fails over to the other primary. The accepted volume remains. *Correction (2026-12-20):* each protected row is bounded to the start window, so tip never reaches a protected row while a primary is registered.
   - **Lever.** The writer's poll interval for that chain, owned by the polling-interval follow-up (#141). At an interval near the block time, the Ethereum Sepolia volume falls to about the new-block figure, 100 MB/h, in line with Base Sepolia. This ADR sets no interval. *Correction (2026-12-20):* #141 was closed on 19 Dec without a decision. The interval stays at Ponder's default 1 000 ms, and the Ethereum Sepolia volume stays an accepted risk.

   After a writer restart, Ponder catches up with up to `MAX_QUEUED_BLOCKS = 50` by-number fetches per poll (`sync-realtime/index.js:12`, `:715–732`). That is about 180 000/h while it catches up.

   **Decision: keyless primaries carry no Kargain budget.** A keyless primary has no published quota for a budget to model, and any budget near this load is an outage of our own making: the `d30cce7` table ran out about 18 minutes after a restart. A provider's real refusal reaches eRPC as a capacity error. eRPC then fails over to another primary; with a sole primary, the writer fails with exit 75 as named in §b. Normal operation, restart catch-up and a deploy preflight therefore cannot reach a primary budget, because none exists.
4. **Protected rows: kept off tip and off request-driven polls by eRPC's own controls.** *Correction (2026-12-20):* not applied. Reopened only if production data after removing the primary budgets shows tip reads spending the protected budget, and then only after the cause is established.
   **Correction (2026-12-20):** production keeps one row per protected endpoint and the default selection policy. Each protected row is bounded to the start window (`upper.exactBlock` recorded in the owner table). The history role is withdrawn: at the protected budget that band was never servable, and a backfill through it exceeds the budget by construction. The two-row design and the selection policy stay unapplied. While a primary is registered the bound keeps tip off the protected row. When no registered primary has a live head, the outage mode is the one defined in §b.
   - **The primary's floor moves.** The Base Sepolia primary prunes a sliding window. Its refusal names the floor (`earliest available N`): 59 500 000 on 17 Dec (#152) and 60 000 000 on 19 Dec, with the head at 73 795 774, so about 13.8 M blocks (about 32 days) are kept. The floor moves in round steps at the head's average pace, about 432 000 blocks a day at 200 ms. No bound below may depend on its value.
     **Correction (2026-12-20):** the Base Sepolia primary's `eth_getBlockByNumber` refusal no longer names the floor (`Archive requests require a personal token`). `eth_getLogs` may still name it. Admission measures the floor; it does not parse the refusal.
   - **Why one protected row cannot serve both roles on the pinned eRPC.**
     - Cold and evicted narrow slots serve the wildcard slot's list (`internal/policy/engine.go:428–451`; created lazily at `:776–847`, first evaluated after `evalInterval`, 15 s, `common/defaults.go:3462`; evicted after 1 h idle, `engine.go:117`, `:240–260`). A history read right after a recreate therefore needs a protected row in the wildcard list. eRPC exposes no per-finality slot state that a readiness wait could observe (`telemetry/metrics.go:500–517`).
     - The wildcard list is also the head-clock voter set (`erpc/networks.go:810–820`, `:950–964`; `erpc/network_intake.go:798–810`). A voter is polled once per block whenever the primary cannot keep the block cadence (`architecture/evm/head_clock.go:1077–1116`), which is what sent 4 968/h of polls to the protected row under the `d30cce7` table.
     - Only `blockAvailability.upper.exactBlock` removes a row in that list from the vote: it makes the row a static-capped voter, outranked by any live head (`erpc/networks.go:726–760`; `erpc/network_intake.go:700–751`; `common/config.go:3464–3467`). Every other way out of the vote needs a missing poller, a syncing node, no head, or a cordon (`erpc/network_intake.go:634–643`, `:728–738`). A bound sets exactly one form (`common/config.go:1678–1697`), and the same `exactBlock` gates every numbered read above it (`erpc/networks.go:4907–4936`). One row in the wildcard list therefore loses its history above the bound, while the primary's floor keeps rising past any constant.
     - *Rejected: an inverted range.* A lower bound above the upper fails open to unbounded (`upstream/upstream.go:1213–1222`) while the vote still reads the configured `exactBlock`. That relies on an invalid configuration and logs a warning on every resolution.
   - **Decision: two rows per protected endpoint, one role each.** Both rows use the same gateway URL and share `budget-tenderly-gateway`.
     - *Start row* (`role:protected-start`, id `<chainId>-tenderly-start`): listed only in the wildcard slot. `upper.exactBlock = start block + writer window − 1` (46 129 703 on Base Sepolia, 11 592 965 on Ethereum Sepolia). The registry start block and the writer window are git constants, so the bound never moves. The chain head is already above it and only rises, so the row stays a non-voting static-capped voter for the life of any configuration. It covers exactly the reads a cold slot must serve: the writer's start-block read and the deploy preflight's start block and start window.
     - *History row* (`role:protected-history`, id `<chainId>-tenderly`): listed only by `finalized` slots, never in the wildcard list, so it is not a voter and carries no upper bound. It serves every history block, whatever the primary's floor.
   - **Selection policy.** Each network sets `selectionPolicy.evalScope: "network-method-finality"` (`common/config.go:3585–3609`); the request path evaluates the slot for the request's method and finality (`erpc/networks.go:2721–2734`). The policy:
     - ranks the primaries: `removeCordoned`, the default health excludes `all(samplesAbove(10), errorRateAbove(0.7))` and `all(samplesAbove(10), throttleRateAbove(0.4))` (`internal/policy/default_policy.js:3`, `:8–9`), `whenEmpty` back to all primaries, then `sortByScore`;
     - appends the start rows when `ctx.method === "*"`, appends the history rows when `ctx.finality === "finalized"`, and lists no protected row otherwise. Protected rows are filtered by `removeCordoned` only. Tags are read as `u.tags` (`common/config.go:1020`; `internal/policy/eval.go:332–345`);
     - returns every row when the chain has no registered primary.
   - **Why the method tells the wildcard slot apart.** Only the wildcard slot is built with method `"*"` (`engine.go:331`), and it passes that as `ctx.method` (`slot.go:258`). Its `ctx.finality` is `"unknown"` (`internal/policy/eval.go:30`; `slot.go:264–266`), the same as the `unknown` slot's, so finality alone cannot. The wildcard slot is evaluated synchronously at registration (`engine.go:331–336`), again whenever an upstream joins (`engine.go:356–385`; `erpc/projects_registry.go:176–193`), and never evicted (`engine.go:249–250`).
   - **What each history read gets.**
     - *Start window, any slot state:* the start row (cold or evicted slot, through the wildcard list) or the history row (warm `finalized` slot). A preflight right after a recreate (§h) is served from the first request, and so is the writer's start.
     - *Below the primary's floor and above the start window, warm `finalized` slot:* the history row, whatever the floor is that day.
     - *The same band within 15 s of its slot's creation* (an eRPC start, or the method unread at `finalized` for 1 h): no listed row holds it, and eRPC answers `ErrUpstreamsExhausted`. That is retryable for the caller: the slot's first evaluation lists the history row, and Ponder's retry (Context 1, about 64 s) outlasts 15 s. Neither the preflight nor the writer's start reads this band.
     - *Between the primary's configured floor and its real floor:* the primary refuses with its explicit error (code 4444 for blocks, a server error for `eth_getLogs`), which §b admits. eRPC moves to the next listed row. The stale band grows with the floor but costs one refused attempt per read, not a failure, so the configured floor needs no re-measure.
       **Correction (2026-12-20):** publicnode's block refusal in that band is `Archive requests require a personal token`. eRPC does not treat that text as missing data (`architecture/evm/util.go` at `0.6.0`), so it returns the error. Since the 2026-12-20 start-window bound, no other Base Sepolia row holds that band.
   - **No head-clock vote, no lasting exclusion, no probe.**
     - While a primary is registered, the start row is static-capped and the history row is not in the voter set, so request-driven polls reach neither. Each row's own poller runs at `statePollerInterval: 5m`, 24/h. These are head asks and take no budget permit (item 1). *Correction (2026-12-20):* head asks take no permit. The `finalized` fetch takes one permit per poll.
     - The health excludes apply to primaries only. A protected row is removed only by a cordon: a chain-id mismatch, which lifts itself on recheck (`architecture/evm/evm_state_poller.go:2049–2068`, `:2095`ff.), or consensus punishment (`consensus/executor.go:2606`), which is not configured. A refusal by the 84/h budget, a gateway 429 once the daily egress is spent, or a timeout fails that request only. The caller sees the named error: the preflight's `budget_exhausted`, `rate_limited` or `unreachable` (§h), or the writer's exit 75.
     - eRPC probes only rows that a `probeExcluded` step excluded (`internal/policy/prober.go:18–20`). The policy has no such step, so `routing.probe` is not set. The earlier `"off"` (`common/config.go:1079–1087`: the row "stays excluded permanently once predicates trip") is withdrawn.
   - **Control considered and not used.** *`skipStatePoller`*: the `eth_getLogs` range check needs the row's polled head (`architecture/evm/block_range.go:42–68`). With it set, protected history `eth_getLogs` was refused in the local run.
   - **Measured on the pinned image, both chains, primaries healthy, production floors and split thresholds.**
     - Three cycles of recreate, healthcheck 200, then the product preflight (`probeErpcEndToEnd`) at once: `ok=true` on both chains in every cycle. Negative controls returned `history_pruned` on Base Sepolia in every cycle: the previous design (finality only, `routing.probe: "off"`, no upper bound), and a single protected row without the wildcard rule.
     - Base Sepolia block 59 800 000 is above the old single-row bound (59 499 999) and below the primary's real floor (60 000 000). With a single row capped at 59 499 999, that block and an `eth_getLogs` over 10 blocks from it stayed refused for 40 s on a warm instance. With the two rows, the same reads were refused in the first 10 s after a recreate and served by the history row from 13 s on.
     - A 300 s writer-shaped run that started on cold slots: no tip, by-number or by-hash read reached any protected row. Each of the four protected rows polled at 24/h. Base Sepolia history was served by its protected rows, Ethereum Sepolia history by its primary.

     Under the `d30cce7` table and default policy, the same traffic sent tip reads (60/h) and polls (4 968/h) to the protected row, plus 2 of 9 by-hash `eth_getLogs`. That explains the sample's 212/h of writer reads and 2 340/h of polls on `84532-tenderly`.
   - **What the pinned eRPC cannot guarantee:**
     - *No registered primary.* When the chain has no registered primary (for example after a bootstrap failure), the policy returns every row: the history row then votes and serves tip. In the local run with the primary unreachable, the protected row served every tip read, and its poller ran at 17 160/h. This is the sole-primary failure named in §b: tip spends the protected budget, eRPC refuses, and the writer exits 75. A primary that is registered but failing does not trigger this. The policy keeps it (`whenEmpty`) and lists no protected row for tip, so tip errors without spending the protected budget.
     - *A cold non-finalized slot.* For up to 15 s after a narrow slot is created, its requests get the wildcard list, which ends with the start row. Numbered reads above the start window are skipped there. A `latest` read or a by-hash `eth_getLogs` (never range-checked: `architecture/evm/eth_getLogs.go:518–523`; `erpc/networks.go:4845–4850`) reaches the start row only if the primary fails that read inside the window. None was measured in the cold-start run above.
5. **What is left on the protected budget.** The protected budget is `budget-tenderly-gateway`, one counter shared by both chains (correction of 2026-12-17). It now counts only these reads:

   | Event | Base Sepolia | Ethereum Sepolia |
   |---|---|---|
   | Writer start: start-block read (`ponder/dist/esm/runtime/index.js:39–56`) | 1 per eRPC process lifetime; later starts hit the §e cache | 0, because the primary's floor is 0; 1 if the primary refuses |
   | Deploy preflight (`scripts/lib/ponder-rpc-probe.ts:441–483`): start block, then `eth_getLogs` over the writer window | 2 | 0: the primary served both reads in the local run (production split threshold 100); 2 if it refuses |
   | Poller, tip, request-driven polls | 0: head asks take no permit; tip and polls are excluded by item 4 | 0 |
   | Cold non-finalized slot (item 4) | 0 while the primary answers | 0 while the primary answers |

   The start row and the history row of one endpoint draw on this one budget; which row serves a read does not change its count. Their pollers (4 × 24/h) are head asks and take no permit.
   *Correction (2026-12-20):* head asks take no permit. The `finalized` fetch takes one permit per poll. Production keeps one protected row per chain, bounded to the start window.

   A deploy that recreates eRPC (§h) therefore costs 3 protected requests: the Base Sepolia preflight's 2 and its writer start's 1. If the Ethereum Sepolia primary refuses too, the cost rises to at most 6: 2 + 2 for the preflights and 1 + 1 for the writer starts.

   The budget is the planned backfill room of 60/h (unchanged, §i) plus 24/h, which covers four such deploys or cold writer restarts in one hour (4 × 6). That gives `maxCount: 84`, `period: 1h`: the value is unchanged, the derivation is new.
   - In normal operation the protected budget receives no permit requests.
   - A writer restart uses at most 2 of the 24.
   - A deploy uses at most 6 of the 24.

   *Correction (2026-12-20):* item 5 is not applied. A writer on an empty RPC cache, backfilling below the primary floor, exceeds the protected budget by construction. The budget covers starts with the production cache only.
   *Correction (2026-12-20):* the protected budget's permit takers are each protected row's `finalized` poll and the start and preflight reads above. Planned backfill through the Base Sepolia band between the start window and the primary floor is withdrawn; that band is the named gap (#115). The budget value stays unchanged unless a measurement shows it is wrong.
6. **Owner.** [`lib/architecture/erpc-upstream-config.ts`](../../lib/architecture/erpc-upstream-config.ts) remains the sole home of the policy, tags, protected rows and their start-window bound, intervals and the protected budget. The owner-module follow-up in §j:
   - removes `ERPC_PRIMARY_BUDGET_MAX_COUNT`, `ERPC_PRIMARY_BUDGET_PERIOD` and the per-primary budgets;
   - rewrites the derivation comment of `ERPC_PROTECTED_BUDGET_MAX_COUNT`;
   - moves the harness tables in `scripts/erpc-adr-evidence/config/` to the same shape.

   *Correction (2026-12-20):* item 6 is not applied as specified. The production table and the owner module now carry no Kargain budget on keyless primaries. The selection policy, two rows per protected endpoint, and the rewritten protected-budget derivation stay unapplied with items 4 and 5.
   *Correction (2026-12-20):* the owner records each protected row's start-window bound and emits `blockAvailability.upper.exactBlock`. The selection policy and two rows per protected endpoint stay unapplied. The protected-budget derivation comment is rewritten from the permit takers in item 5.

### e. Cache

- **Store:** in-process `memory` connector only (`common/defaults.go` L1225–1233). Bounded by `maxItems: 10000` and `maxTotalSize: "64MB"`. **No Postgres (or any) cache credential** — #140 requires that eRPC adds no secret. Postgres is not used by eRPC.
- **Policies (transport-needed only):**
  - finalized `eth_getBlockByNumber|eth_getBlockByHash`, **`ttl: 0`** (no expiry). Finalized blocks are immutable; a TTL would make “writer restart: yes” time-bounded. Growth is bounded only by `maxItems` / `maxTotalSize`.
- **What survives:**
  - Writer restart while eRPC keeps running: **yes**, for as long as the entry is not size-evicted.
  - Size eviction of the start block: **costs one history re-read** for that block.
  - eRPC process restart (deploy or host reboot): **costs one history read per chain** to re-warm.
- **Residual:** an eRPC restart while the history provider refuses → start/preflight fail until history recovers.
- **Correction (2026-12-19, #157):** the cache stores finalized answers only.
  - The writer's tip reads (`realtime` and `unfinalized`) are never cached, so the cache absorbs none of the per-block load in §d. That load is carried by the primaries, uncached.
  - What the cache does carry is the protected budget's restart allowance in §d: the Base Sepolia start block is read from the protected row once per eRPC process lifetime, and every later writer start in that lifetime is a cache hit.
  - Size eviction of the start block, or an eRPC restart, costs one protected read per chain whose start block is below its primary's floor. This is counted in the restart and preflight room of the protected budget (§d).
  - After an eRPC start there is a second residual: the selection policy's finality slot is cold, so the first history read can be refused before the slot's first evaluation (§d). *Correction (2026-12-20):* that residual belongs to §d item 4, which is not applied.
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
  **Correction (2026-12-20):** eRPC-only config also records each protected row's `blockAvailability` upper bound.
- **Commercial URL:** derived as `http://erpc:<port>/main/evm/<chainId>` — **no `PONDER_RPC_URLS_*` in the server `.env`.** Local Hardhat stays local-only.
- **Probe:** admits *upstreams* (floors, refusal shape, chain id). Deploy preflight checks eRPC end-to-end under [ADR 0013](./0013-preflight-rate-limited.md).
- **Chain-id refusal:** eRPC refuses a configured `evm.chainId` mismatch at bootstrap (`upstream/upstream.go` L1528–1537, `ErrUpstreamChainIdMismatch`, `NewTaskFatal`).
- **Reindex at cutover:** switching onto `erpc-writer-transport` (replacing env URL/range resolution in `ponder-env.ts`) is a new indexing identity — one automatic schema switch / backfill at implementation deploy.
- **Correction (2026-12-18, #138):** cache repair for the 15 Dec wrong-network cache is **dropped** — that ingress path is unreachable after cutover (git-owned transport + bootstrap chain-id refusal). Hand-pointing Ponder at a raw public URL is removed by this owner, not left as an operational path.

### h. Deploy and failure

- Compose service on the internal `kargain` network only; no host publish of eRPC. eRPC does **not** depend on Postgres. The pinned image is distroless, so Compose uses `depends_on: service_started` for `ponder` → `erpc` (no in-container HTTP healthcheck).
- **Correction (2026-12-18, #138):** the **deploy** owns eRPC reconcile, recreate-by-identity, and health — not Compose alone and not a manual `up erpc`. One configuration identity ([`lib/architecture/erpc-config-identity.ts`](../../lib/architecture/erpc-config-identity.ts)) digests the image pin plus the production mount file bytes from [`ERPC_PRODUCTION_CONFIG_MOUNT_PATHS`](../../lib/architecture/erpc-config-mounts.ts) (no second path list). On every `operation=deploy` **and** `operation=rollback` run (including writer `unchanged`): observe **running** state; when the identity differs from `.ponder-deploy/erpc-identity`, `compose up -d --no-build --force-recreate erpc` (Compose does not see mount file contents); when it matches, `compose up -d --no-build erpc` so Compose applies service-definition drift and restarts a stopped container. Then wait until every commercial network answers `GET /main/evm/<chainId>/healthcheck` with HTTP 200. Evidence: `deploy_evidence erpc=<digest> action=<started|recreated|unchanged>`. Rollback needs the same ensure because the previous writer still talks to Compose `erpc` on the checkout’s mounts.
- When every upstream of a chain refuses (or the history budget is spent), eRPC fails the request; Ponder's existing retry/exit-75 behaviour remains. Preflight must refuse a deploy whose admitted upstream set cannot serve the registry start block through eRPC.
- **Correction (2026-12-20):** after the start-block probe, deploy preflight checks the chain block-time invariant through eRPC ([ADR 0012](./0012-deploy-preflight.md) correction of the same date). The writer cannot start when viem's assumed `blockTime` is larger than the chain's measured block time. Daily provider canaries run the same check from a production primary.
- **Correction (2026-12-18, #138):** end-to-end preflight classifies eRPC JSON-RPC **causes** from the `ErrUpstreamsExhausted` node wherever it sits under `error.data` (including under `ErrFailsafeRetryExceeded` after network retries; requires `server.includeErrorDetails: true` in the config builder). Rules: (1) `budget_exhausted` when **any** asked upstream’s cause is a budget / capacity rule (including the 18 Dec shape: spent protected budget **plus** a primary below its floor); (2) `history_pruned` only when **every** asked upstream answered missing data or below its floor — bare `ErrUpstreamRequestSkipped` alone is not missing history; (3) otherwise `unreachable` when any asked upstream failed on transport / timeout / server error (do not name that `history_pruned`). Distinct from ADR 0013 `rate_limited` (tip contention without budget causes; does not refuse).
- **eRPC TypeScript config mounts (read-only, file-by-file):** sole owner [`lib/architecture/erpc-config-mounts.ts`](../../lib/architecture/erpc-config-mounts.ts) lists every path the eRPC container may bind. That list is exactly the static-import closure of the evidence configs under `scripts/erpc-adr-evidence/config/` plus the data-only writer-transport module — never the repository root (which holds `.env` and keypairs). Policy proves the Compose `erpc` service mounts that set and only that set. Production at #145 mounts the same shape (config entry + writer-transport). **No YAML generation** — the pinned image loads `.ts` directly (`--config /work/scripts/erpc-adr-evidence/config/<profile>.ts`).
- Evidence harness project: `kargain-erpc-adr` ([`scripts/erpc-adr-evidence.sh`](../../scripts/erpc-adr-evidence.sh)).

### i. Scope

- Same design on mainnet and a third EVM network: add upstreams + floors in eRPC-only config; add the chain’s writer range on `erpc-writer-transport`; derivation picks up the new chain id. At 10× traffic, raise head peer count and head budgets; history stays low-score under its hour budget and traffic-shape rules.
  **Correction (2026-12-20):** at 10× traffic, raise head peer count. Keyless primaries carry no head budgets.
- **Correction (2026-12-18, #145 / PR #152):** Below block 59 000 000 on Base Sepolia, public keyless history has **one** source (Context 4 corrected: Tenderly gateway, protected). Planned backfills below the head-only floor stay bound to that source under the protected budget and byte-egress rules in §d. Choosing a replacement source is out of scope for this ADR. Recovering history without RPC remains **#115**.
  **Correction (2026-12-20):** a protected row serves the start window only. The Base Sepolia band between that window and the primary floor is the named gap (#115). Planned backfill through that band is withdrawn.

### j. Rollout

1. **Harness** — [#144](https://github.com/kargain-com/kargain/issues/144): port planted cases onto the real admission/probe owners.
2. **Implementation** — [#145](https://github.com/kargain-com/kargain/issues/145): production Compose eRPC with in-process memory cache, eRPC TypeScript config importing `erpc-writer-transport`, wire `ponder-env`, amend `ponder-rpc-capability`, delete `PONDER_RPC_URLS_*` and `PONDER_GETLOGS_BLOCK_RANGE_*`, probe/preflight/docs, reindex at cutover.
3. **Harness for the 2026-12-19 correction** (follow-up, filed after this correction merges). It replaces the scripted request stream of `scripts/erpc-adr-evidence/writer-client.mjs`, whose traffic assumption is what failed. *Correction (2026-12-20):* not applied. Reopened only if production data after removing the primary budgets shows tip reads spending the protected budget, and then only after the cause is established.
   - **Writer:** the real Ponder writer image built from the PR head, with a local Postgres. The harness eRPC is reachable from the writer's network as `erpc:4000` (`lib/architecture/erpc-writer-transport.ts`).
   - **Mock upstreams:** they advance a head for both commercial chains at their real block times, 200 ms on Base Sepolia and about 12 s on Ethereum Sepolia, starting from the registry start blocks. They answer every method the writer and the eRPC poller call.
   - **Run:** a writer restart, and an eRPC recreate followed at once by `runPonderDeployPreflight` ([`scripts/ponder-deploy-preflight.ts`](../../scripts/ponder-deploy-preflight.ts)). **Pass condition:** that preflight succeeds on every commercial chain in every recreate cycle (§d item 4). *Correction (2026-12-20):* the preflight through eRPC is `runPonderDeployPreflight`, not `pnpm ponder:rpc-probe`.
   - **Reference case:** the `erpc-upstream-config.ts` table at `d30cce7` must go red with `ErrUpstreamRateLimitRuleExceeded`.
   - **Planted cases:**
     - a primary budget below the §d design load;
     - a protected row reachable by tip (the finality filter removed from the policy);
     - the start row removed from the wildcard list: the preflight right after a recreate must go red;
     - a health exclude applied to a protected row with `routing.probe: "off"`: a history read after a budget refusal clears must go red;
     - the start row's upper bound removed: a protected poll rate above 24/h must go red;
     - a single protected row capped at a static bound, with the mock primary's floor advancing past that bound: a warm read between the two must go red. The two-row table must serve it.
     - a poller debounce shorter than the writer's poll interval. §d item 2 shows the pinned eRPC's debounce does not change request-driven load, so the harness must show whether this case can turn red, and report it as not expressible if it cannot.
4. **Owner-module change for the 2026-12-19 correction** (follow-up, after the harness). *Correction (2026-12-20):* not applied as specified. The owner module now removes the primary budgets. The selection policy and two rows per protected endpoint stay unapplied with §d items 4–6. [`lib/architecture/erpc-upstream-config.ts`](../../lib/architecture/erpc-upstream-config.ts) and its builder get:
   - the per-network selection policy of §d item 4 (`evalScope: "network-method-finality"`; start rows for `ctx.method === "*"`, history rows for `finalized`, every row when no primary is registered; health excludes on primaries only);
   - two rows per protected endpoint: the history row (`role:protected-history`, no upper bound) and the start row (`role:protected-start`, `upper.exactBlock` derived from the registry start block and the writer window only); no `routing.probe`;
   - no budget on primaries, deleting `ERPC_PRIMARY_BUDGET_MAX_COUNT`, `ERPC_PRIMARY_BUDGET_PERIOD` and the per-primary budget ids;
   - the protected budget's derivation comment, rewritten per §d item 5.

   `test/erpc-upstream-config-policy.test.ts` and the harness tables move with it. The implementation binds to the merged harness and does not weaken it.

## One rejected alternative and why

**A self-hosted Base Sepolia node.** Rejected: terabytes of disk and a long sync, depends on L1 Sepolia RPC itself, and adds a node to operate on the host.

## Consequences

- Primaries (full-history or head-floor) carry tip under budgets sized for 3600/h + poller; protected peers stay low-score under an 84/h budget with no tip room; hash requests that fail-open still fail closed on admitted refusal shapes. *Corrected 2026-12-19 (#157):* keyless primaries carry no Kargain budget; their design load is the measured per-block load in §d, at most about 36 600/h on Base Sepolia. Each protected endpoint has two rows. The start row sits in the never-evicted wildcard slot, capped at the registry start window, so a preflight right after an eRPC recreate is served deterministically and the row never votes. The history row is listed only for `finalized` reads, has no upper bound, and serves history below the primary's moving floor without re-measuring. No health exclude or probe applies to either. Their 84/h budget counts only history, restart and preflight reads. The exclusion fails open only when no primary of the chain is registered, or, for an unbounded read the primary fails, during a slot's first 15 s. A history read above the start window in its slot's first 15 s is refused retryably. The Ethereum Sepolia writer's 1.3 GB/h on its sole keyless primary is a named risk; its lever is the writer's poll interval (#141). *Correction (2026-12-20):* the two-row protected design is not applied. Production keeps one protected row per chain and the default selection policy. #141 was closed on 19 Dec without a decision; the writer poll interval stays at Ponder's default 1 000 ms, and the Ethereum Sepolia volume stays an accepted risk.
  *Correction (2026-12-20):* each protected row is bounded to the start window. Tip never reaches a protected row while a primary is registered. When no registered primary has a live head, the outage mode is the one defined in §b. The Base Sepolia band between the start window and the primary floor is the named gap (#115).
- Cross-floor `eth_getLogs` is served whole by a covering upstream; per-upstream splitting only addresses provider window limits.
- In-process cache (`ttl: 0`, size-bounded) covers writer restarts for the process lifetime; eRPC restart re-warms from a covering upstream once per chain; no eRPC secret; no second permanent history store.
- Protected `statePollerInterval: 5m` and budget (84/h) leave room after poller tax without tip; score routing keeps full-tx tip on primaries while any are healthy so gateway byte egress stays under Context 3’s daily budget; spent request budget → refuse → writer exit-75. *Corrected 2026-12-19 (#157):*
  - The 5 m interval bounds only the protected row's own poll (24/h, no budget permit). The poller arithmetic is withdrawn.
  - Request-driven polls run once per block on the primaries. They cannot be bounded by a debounce on the pinned eRPC (§d).
  - *Correction (2026-12-20):* head asks take no permit. The `finalized` fetch takes one permit per poll.
- Commercial RPC URLs and writer ranges leave `.env` via one git owner; provider churn stays outside the indexing identity; cutover is one reindex.
- **This ADR PR** ships the decision, the pin owner, the writer-transport owner, and the Docker harness (sole executable model). It does not cut over production Compose — that is #145.
- Follow-up work in Decision §j is out of scope for this ADR PR.

## Status

Proposed. The maintainer's merge of this ADR PR is the acceptance.
