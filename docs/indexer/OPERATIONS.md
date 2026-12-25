# Ponder indexer operations (VPS deploy runbook)

Ponder deploys follow [ADR 0016](../adr/0016-one-writer-schema-per-indexing-identity.md): one writer, one Postgres schema per **indexing identity**, an automatic switch, a rollback by dispatch, and retention of exactly two schemas. There is **no manual schema drop** in any procedure here — a manual drop would delete the rollback schema.

A change to `ponder.schema.ts`, an indexed handler, the registry (`COMMERCIAL_ACTIVE` addresses or start blocks), `Dockerfile.ponder` or the lockfile changes the indexing identity. The next deploy then starts the writer on a fresh schema `k_<40 hex>` and backfills it (from the RPC cache when warm). A change that reaches only `src/api/` or `docker-compose.yml` is a restart in place on the same schema.

---

## Production state (Nuclear #7 + Solana Devnet — live on `master`)

**Committed stack:** Nuclear #7 on **84532** + **11155111** and Solana Devnet namespace **2000040168** in `COMMERCIAL_ACTIVE` / SPEC I.9 (S9 closed in code). Nuclear #4 is historical only.

| Item | Value |
|------|--------|
| Hub contracts | `COMMERCIAL_ACTIVE[84532]` / SPEC I.9.1 — `indexFromBlock` **46119704** |
| Eth contracts | `COMMERCIAL_ACTIVE[11155111]` / SPEC I.9.2 — `indexFromBlock` **11591966** |
| Solana | `COMMERCIAL_ACTIVE[2000040168]` — start cursor `min(blocks.*)` (staking floor **490463509**); writer = `svm-ingest` |
| Start blocks | `COMMERCIAL_ACTIVE[chainId].blocks.*` only (ADR 0016 §a); no env key |
| Hub / Eth RPC | Compose service `erpc` (ADR 0022) — writer URLs from [`erpc-writer-transport.ts`](../../lib/architecture/erpc-writer-transport.ts); upstreams in [`erpc-upstream-config.ts`](../../lib/architecture/erpc-upstream-config.ts). Admit with `pnpm erpc:upstream-probe` |
| Address resolution | Per-chain `COMMERCIAL_ACTIVE` in git (`lib/web3/commercial-active.ts`) only; `deployments/<chainId>.json` is never read by the indexer |
| Ponder deploy | Deploy Ponder workflow → [`scripts/ponder-deploy.sh`](../../scripts/ponder-deploy.sh) (no manual `docker compose build ponder`) |
| Writer | `kargain-ponder:writer`; its schema is the image's `ENV DATABASE_SCHEMA`; record in `/opt/kargain/.ponder-deploy/state.json` |

**C3 schema (July 2026):** `chainId` on commerce/passport/records/uri-history/verifier; verifier PK `` `${chainId}-${address}` ``. **S7c-3:** stored `passport.custodyChain` removed — fold at read via `custody_determining_event` + `bridge_crossing`.

**Omnichain ordering:** `ponder.config.ts` sets `ordering: "omnichain"`. Cross-chain consistency for owner/status/uri waits on both networks (**consistency > liveness**).

Historical: Nuclear #4 hub **44957457** / Eth **11404204** — superseded by Nuclear #7 **46119704** / **11591966**. Runbook: [ops/deploys/nuclear-7.md](../ops/deploys/nuclear-7.md).

**Handlers:** dual-chain event indexing in `src/index.ts` + gateway crossings in `src/bridge-handlers.ts` — a handler or schema change is an indexing change, so the deploy switches to a fresh schema.

---

## S9 cutover — COMPLETE in code (historical checklist)

**September 2026:** `bridge_crossing`, **`custody_determining_event`**, and SVM ingest/projection landed; S9-A (N7 EVM) and S9-B (Solana commercial + `svm-ingest`) are **closed**. Do **not** read the steps below as open work — they are the completed cutover record. Raw/projection schemas are **never** selected by Ponder deploy retention.

### S9-A — EVM (N7 + schema reindex) — DONE

1. Cut over `COMMERCIAL_ACTIVE` + SPEC I.9 to Nuclear #7 (`indexFromBlock` **46119704** / **11591966**) — **done**.
2. Full dual-chain schema wipe and backfill (the procedure of that time); gateway start blocks from `COMMERCIAL_ACTIVE[chainId].blocks.bridgeGateway`.
3. Apply empty [`projection-schema.sql`](../../svm-ingest/db/projection-schema.sql) so UNION HTTP had an empty SVM arm before S9-B.
4. Smoke Ponder `/ready` then `GET /read-path-ready`.
5. Smoke fold-at-read via [`src/lib/ponder-passport-custody.ts`](../../src/lib/ponder-passport-custody.ts).
6. *(Historical)* `svm-ingest` stayed down until S9-B — **superseded**.
7. `pnpm bridge:wire` N7 hub↔eth peers; `bridge:wire:read-only` PASS.

### S9-B — Solana commercial activation — DONE

Solana Devnet namespace **2000040168** lives in `COMMERCIAL_ACTIVE`; `svm-ingest` is the append-only writer. Apply **`kargain_svm_raw`** (incl. **`metadata_snapshot`**, ADR 0005 — no reader after ADR 0020) + **`kargain_svm_projection`**, smoke `/live` + `/ready`, run **`pnpm svm-projection:replay-digest`** after first raw backfill. Projection rebuild is payloads-only; metadata documents are joined from **`kargain_metadata`** at read.

**Physical column casing (Ponder 0.16):** `DATABASE_SCHEMA=kargain` tables use **snake_case** (`chain_id`, not `"chainId"`). Confirm on any instance with:

```sql
SELECT column_name FROM information_schema.columns
WHERE table_schema = 'kargain' AND table_name = 'passport'
ORDER BY 1;
```

Drizzle browse on production maps JS `chainId` → physical `chain_id` automatically. Raw SQL owners must spell the physical name.

---

## Metadata capture (ADR 0020)

Standalone Compose service **`metadata-capture`** (same image as `svm-ingest`, own command) writes schema **`kargain_metadata`** only. Indexers keep the URI; passport / consignment / verifier readers join via [`src/lib/ponder-metadata-join.ts`](../../src/lib/ponder-metadata-join.ts). Deployed by the svm-ingest deploy: one `docker compose build svm-ingest` (shared `image:`), then `docker compose up -d --force-recreate svm-ingest metadata-capture`. Deploy evidence names the image id of both containers.

### Health (port 42101)

| Route | Meaning |
|-------|---------|
| `GET /live` | Process up |
| `GET /ready` | Schema applied; JSON carries `schemaApplied`, `lastPassCompletedAt`, `pendingUriCount` |

Indexer API **`GET /metadata-status`** (ADR 0020 §d + amendment) returns the last completed pass, pending URI count, oldest recoverable pending URI time, lost-past-retention count, and unaged pending count for the #104 canary (including the sandbox gateway row). The capture process does not serve `/metadata-status`. `/read-path-ready` requires the `kargain_metadata` tables.

Smoke (local): `curl -sf http://127.0.0.1:42101/live` · `curl -sf http://127.0.0.1:42101/ready`

No new environment variables. Uses `DATABASE_URL` (same Postgres as Ponder / svm-ingest). Gateways come from the storage row for each namespace (never `ARWEAVE_GATEWAY`). Ponder retention never selects `kargain_metadata` (owned names are only `k_<40 hex>` and `kargain`).

On start the service applies the schema, re-derives denormalised fields from stored bytes in one transaction, then loops capture passes: pending `ar://` URIs from every ADR 0016 owned writer schema (`kargain` | `k_<40 hex>`) and `kargain_svm_projection`, proven against the id via gateway `/raw/{id}` + GraphQL header, 64 KiB body cap, in-memory backoff 1m→6h. Fields are the output of `parseMetadataJson` / `parseKarProMetadataJson`.

Enable: `docker compose up -d --force-recreate metadata-capture`. Stop: `docker compose stop metadata-capture` (svm-ingest can stay down; capture keeps running).

## SVM ingest (S7c-1)

**September 2026:** standalone **`svm-ingest`** Docker service append-only writes structured Solana `Program data:` payloads into Postgres schema **`kargain_svm_raw`**. Run it via `docker compose up -d --force-recreate svm-ingest`.

### Health (port 42100)

| Route | Meaning |
|-------|---------|
| `GET /live` | Process up |
| `GET /ready` | Caught up with no incident; **503** during first signature-discovery bootstrap, when startup retention fails, when discovery/RPC budget incidents fire, or when post-bootstrap discovered backlog exceeds the catch-up window |

Smoke (local): `curl -sf http://127.0.0.1:42100/live` · `curl -sf http://127.0.0.1:42100/ready`

### Bootstrap vs incident

Start cursor owner is `resolveIngestStartSlot()` in `lib/svm/ingest-config.ts`: **`min(blocks.*)`** over the six commercial program start slots on the live Solana `COMMERCIAL_ACTIVE` row. There is **no** second start-slot field and **no** runtime dependency on `deployments/svm-40168.json` (evidence is deploy-machine assert only).

`svm-ingest` discovers work with `getSignaturesForAddress` per followed program (floor = that program’s `blocks.*`), then calls `getBlock` **only** for discovered slots. It does **not** scan every slot from the cursor to tip. SQL column `last_contiguous_slot` is the high-water **processed discovered** slot (name kept; meaning is not “every slot scanned”).

**getBlock transport:** JSON-RPC `getBlock` with `maxSupportedTransactionVersion: 1` (sole owner `lib/svm/rpc-max-supported-transaction-version.ts`) plus the wire mapper `lib/svm/rpc-block-transactions.ts` (signatures + `meta.logMessages` only). Do **not** use `@solana/web3.js` `Connection.getBlock` on this path — that client schema rejects transaction `version: 1` after the RPC opt-in (`transactions.N.version` / `literal | literal`). A Ponder `MigrationError` / schema wipe is a separate `build_id` event and is **not** caused by this decode path.

On a fresh cursor, `svm-ingest` writes `bootstrap_state = historical_backfill` and stays not-ready until all six programs have been paged to their floors, every discovered slot has been processed (or named-missing), and a verification re-poll finds no extra signatures in range. Empty discovery completes bootstrap and parks the watermark at the observed head **only when** discovery reports `reachedEveryProgramFloor` (every program enumerated to its deploy floor). Empty discovery without that positive fact keeps `historical_backfill`, leaves the watermark unchanged, and records retriable `bootstrap_range_not_enumerated` on `/ready`. This phase is expected and does **not** raise `catchup_window_exceeded`. Live follow uses the **same** discovery path for slots above the watermark (no tip every-slot `getBlock` mode).

Request budget: `SVM_INGEST_MAX_RPS` (default **3**) is the sole shared throttle for signature pages and `getBlock`. The Solana web3.js client is constructed with `disableRetryOnRateLimit: true` so HTTP 429 is handled only by the ingest RPC owner (bounded backoff → `rpc_budget_exhausted` on `/ready` **503**). Every JSON-RPC request carries an explicit per-request time bound (`getBlock` and Connection `fetch`); a timeout or transport unreachable maps to retriable `rpc_unreachable` on `/ready` **503** and never permanently halts follow. Incomplete signature pagination records `discovery_incomplete`. Bootstrap that did not enumerate every program floor records `bootstrap_range_not_enumerated`. These are **retriable**: they update `ingest_cursor.catchup_incident` and `/ready` only — they are **not** written into append-only `kargain_svm_raw.ingest_refusal` (that table keeps chain/sequence refusals). They do not permanently halt follow; the next successful discovery tick clears the incident and `/ready` returns to ready. Permanent halt incidents remain `catchup_window_exceeded`, `startup_retention_unavailable`, and hard `sequence_gap` (those do append a `sequence_gap` refusal row). Live follow is a serial loop (`runFollowLoop`): one tick finishes before the next starts after `SVM_INGEST_POLL_MS`; while `bootstrap_state` is set the same loop retries catch-up.

A discovered slot that returns missing / JSON-RPC **-32009** is a named refusal (`discovered_slot_missing_block`); the watermark advances; the process does **not** exit. Ordinary empty slots are simply never visited.

### Startup retention refusal

Before catch-up, `svm-ingest` probes `getFirstAvailableBlock`. If the configured `SOLANA_RPC_URL` cannot serve the required start slot (`resolveIngestStartSlot`), or discovery later names a slot below first-available, startup refuses by name, records a `sequence_gap` row with `incident = startup_retention_unavailable`, and keeps `/ready` at **503**.

### Catch-up window exceeded (post-bootstrap incident)

Default `SVM_INGEST_CATCHUP_MAX_LAG_SLOTS=216000` (~24h at ~400ms/slot). After bootstrap completes, lag is measured on **discovered** work only: if the oldest unprocessed discovered slot is older than `head - window`, the service raises `catchup_window_exceeded`. An idle tip gap with no discovered backlog is **not** lag.

1. Service **stops advancing** the cursor.
2. `/ready` returns **503** with JSON carrying `bootstrapState`, `incident`, `lagSlots`, and `lastContiguousSlot`.
3. Append `sequence_gap` refusal row(s) as applicable.

**Operator recovery (do not silent deep-fetch):**

1. Confirm intentional re-anchor vs RPC outage — check Solana RPC health and `COMMERCIAL_ACTIVE` Solana `blocks.*` (follow start = `min` over the six commercial keys).
2. If re-anchor is correct: stop `svm-ingest`, set cursor via SQL on `kargain_svm_raw.ingest_cursor` to the chosen high-water discovered slot (or truncate raw tables + reset cursor if rebuilding from registry `min(blocks)`), restart service. Raising the registry minimum permanently skips earlier slots without a raw rebuild.
3. If RPC was transient: restore RPC, restart; service catches up within window.
4. Verify `/ready` 200 and run `pnpm svm-raw:replay-digest` on a snapshot if validating rebuild integrity.

Ponder deploy retention selects only `k_<40 hex>` and `kargain`, so it can never drop `kargain_svm_raw` or `kargain_svm_projection` (`test/ponder-deploy-retention-policy.test.ts`).

### Schema bootstrap

On start, `svm-ingest` runs [`svm-ingest/db/schema.sql`](../../svm-ingest/db/schema.sql) and [`svm-ingest/db/projection-schema.sql`](../../svm-ingest/db/projection-schema.sql), then **asserts** the `ingest_cursor.bootstrap_state` column exists. `CREATE TABLE IF NOT EXISTS` does not reshape an older table — bootstrap refuses by name. The live `kargain_svm_raw.metadata_snapshot` table is neither created, written, nor asserted by `svm-ingest` (ADR 0005: never dropped). Same Postgres instance as Ponder; separate schema names.

### S9-B enable / rollback

Enable:

1. `git pull origin master`
2. Confirm `SOLANA_RPC_URL` matches the endpoint you intend `svm-ingest` to use (no `deployments/` copy required on VPS).
3. `docker compose build svm-ingest`
4. `docker compose up -d --force-recreate svm-ingest`
5. `curl -s http://127.0.0.1:42100/live`
6. `curl -s http://127.0.0.1:42100/ready | python3 -m json.tool`
7. Wait for `/ready` to flip from `{"bootstrapState":"historical_backfill", ...}` to `{"status":"ready", "bootstrapState":null, ...}`.
8. Run `pnpm svm-projection:replay-digest`.

Rollback (canonical detail: [ops/deploys/s9-b-solana-cutover.md](../ops/deploys/s9-b-solana-cutover.md)):

1. `docker compose stop svm-ingest`
2. Revert the cutover commit if product-side Solana reachability must close immediately.
3. **`kargain_svm_raw` is never dropped as part of rollback** (same for `kargain_svm_projection`). Ponder deploy retention does not own those schemas.
4. A later intentional rebuild (drop both SVM schemas, restart from evidence `min(deploySlot)`) is a new enable — not rollback.


### Commercial RPC (eRPC — ADR 0022)

The writer reaches public keyless RPCs only through the Compose `erpc` service on the internal `kargain` network (no host publish).

| Fact | Owner |
|------|--------|
| Writer URL + getLogs window | [`lib/architecture/erpc-writer-transport.ts`](../../lib/architecture/erpc-writer-transport.ts) |
| Upstream table, floors, protected start-window bounds, budgets, cache | [`lib/architecture/erpc-upstream-config.ts`](../../lib/architecture/erpc-upstream-config.ts) · entry [`scripts/erpc/config/production.ts`](../../scripts/erpc/config/production.ts) |
| Image pin | [`lib/architecture/erpc-pin.ts`](../../lib/architecture/erpc-pin.ts) |
| Mounts | [`lib/architecture/erpc-config-mounts.ts`](../../lib/architecture/erpc-config-mounts.ts) (`ERPC_PRODUCTION_CONFIG_MOUNT_PATHS`) |
| Configuration identity (deploy recreate) | [`lib/architecture/erpc-config-identity.ts`](../../lib/architecture/erpc-config-identity.ts) |

**Admit an upstream:** edit the production table, run `pnpm erpc:upstream-probe`. Null / empty-for-missing history is never admitted. A provider change does **not** change the indexing identity.

**Read eRPC health** (from a client that can reach the internal network, e.g. the ponder container):

```bash
docker compose exec ponder wget -qO- http://erpc:4000/healthcheck
docker compose exec ponder wget -qO- "http://erpc:4000/healthcheck?eval=any:initializedUpstreams"
# Prometheus metrics (internal only — Compose does not publish 4001):
docker compose exec ponder wget -qO- http://erpc:4001/metrics | head
```

The pinned eRPC image is distroless (no in-container HTTP client); Compose starts `ponder` after `erpc` with `depends_on: service_started`. The **deploy** owns reconcile/recreate/health for `erpc` (ADR 0016 §h / ADR 0022 §h / #138): on every deploy **and** rollback, before writer preflight (or the rollback switch), it runs `compose up -d --no-build erpc` when the configuration identity matches (Compose applies service-definition drift and restarts a stopped container), or `--force-recreate` when the identity differs; observation is **running** state; then it waits until every commercial `GET /main/evm/<chainId>/healthcheck` returns 200, and prints `deploy_evidence erpc=<digest> action=…`. A writer `outcome=unchanged` never skips that step.

**Cutover (ordered — do not reverse steps 2 and 3):**

1. **Back up** the server `.env` (needed for rollback with the previous writer tag).
2. **Remove** the four commercial RPC/range lines from `.env` (the running writer does not re-read env until recreate):

   ```bash
   # Delete these lines — commercial transport is no longer env-owned:
   PONDER_RPC_URLS_84532=...
   PONDER_GETLOGS_BLOCK_RANGE_84532=...
   PONDER_RPC_URLS_11155111=...
   PONDER_GETLOGS_BLOCK_RANGE_11155111=...
   ```

   Leftovers are refused by deploy preflight (`reason=removed_env_key`).
3. **Merge / deploy** so the writer is recreated through Compose `erpc`. Wiring `erpc-writer-transport` into `ponder-env` is an indexing-identity change: the deploy switches schema once and backfills (ADR 0016).
4. **Verify tip:** `/status` vs a public tip; `/ready` returns 200.
5. **Rollback:** previous writer tag (ADR 0016) **together with** the `.env` backup from step 1 — never one without the other.

### History archive publication (ADR 0023)

The history archive holds what the public endpoints no longer serve: raw node logs and full blocks from each indexed address's own start up to the chain's cut, and the two store dumps (`kargain_svm_raw`, `kargain_metadata`). The committed manifest is the trust anchor; release assets are only bytes checked against it. The cut follows the addresses indexed now. A contract that left the registry keeps its segments; they no longer bound the cut.

| Fact | Owner |
|------|--------|
| Manifest records, cut per chain | [`lib/history-archive/manifest.ts`](../../lib/history-archive/manifest.ts) · rules [`scripts/history-archive/manifest-check.ts`](../../scripts/history-archive/manifest-check.ts) |
| Segment format (one loader) | [`scripts/history-archive/segment-format.ts`](../../scripts/history-archive/segment-format.ts) |
| Served set, atomic switch | [`scripts/history-archive/served-set.ts`](../../scripts/history-archive/served-set.ts) |
| Archive server | [`scripts/history-archive/server.ts`](../../scripts/history-archive/server.ts) |
| Published store columns, export, dump restore | [`scripts/history-archive/dump-format.ts`](../../scripts/history-archive/dump-format.ts) · [`export-snapshot.ts`](../../scripts/history-archive/export-snapshot.ts) · [`dump-restore.ts`](../../scripts/history-archive/dump-restore.ts) |

**Publish (maintainer only).**

1. Export, read-only, in the deploy tooling service:

   ```bash
   docker compose --profile deploy run --rm -T ponder-deploy \
     node --import tsx scripts/history-archive/export.ts > export.ndjson
   ```

   The export fails on any table or column ADR 0023 §l does not list, and on a URL in an `ingest_refusal.detail`. It skips the retired `kargain_svm_raw.metadata_snapshot` by name and says so on standard error.
2. Build and check without publishing, with a seed endpoint for each chain whose primaries do not reach its start (the seed is never written into the repository):

   ```bash
   pnpm history-archive:build --out <dir outside the repository> \
     --seed <chainId>=<endpoint> --export export.ndjson
   ```

   The build measures each primary's floor in the run, reads below the lowest floor from the seed, and reads each block range of a chain at most once. The first segment of a chain begins at the chain start. A source is scanned only when repeated requests answer an array for a held block and a JSON-RPC error for a block 10 000 past the highest latest seen. That distance is past the latest spreads of 62 blocks on the Base seed, 20 on publicnode, and 1 on sentio. The unheld block is asked 16 times; one array refuses the source. If one node in four answers an array, the chance that all 16 answers are refusals is `(3/4)^16`, about 1%. A window has one retry bound: any failed or missing answer is asked again, and a log outside the request or a removed log fails at once. It writes the segments, the two dumps and `manifest.json` into `--out`, prints a summary, and exits non-zero when the seed check or the manifest check has a defect. Without `--export` the summary reports the dumps and the seed check as not checked. A rerun with the same `--out` continues from the last proven window and prints that progress. Progress belongs to a chain, an address set, a start and an end block; another admitted source or a moved floor does not discard a proven window. A continued run reuses the recorded end block of the whole build.
3. Restore drill on an empty local database from the build output: `pnpm history-archive:restore-dumps --manifest <dir>/manifest.json --assets-dir <dir>`.
4. Publish the drilled output. This command reads `--out` and `--export`, checks the digests, the registry, the committed manifest and the seed, and uploads those same bytes. It does not scan. A publication that stops half way is repeated from the same `--out`.

   ```bash
   pnpm history-archive:build --out <dir outside the repository> \
     --export export.ndjson --publish
   ```

   It uploads the assets to a release that is never marked latest, downloads each asset back and compares its digest, then opens a pull request that changes only the manifest literal. Nothing is served until that pull request is merged.

**Restore on a server.** `pnpm history-archive:restore --store <dir>` downloads the assets the committed manifest names, verifies each with the loader, writes the new set beside the old one and switches the `current` link in one rename. A failed restore leaves the previous set served. `pnpm history-archive:serve --store <dir> --port <port>` serves only the verified set and refuses everything else with `requested data is not available`; `GET /health` returns the manifest digest, the cuts and the served and refused request counts.

**Dump restore** runs before `svm-ingest` and `metadata-capture` start: `pnpm history-archive:restore-dumps` (database from `DATABASE_URL`). Both dumps are verified before any write. A store that already holds rows is never changed and is reported as `kept`.

### Start blocks and addresses

Start blocks and addresses come from `COMMERCIAL_ACTIVE` in git only. They decide which rows exist, so they change through a reviewed registry change, never through a server edit. The server `.env` sets **no** start-block key, **no** `PONDER_*_ADDRESS` key and **no** `DATABASE_SCHEMA`; the deploy preflight refuses each by key (`reason=removed_env_key key=<KEY>`, `reason=database_schema_override`, `reason=local_mode_set key=<KEY>`) before any mutation.

### Deploy model (ADR 0016)

**Identities** — one owner, [`scripts/lib/ponder-executable-fingerprint.ts`](../../scripts/lib/ponder-executable-fingerprint.ts), one graph walk over the image's tree:

| Identity | Files | Decides |
|----------|-------|---------|
| **Indexing** | closure of `ponder.config.ts`, `ponder.schema.ts` and the indexing glob, plus `Dockerfile.ponder`, `pnpm-lock.yaml`, `package.json` runtime slice | The schema: `k_` + first 40 hex |
| **Executable** | indexing set plus the `src/api/index.ts` closure and `docker-compose.yml` | Whether the writer restarts |

Every `process.env` read in the indexing closure is classified `database`, `transport` or `local` by [`scripts/lib/ponder-indexing-env-census.ts`](../../scripts/lib/ponder-indexing-env-census.ts); none can change rows on a commercial chain. Neither identity is Ponder's `build_id`; the evidence prints `build_id` as read from the schema's `_ponder_meta`.

**Images and state:**

- Base image `kargain-ponder:deploy`, built from `git archive <DEPLOY_SHA>` (untracked files never reach it).
- Writer image `kargain-ponder:<commit>` = base + `ENV DATABASE_SCHEMA=<schema>`. The `ponder` service runs `kargain-ponder:writer`; re-pointing that tag is the only switch.
- `.ponder-deploy/state.json` = `{current, previous, switching}`. A disagreeing observation, an unreadable file or an unknown field refuses with `deploy_state_invalid: <detail>` and changes nothing.
- Tooling runs in the one-off Compose service `ponder-deploy` (profile `deploy`); the host runs only `git`, `flock` and `docker`.

**Deploy** (every push to `master`, or dispatch with `operation: deploy`):

1. Build the base image; compute both identities; validate the state.
2. Ensure Compose `erpc` (configuration identity + `/healthcheck` for every commercial network). Writer unchanged does **not** skip this.
3. Executable identity equals `current` → `outcome=unchanged`, writer does not restart; retention runs.
4. Otherwise preflight (eRPC start-block probe, chain block-time check, refused keys), derive the writer image, switch: write `switching`, retag, `up -d --no-build --force-recreate ponder`, require any `/ready` answer within 90s.
   - Answered → commit the state, run retention, wait up to 600s for `/ready` 200 (`switch=ready` or `switch=catching_up`).
   - Not answered → `ponder_did_not_become_ready`; the tag returns to `current` (`outcome=returned`, exit 1). The failed commit's schema is left empty or partial and is dropped by retention.

**Rollback** — dispatch Deploy Ponder with `operation: rollback`. It switches to `previous` without a preflight; that schema was written by its own identity, so the start is a crash recovery. After it, `previous` is the ref rolled back from. The next push to `master` ships `master` again. Refusals: `deploy_rollback_failed: no_previous` · `deploy_rollback_failed: previous_image_missing`.

**Retention** (after every commit, return and unchanged run): drop every schema named `k_<40 hex>` or `kargain` that is not `current`'s or `previous`'s; remove every `kargain-ponder` tag except `current`, `previous`, `writer` and `deploy`; label-scoped dangling prune plus `docker builder prune -f --filter until=72h`. `public`, `ponder_sync`, `ponder_rpc_cache_1`, `kargain_svm_raw` and `kargain_svm_projection` are never selected. `ponder db prune` is not used.

**Interrupted runs** resume on the next run: a set `switching` is repeated before the run's own operation (`deploy_evidence resolved=committed` when it commits). A failed return prints `deploy_return_failed` and leaves `switching` set for the next run.

**First run** (the merge of ADR 0016): with no `state.json` and the old fingerprints file present, the run adopts the running writer on schema `kargain` as the legacy ref (`adopted=legacy schema=kargain`), then, in the same run, deploys the commit and switches to `k_<indexing>`. `kargain` is the first `previous` and is dropped by retention at the next switch of any kind. Do not run a manual `docker compose up` while that first ADR 0016 deploy is in progress. If the job prints `first_run_schema_not_legacy`, stop and report; do not edit `.ponder-deploy/` or image tags.

**Evidence** (ADR 0016 §k): the first line is `deploy_evidence operation=<deploy|rollback>`; a switch prints `outcome=recreated`, `commit=`, `schema=`, `indexing=`, `executable=`, `build_id=`, `node=`, `ready=ponder status=`, then `switch=`. A green job proves the writer answered; `switch=ready` proves catch-up.

**Server preconditions:** remove every commercial start-block key and every `PONDER_*_ADDRESS` key from `/opt/kargain/.env`, and set no `DATABASE_SCHEMA`.

**Restart without code/image change** (non-identity `.env` edit): `docker compose up -d --no-build --force-recreate ponder` — the writer tag and its schema are unchanged. Upstream table edits require recreating `erpc` (and usually `ponder`) from the reviewed commit.

---

## When the schema switches

| Change | Deploy result |
|--------|---------------|
| `ponder.schema.ts`, handlers under `src/` (indexing glob), code they reach under `lib/` | New schema, backfill |
| Storage read gateways: `lib/storage/ar-gateway.ts`, `lib/storage/storage-service-rows.ts` (reached by the metadata fetch in `src/index.ts`; [ADR 0017](../adr/0017-storage-arweave-turbo.md)) | New schema, backfill; metadata is fetched again through the row gateway |
| `COMMERCIAL_ACTIVE` addresses or start blocks (Nuclear redeploy, new contract) | New schema, backfill (uncached when the start block moves earlier) |
| `Dockerfile.ponder`, `pnpm-lock.yaml`, `package.json` runtime slice, `patches/` | New schema, backfill (cached) |
| `src/api/**` reached only from `src/api/index.ts`, `docker-compose.yml` | Restart in place, same schema |
| eRPC upstream table / writer-transport ranges (git) | Upstream-only: recreate `erpc` (+ `ponder` if needed), same schema; writer-transport: indexing identity change |
| `package.json` `scripts.test:*`, frontend, contracts-only, `svm-ingest/**` | `outcome=unchanged` or no Ponder run |

The maintainer schedules changes that need an uncached backfill (a new chain, an earlier start block). While a new schema fills, the app reads it and lists are briefly incomplete; `/ready` is 503 until caught up.

Examples that **do not** restart Ponder:

- **`svm-ingest/**` / `Dockerfile.svm-ingest` only** — separate compose service; CI [`.github/workflows/deploy-svm-ingest.yml`](../../.github/workflows/deploy-svm-ingest.yml) runs `docker compose build svm-ingest && docker compose up -d --force-recreate svm-ingest` and **never** builds or restarts Ponder. [`.github/workflows/deploy-ponder.yml`](../../.github/workflows/deploy-ponder.yml) must **not** list `svm-ingest/**` or `Dockerfile.svm-ingest` (they are not Ponder inputs). Files under `lib/svm/` that the executable graph reaches **are** Ponder inputs and match that workflow's `paths`; the executable identity, not the path list, decides whether the run restarts the writer.
- **VPS deploys wait on trunk CI.** Both deploy workflows `needs: gates` ([`ci.yml`](../../.github/workflows/ci.yml): required aggregator over always-on + path-filtered toolchain jobs). Full live-manifest match (`commercial-active-manifest-policy`) stays on the deploy machine via `pnpm test:verify`; CI runs the derived partition without that suite.
- Frontend-only, Basescan verify, shell / nav / filter UI, notifications / watchlist frontend changes.

---

## Prerequisites

- SSH access to the VPS with the repo and `docker-compose.yml`
- **`git pull`** so Ponder uses committed `COMMERCIAL_ACTIVE` (84532 + 11155111) from `lib/web3/commercial-active.ts`
- Compose `erpc` healthy on the internal network; admit upstreams with `pnpm erpc:upstream-probe`
- No `PONDER_RPC_URLS_*` / `PONDER_GETLOGS_BLOCK_RANGE_*`, no start-block key, no `PONDER_*_ADDRESS` key and no `DATABASE_SCHEMA` in `.env` (the preflight refuses removed/local keys)

---

## Docker disk hygiene

The July 2026 VPS disk incident came from accumulated unused `ponder` images after repeated builds, not from Postgres data or the relay LMDB. Keep Docker cleanup attached to the deploy flow instead of relying on ad hoc recovery.

### Repo-managed controls

- `docker-compose.yml` uses the Docker `local` logging driver with capped rotation for `postgres`, `ponder`, `cloudflared`, and `strfry`.
- Ponder deploy retention removes `kargain-ponder` tags outside the state, prunes dangling images labelled for that repository, and runs `docker builder prune -f --filter until=72h` (ADR 0016 §j).

### Host-level Docker defaults (manual VPS step)

Configure `/etc/docker/daemon.json` so new containers inherit sane defaults and BuildKit garbage-collects old cache. Merge with any existing daemon settings rather than replacing unrelated keys.

```json
{
  "log-driver": "local",
  "log-opts": {
    "max-size": "20m",
    "max-file": "5"
  },
  "builder": {
    "gc": {
      "enabled": true,
      "defaultKeepStorage": "2GB",
      "policy": [
        {
          "all": true,
          "keepStorage": "5GB"
        }
      ]
    }
  }
}
```

After editing `daemon.json`:

```bash
sudo systemctl restart docker
cd /opt/kargain
docker compose up -d --force-recreate postgres ponder cloudflared strfry
```

### Safe inspection and cleanup

```bash
df -h /
docker system df
docker image prune -f
docker builder prune -f --filter until=72h
```

- `docker image prune -f` removes dangling images only.
- `docker builder prune -f --filter until=72h` trims stale build cache while keeping very recent cache hot.
- Do **not** automate `docker volume prune` or `docker system prune --volumes` on this stack; named volumes hold Postgres and relay state.

### Periodic host automation

Docker does not ship a built-in timer for pruning unused images. Prefer a `systemd` timer on the VPS over cron, for example a weekly service that runs:

```bash
/usr/bin/docker image prune -af --filter until=168h
/usr/bin/docker builder prune -af --filter until=168h
```

After enabling the timer:

```bash
systemctl list-timers | grep docker-prune
```

---

## Steps (production VPS)

Every Ponder deploy, schema change and rollback goes through the Deploy Ponder workflow; there is no manual build, drop or start-block step.

### 1. Deploy or roll back

- **Deploy:** push to `master` (path-filtered), or dispatch Deploy Ponder with `operation: deploy`.
- **Rollback:** dispatch Deploy Ponder with `operation: rollback`.

The job runs `gates`, takes the server lock, checks out the pinned SHA and execs `scripts/ponder-deploy.sh <operation> kargain kargain-ponder`. Read its `deploy_evidence` lines.

### 2. Verify stack and environment

```bash
pnpm ponder:config
```

Reports each commercial stack from the registry, then for every commercial chain (the same set `buildPonderRuntime` uses, localhost excluded) that eRPC transport is owned (getLogs window) — or a refusal as `code` and `envKey`. It prints no RPC URL.

Contract addresses and start blocks resolve **per chain** from **`COMMERCIAL_ACTIVE[chainId]`** in [`lib/web3/commercial-active.ts`](../../lib/web3/commercial-active.ts) (SPEC §I.12.12). After a Nuclear redeploy, update `COMMERCIAL_ACTIVE` + SPEC I.9.x in git; the deploy of that commit switches schema.

**VPS `.env` — infrastructure only** (commercial RPC is not in `.env`):

```bash
DATABASE_URL=...                    # Postgres for Ponder
# Do not set PONDER_RPC_URLS_* or PONDER_GETLOGS_BLOCK_RANGE_*
```

### 3. Wait for sync

```bash
docker compose exec ponder printenv DATABASE_SCHEMA
cat .ponder-deploy/state.json
docker inspect kargain-ponder-1 --format '{{json .HostConfig.LogConfig}}'
```

**Progress facts live on readiness surfaces — not on container logs.**

| Surface | Question it answers | Green means | Does **not** claim |
|---------|---------------------|-------------|-------------------|
| Ponder reserved `GET /ready` | Sync / catch-up for the Ponder process | HTTP 200 when caught up (503 during backfill) | That the custom EVM+SVM UNION read path can execute |
| Ponder reserved `GET /status` | Tip / lag vs RPC | Tip near public RPC | Read-path UNION executability |
| `GET /read-path-ready` | Schema shape + UNION probes (`readPathRequiredRelations()` on the writer's schema / `READ_PATH_PROBE_NAMES`) | Relations present and empty-arm probes run | Tip catch-up; bootstrap progress |
| svm-ingest `GET /ready` (:42100) | Bootstrap / incident / lag (`bootstrapState`, `incident`, `lagSlots`, `lastContiguousSlot`) | Caught up with no incident | That Ponder EVM indexing is live |
| Deploy probe (CI) | `answered`: the writer answered `/ready` within 90s; then `ready200`: 200 within 600s | `switch=ready status=200` | `switch=catching_up` is a green job that has not caught up |

```bash
# Wait for Ponder catch-up (not logs):
curl -si http://127.0.0.1:42069/ready | head -5    # expect 200 when caught up
curl -si http://127.0.0.1:42069/status | head -20
curl -s http://127.0.0.1:42069/read-path-ready | python3 -m json.tool
# svm-ingest progress (bootstrap / bootstrap_range_not_enumerated / lag):
curl -s http://127.0.0.1:42100/ready | python3 -m json.tool
```

`docker compose logs ponder` remains available for incident debug (MigrationError, RPC WARN). It is **not** the acceptance path for “are we caught up?”

### 4. Smoke checks

```bash
curl -si https://ponder.kargain.com/ready | head -5    # expect HTTP/2 200 when caught up (503 during backfill)
curl -s https://ponder.kargain.com/read-path-ready | python3 -m json.tool
curl -si https://ponder.kargain.com/status | head -20
curl -s https://ponder.kargain.com/passports | jq '.total'
curl -s https://ponder.kargain.com/consignments | jq '.total'   # 0 until first Nuclear #7 consignment opens (post-Merge reindex)
curl -s https://ponder.kargain.com/commerce-payment-tokens | jq '.total'   # expect 4 after Nuclear #7 reindex (USDC × 2 modes × 2 chains)
curl -s https://ponder.kargain.com/accounts/0x0000000000000000000000000000000000000001/obligations | jq 'keys'
curl -s https://ponder.kargain.com/notifications/0x0000000000000000000000000000000000000001 | jq '.total // .items | length'
curl -s https://ponder.kargain.com/challenges | jq '.total'
curl -s https://ponder.kargain.com/passports/<tokenId> | jq '.status, .disputeDeposit'
curl -s 'https://ponder.kargain.com/agents/0x0000000000000000000000000000000000000001/mandates?active=false' | jq '.total, .page, .limit'
```

**Browse Phase 1 filter divergence (B1) — run after a schema switch to prove filters are live:**

```bash
# Unfiltered active page vs a filter that must empty the set (bodies + total must differ).
curl -s 'https://ponder.kargain.com/consignments?limit=50&active=true' | jq '{total, statusCounts, n:(.consignments|length)}'
curl -s 'https://ponder.kargain.com/consignments?limit=50&active=true&make=Honda' | jq '{total, statusCounts, n:(.consignments|length)}'
# Expect: Honda total = 0 when no Honda lots; total and body must not match unfiltered when the set empties.
# Case-insensitive make (lower() index predicate):
curl -s 'https://ponder.kargain.com/consignments?limit=50&active=true&make=Test' | jq .total
curl -s 'https://ponder.kargain.com/consignments?limit=50&active=true&make=test' | jq .total   # must equal the previous
# CSV fuel predicate:
curl -s 'https://ponder.kargain.com/consignments?limit=50&active=true&fuelType=Petrol' | jq .total
```

**Tip check:** compare `/status` block numbers to public RPC `eth_blockNumber` for 84532 and 11155111 — lag ≤ ~5 blocks is live.

**EXPLAIN ANALYZE (optional, VPS Postgres only):** confirm planner uses `lower(make)` / `lower(fuel_type)` expression indexes on filtered browse. Not available from the public HTTP API — run on the indexer DB host after a schema switch. With one live lot the plan is not diagnostic; revisit when `consignment` volume grows (see MIGRATION-V2). Does **not** block Phase 2 HTTP cache headers.

Replace `<tokenId>` with a known minted passport. `/health` is Ponder’s reserved liveness route (empty body is normal); use `/ready` and `/status` for sync state, and `GET /read-path-ready` for the custom read-path check that names missing relations. The examples use `python3 -m json.tool` because it is present on the VPS without requiring `jq`. Custom app routes are listed in [indexer/README.md](./README.md#http-api).

### 4.0 App ↔ indexer shipping (normative, keep light)

Monorepo reality: **one `git push` to `master` deploys the Next app on Vercel automatically.** The Ponder indexer is a **separate** VPS process (this runbook). There is **no** separate “app deploy” step after a Ponder deploy.

**Default practice (do this; do not invent heavier orchestration):**

1. Push schema/index/handler changes to `master` as usual (Vercel ships the app).
2. The Deploy Ponder run of that push switches schema; watch its `switch=` line.
3. Smoke `/ready` + `/read-path-ready` + `/status` (tip) + **B1** above. Until `/read-path-ready` and B1 pass, treat the read path as unproven — during the window the UI may send browse params the old indexer ignores (**fail-open**: wider unfiltered results, not corrupt money/custody), or the indexer may be caught up while the unioned projection path is unreadable.
4. Do **not** build staging-branch / Ignore-Build / two-commit / “indexer-before-push” rituals unless a change fails closed on money, custody, or auth, or the ignore-window becomes hours of user-visible lies.

### 4.1 Browse Phase 1 cutover proof (August 14, 2026)

Recorded against [ponder.kargain.com](https://ponder.kargain.com) after the Phase 1 index reindex (~12:19 UTC):

| Check | Result |
|-------|--------|
| `GET /ready` | **HTTP 200** |
| `GET /status` tip | baseSepolia **45470826** (RPC lag **5**); ethereumSepolia **11487147** (RPC lag **0**) — both at tip |
| payment-tokens | `total: 4` |
| passports | `total: 6` |
| B1 unfiltered `active=true` | `total: 1`, `statusCounts.UNVERIFIED: 1` |
| B1 `make=Honda` | `total: 0`, empty `statusCounts`, **body ≠ unfiltered** |
| B1 `make=Test` / `make=test` | both `total: 1` (CI via `lower(make)`) |
| B1 `fuelType=Other` / `Petrol` | `1` / `0` |
| B1 `status=UNVERIFIED` / `VERIFIED` | `1` / `0` |
| EXPLAIN ANALYZE | **Not run** from agent host (no indexer DB access); optional residual on VPS |
| App | **Live** on Vercel from `master` push `cbe07d2` (automatic; not a second ops step) |

### 4.2 Cloudflare Cache Rules (Phase 2 — maintainer; not agent-run)

Ponder JSON paths are **not** in Cloudflare’s default cacheable extensions, so without Cache Rules you will keep seeing `CF-Cache-Status: DYNAMIC` even after origin sends `Cache-Control`. Origin headers alone are insufficient; rules make the path **eligible**, then origin `Cache-Control` / Edge TTL govern storage.

**Prerequisite:** indexer image with Phase 2 middleware deployed (origin returns `Cache-Control` + `ETag` on custom Hono routes). Do **not** put Cache Rules on Ponder reserved `/health`, `/ready`, `/status`.

#### Normative: partial Cloudflare enable (stable)

There is **no** Cloudflare purge on the user-tx path. With `s-maxage=0` on `catalog` / `entity` / `account`, Cloudflare does not store those responses. The only edge-cached class is `config` (Timelock-paced; action gates read chain). User-transaction freshness is **Next Data Cache** only: tagged `"use cache"` + `syncReads` → `updateTag` (see REFERENCE T3/T4). Do **not** add CF purge from `syncReads` — it would clean nothing the signal dirties.

**Enable now (only these two rules):**

| Order | Rule name | Matching | Then |
|------|-----------|----------|------|
| 1 | `ponder-ephemeral-bypass` | URI Path starts with `/verifiers/slug-available` | Bypass cache (Eligible for cache: **No**) |
| 2 | `ponder-config` | URI Path is `/commerce-modes` OR `/commerce-payment-tokens` OR `/commerce-currency-feeds` | Eligible for cache: **Yes**; Edge TTL: Use cache-control header if present, fallback **300s** |

**Do not create** a catch-all “cache all of `ponder.kargain.com`” rule. Do **not** raise shared TTL on `catalog` / `entity` / `account` without a separate Timelock/ops design — Phase 3 does **not** unlock CF projection TTL.

**Why `config` is safe:** Timelock-paced; money/pause action gates read chain (e.g. `use-commerce-mode-paused` → `paused()`, not indexer).

Origin class → `Cache-Control` (middleware):

| Class | Paths (summary) | Origin `Cache-Control` | CF rule now? |
|-------|-----------------|------------------------|--------------|
| `config` | `/commerce-modes`, `/commerce-payment-tokens`, `/commerce-currency-feeds` | `public, max-age=30, s-maxage=300, stale-while-revalidate=60` | **Yes** (rule 2) |
| `ephemeral` | `/verifiers/slug-available/:slug` | `private, no-store` | **Yes** (rule 1 bypass) |
| `catalog` | browse/lists | `public, max-age=0, s-maxage=0, must-revalidate` | **No** |
| `entity` | by-id / by-token / batch / … | `public, max-age=0, s-maxage=0, must-revalidate` | **No** |
| `account` | notifications / claims / obligations | `public, max-age=0, s-maxage=0, must-revalidate` | **No** |

`catalog` / `entity` / `account` still emit weak `ETag`; conditional `If-None-Match` → **304** saves body bytes without storing a stale shared HIT as fresh.

**Prove `config` eligibility / HIT** (after VPS redeploy + rules 1–2):

```bash
# Warm
curl -sSI 'https://ponder.kargain.com/commerce-modes?limit=1' | tr -d '\r' | grep -iE '^(HTTP/|cf-cache-status|cache-control|etag|age):'
# Second request — expect CF-Cache-Status: HIT (or REVALIDATED / EXPIRED after TTL), not DYNAMIC
curl -sSI 'https://ponder.kargain.com/commerce-modes?limit=1' | tr -d '\r' | grep -iE '^(HTTP/|cf-cache-status|cache-control|etag|age):'

# Catalog must stay uncached at edge (DYNAMIC — not a warm HIT of an old list)
curl -sSI 'https://ponder.kargain.com/consignments?limit=1' | tr -d '\r' | grep -iE '^(HTTP/|cf-cache-status|cache-control|etag):'
```

**Notes:** Push to `master` deploys the Next app only; redeploy the **VPS ponder container** for middleware headers. App projection cache is Next Data Cache (T3), not Cloudflare.

---

## Local dev (31337)

```bash
PONDER_ENABLE_LOCAL=1 PONDER_START_BLOCK_31337=0 pnpm ponder:dev
```

After a schema change, delete the local PGlite directory (`.ponder/pglite`, or `PONDER_PGLITE_DIR`) or your local Postgres database, then restart from block `0`. Production schemas are never dropped by hand.

Local agent auction lifecycle (chain + Ponder phase polls) is covered by `./scripts/e2e-local.sh`.

---

## Troubleshooting

| Symptom | Action |
|---------|--------|
| `eth_getLogs` window rejected / rate limits through eRPC | Run `pnpm erpc:upstream-probe`; check eRPC `/healthcheck`; adjust upstream table / floors in git (ADR 0022) |
| Upstream `history_pruned` / `budget_exhausted` / `unreachable` / `window_rejected` / `silent_prune` / `rate_limited` | Edit [`erpc-upstream-config.ts`](../../lib/architecture/erpc-upstream-config.ts); re-admit with `pnpm erpc:upstream-probe`; deploy recreates `erpc` from the configuration identity (#138). From the eRPC cause tree: `budget_exhausted` = any asked upstream hit a budget rule; `history_pruned` = every asked upstream answered missing/below-floor; `unreachable` = a history peer failed on transport (not missing history). ADR 0013 `rate_limited` = tip contention without budget causes (does not refuse) |
| `Unable to find available JSON-RPC provider` | eRPC has no healthy upstream for that request; check `docker compose logs erpc` and `/healthcheck` |
| `Cannot read properties of undefined (reading 'id')` in handlers | Ensure image has `context.chain.id` indexing (not `event.chain`) — pull + rebuild |
| `MigrationError` / "different Ponder app" | The schema was written by another identity — a defect of ADR 0016 §a (a server env key or untracked file changed `build_id`). Do not drop the schema; check the preflight refusals and `deploy_evidence` lines, then roll back by dispatch |
| `deploy_state_invalid: <detail>` | Nothing changed. Compare `.ponder-deploy/state.json` with `docker inspect` of `kargain-ponder:writer` and the container; restore the observed state, then re-run |
| `deploy_return_failed` | `switching` stays set; the next run repeats the return. Inspect `docker compose logs ponder` first |
| Slow / stalled Base backfill | Confirm protected history upstreams are admitted and budgets are not spent; tip stays on primaries (ADR 0022 §d) |
| Empty document fields / `vinCheck: unknown` | Capture has not stored the URI yet (or sandbox retention purged it). Check `GET /metadata-status` and capture `/ready`; indexing does not fetch metadata |
| API shows v1 `passport id 0` after v2 deploy | Confirm `pnpm ponder:config` → v2 karPassport and that `COMMERCIAL_ACTIVE` on the deployed commit names it |
| API 404 for passport | Token minted on deprecated pre-v1.1 contract — not in current index |
| Env change ignored | Use `docker compose up -d --no-build --force-recreate ponder` (not `restart` alone) after editing `.env` |

---

## Related files

| File | Purpose |
|------|---------|
| `scripts/ponder-deploy.sh` | Host side of the Ponder deploy (git, docker); run by the Deploy Ponder workflow |
| `scripts/ponder-deploy-step.ts` | Tooling side (in `ponder-deploy`): state, switch, retention, probes |
| `scripts/lib/ponder-deploy-switch.ts` | Deploy, rollback, resumption and first run (ADR 0016 §f–§k) |
| `scripts/lib/ponder-deploy-retention.ts` | Schema and image retention (owned names only) |
| `scripts/ponder-config.ts` | Read-only stack diagnostic (`pnpm ponder:config`) |
| `scripts/erpc-upstream-probe.ts` | CLI: admit the production eRPC upstream table (`pnpm erpc:upstream-probe`) |
| `scripts/lib/ponder-rpc-probe.ts` | Sole owner of RPC capability verdicts |
| `scripts/lib/resolve-sepolia-stack.ts` | `resolveCommercialStack`: `COMMERCIAL_ACTIVE` only |
| `Dockerfile.ponder` | Copy `patches/` before `pnpm install` (Docker build on VPS) |
| `Dockerfile.svm-ingest` | Image for `svm-ingest` and `metadata-capture` |
| `metadata-capture/main.ts` | Capture service entry (ADR 0020) |
| `lib/metadata-capture/` | Schema, proof, pending URIs, pass writer, HTTP status |
| `scripts/lib/ponder-env.ts` | Dual-chain RPC lists, getLogs windows, registry start blocks, local mode |
| `scripts/verify.ts` | Basescan verify active Sepolia stack |
| `scripts/deploy.ts` | Nuclear commercial deploy (84532 / 11155111) |
| `lib/web3/commercial-active.ts` | **Committed** per-chain stacks — the only commercial address and start-block source |
| `deployments/<chainId>.json` | Deploy artifact; compared with the registry by deploy-machine asserts; never read by the indexer for commercial chains |
| [contracts/SPEC.md Part I.9.1](../contracts/SPEC.md#i91-active-deployment-base-sepolia-84532) | **Active** Base Sepolia addresses |
| [contracts/SPEC.md Part I.9.2](../contracts/SPEC.md#i92-active-deployment-ethereum-sepolia-11155111) | **Active** Ethereum Sepolia addresses |
| [contracts/SPEC.md Part II.4](../contracts/SPEC.md#ii4-historical-deployment-base-sepolia-84532) | **Historical** v1.x Sepolia addresses |
| [MIGRATION-V2.md](./MIGRATION-V2.md) | v2 handler reference + FX extension |
| [ops/deploys/nuclear-7.md](../ops/deploys/nuclear-7.md) | Nuclear #7 deploy / S9-A wire-before-Merge + reindex |
| [ops/deploys/nuclear-4.md](../ops/deploys/nuclear-4.md) | Historical Nuclear #4 (denylisted; superseded by N7) |
| [ops/deploys/archive/84532-v2.md](../ops/deploys/archive/84532-v2.md) | Historical June 2026 generation v2 |
