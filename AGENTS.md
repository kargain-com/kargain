# Kargain — contributor rules

## Project

Decentralized peer-to-peer marketplace for used vehicles. Multi-VM (EVM + SVM): active commercial networks are read only from [`lib/web3/commercial-active.ts`](lib/web3/commercial-active.ts) — never listed by hand. Commercial mainnet remains gated behind [SPEC §7.6](docs/contracts/SPEC.md#76-layerzero-security-configuration-normative) Phase 2 and [§7.7](docs/contracts/SPEC.md#77-messaging-fee-payer-normative).

## How work flows

One issue → one branch → one PR. The brief is the issue body plus its comments. If the brief conflicts with the code or a merged ADR, stop and report before writing code. While working on an issue, a contributor does not create, edit, close, label or comment on any issue. Follow-up work goes under **Found outside scope** in the PR; the engineering rules say how a defect in or outside the brief is handled. An ADR describes follow-up work by content; it cites an issue number only if the maintainer has filed that issue. Answers to a review go in the PR. Branch `<N>-<short-slug>` from a fresh `master`. Never delete, move, or overwrite untracked or gitignored files. For the [pause classes](#pause-classes-adr-first) below, follow that section. A change to a Dockerfile, runtime dependencies, service start-up, or environment ships with a local Docker run of the service and its output in the PR. **Evidence** (PR section) holds what CI does not produce: measurements and red/green output named in the issue's Acceptance, the local Docker run when required, and gates that are not yet in CI — each command run on the PR head with the tail of its output, in the description; do not paste CI job results. A script, Compose file, or test that exists only to produce that output is not committed. `pnpm gates:pr` is green on the head before every push. Nobody pushes to `master`; only the maintainer merges, deploys, and runs on-chain operations. Never read, print, or commit `.env*` files (except `.env.example`) or keypairs. The report is the PR URL and head SHA; CI is read at review.

## Before any decision — three questions

1. Which invariant is protected (trust, custody, money flow, identity, multi-VM)?
2. Where is the canonical source of truth?
3. What breaks on the second VM or at 10×?

If code or docs do not answer, ask one question — do not guess.

Search earlier decisions before proposing work: [`docs/adr/earlier-decisions.md`](docs/adr/earlier-decisions.md), the ADR index, SPEC (including Accepted risks and Named divergences), design-spec, KIP-1, and open and closed issues. Every issue and ADR has a line **Decided earlier**: the decision, its source and its date, or **none found** with the places searched. Finding no ADR does not mean there is no decision. A decision is reopened only with a new fact.

## Pause classes (ADR first)

Stop and file an ADR before changing:

- Smart contracts and SVM programs
- Ponder schema or SVM projection, or anything that needs a reindex
- Money flow, escrow, agent commission, external payment, auction settlement
- Verification reset and dispute outcome
- Bridge / LayerZero / cross-chain custody
- Commercial network registry, deploys, program upgrades, capacity extension
- Auth, sessions, Nostr keys, denylist / resolver

**Full path.** After the ADR, the verification harness lands in its own PR, proven on reference and planted cases. The implementation PR binds the real code to the merged harness and does not weaken it. The ADR is its own PR; the maintainer's merge of that PR accepts it.

**Short path.** A rule of the SVM projection that changes no table or column and needs no Ponder reindex may take this path when the change touches no other pause class: no contract, program, money flow, verification, bridge, network registry, deploy, auth, or key. The ADR is written in the same pull request as the code. There is no separate harness pull request. The issue names the decision before work starts, and the merge accepts the ADR. Every other pause class keeps the full path. A change that leaves these limits during work stops and returns to the full path. On this path the tests are the negative controls; planting the defects is part of the review ([`docs/engineering/review.md`](docs/engineering/review.md), [`.github/PULL_REQUEST_TEMPLATE.md`](.github/PULL_REQUEST_TEMPLATE.md)).

## Engineering rules

- One owner per state and per fact.
- A second independent copy of the same defect means a missing owner, not two call sites to patch.
- No retries, banners, caches, or flags that paper over a missing owner.
- Minimal diff without architectural debt.
- Invariants expressed as types at the boundary.
- The product key is the commercial namespace, never `chainId`.
- No VM forks in `app/`, `components/`, `hooks/` — the fork lives in the owner. EVM and Solana fill the same model of facts. A page is built on shared functions and does not know the VM. There is no layer or patch for one network.
- A change that alters a fact lists every place that shows or checks this fact, on both VMs, before the work starts.
- A defect that belongs to the brief is fixed in the pull request, at its cause, in the owner of the fact; every fix ships with a test that reproduces the failure. A defect outside the brief is reported under **Found outside scope** in the pull request; the maintainer files and orders it. It is never left unsaid. A defect may wait only with a named reason and a line in an open issue, and never when a user can meet it.
- A change removes what it replaces, in the same pull request. Delete dead code.
- A measurement must be able to fail — negative control red before green; never green over an empty set. A test fails without the change it covers; a test that only repeats another one is not a control.
- Scope is set by reading; a list in an issue is a floor.
- Never invent a value where absence must be named (no empty-string address, no `null` for an unknown network, no `??` with a namespace on the right).
- A third patch in one subsystem means stop and redesign.

## Choke-points

Executable registry: [`lib/architecture/chokepoints.ts`](lib/architecture/chokepoints.ts). Violations are caught by ESLint and `pnpm test:verify`. `eslint-disable` is forbidden. Area owners (registered owners: full table in the registry; Geo is the module path only):

| Area | Owner module |
|------|----------------|
| Wallet / session | [`lib/web3/active-account.ts`](lib/web3/active-account.ts) |
| Writes and outcomes | [`hooks/use-tx-sync.ts`](hooks/use-tx-sync.ts) |
| Reads | [`lib/web3/keyed-multicall.ts`](lib/web3/keyed-multicall.ts) |
| Registry / network roles | [`lib/web3/commercial-active.ts`](lib/web3/commercial-active.ts) |
| Amounts / explorer URLs | [`lib/web3/native-amount.ts`](lib/web3/native-amount.ts) · [`lib/web3/network-explorer.ts`](lib/web3/network-explorer.ts) |
| Passport presence / origin | [`lib/passport/presence.ts`](lib/passport/presence.ts) · [`lib/passport/passport-holder.ts`](lib/passport/passport-holder.ts) |
| Ponder reads | [`lib/web3/ponder-tagged-read.ts`](lib/web3/ponder-tagged-read.ts) |
| SVM ingest | [`svm-ingest/svm-raw-writer.ts`](svm-ingest/svm-raw-writer.ts) |
| Metadata capture | [`lib/metadata-capture/run-pass.ts`](lib/metadata-capture/run-pass.ts) · [`metadata-capture/`](metadata-capture/) · join: [`src/lib/ponder-metadata-join.ts`](src/lib/ponder-metadata-join.ts) |
| Custody fold | [`lib/custody/fold.ts`](lib/custody/fold.ts) |
| Storage | [`lib/storage/storage-deposit.ts`](lib/storage/storage-deposit.ts) |
| Messaging | [`lib/messaging/session-registry.ts`](lib/messaging/session-registry.ts) |
| Bridge | [`lib/web3/bridge/bridge-config.ts`](lib/web3/bridge/bridge-config.ts) |
| Geo | [`lib/geo/`](lib/geo/) |
| Nostr | [`lib/nostr/app-event-store.ts`](lib/nostr/app-event-store.ts) |

## Multi-VM and chain rules

- Non-EVM namespace = `2_000_000_000 + LayerZero EID`.
- Custody: one usable copy on one network; origin in `tokenId >> 128` differs from `custodyChain`.
- Trust does not survive a bridge crossing ([SPEC §I.12.3](docs/contracts/SPEC.md#123-trust-never-survives-a-crossing-supersedes-75-preserved-on-return)).
- Bridge is star-only through the gateway ([SPEC §I.12](docs/contracts/SPEC.md#i12-multi-chain-architecture-normative)).
- Program upgrades are in place under the same program id; check program-data capacity before send; extension needs maintainer confirmation.
- Bytecode identity is proven by digest against the ELF read from chain.
- `kargain_svm_raw` is never dropped; the projection is dropped and replayed.
- `entity_origin` separates row existence from an observed mint.
- SVM instruction encoding has one generated owner (no hand IDL, no Anchor).
- The indexer never reads `msg!`.
- Error ordinals are append-only and carry no parameters.
- Ponder smoke uses `/ready`, `/status`, `/read-path-ready` — no custom `/health`.

## Gates

A result counts only on the commit being accepted. Never quote a fixed test count — say “all passing”. *Where* is `CI` ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) or `local — attach output on PR head`.

| Gate | Where | When mandatory |
|------|-------|----------------|
| `pnpm compile` | CI | Contract / ABI compile on every PR |
| `pnpm build` | CI | Every PR |
| `pnpm typecheck` | CI | Every PR |
| `pnpm lint` | CI | Every PR |
| `pnpm test:ci` | CI | Trunk policy subset on every PR |
| `pnpm test:unit` | CI | Helper / non-layer Node suites |
| `pnpm test:verify` | local — attach output on PR head | Architecture / deploy / policy changes (CI runs a subset via `test:ci`) |
| `pnpm test:svm-ingest` | CI (path-filtered) | Hard blocker for ingest changes |
| `pnpm test:ponder` | CI | Indexer / schema / HTTP readers; state explicit reindex need when schema or start blocks change |
| `pnpm test` | CI | Hardhat-native contract suites; all passing for contract changes |
| `pnpm test:svm` | CI (path-filtered) | SVM programs / crates; all passing for program changes |
| `pnpm test:svm-stand` | CI (path-filtered) | Local cross-VM stand (`--live-both`) |
| Layer suites | CI | All run in CI; [`.github/workflows/ci.yml`](.github/workflows/ci.yml) is the list |
| `pnpm test:e2e` | CI (path-filtered) | Strict local E2E (Hardhat + Postgres + Ponder) |
| `pnpm ponder:writer-start` | local — attach output on PR head | eRPC upstream table or builder; `pnpm-lock.yaml`; `ponder` or `viem` version; `ponder.config.ts` and its closure |

## Local Docker

- **A script owns what it creates.** A script that starts containers uses its own Compose project (`kargain-<script>`) or uniquely named containers — never the developer's `kargain` project. On exit, success or failure (`trap … EXIT INT TERM`), it removes its containers with their volumes (`docker rm -f -v` / `docker compose -p <project> down -v`), its networks, and the images it built.
- **A script never removes what it does not own.** `docker system prune`, `docker volume prune`, `docker image prune -a` and removal by unscoped filters are forbidden in scripts. The only unscoped removals are the build-cache and dangling-image cleanup of `pnpm docker:clean` and the server deploy retention of ADR 0016 §j.
- **Local output stays out of images.** Every directory a script writes under the repository root is listed in `.gitignore`, and `.dockerignore` excludes everything `.gitignore` excludes: a build context holds tracked files only. Scratch clones, chain data and database data are written outside the repository.
- **`pnpm docker:clean`** frees space safely: build cache older than 72 h, dangling images, and leftovers of `kargain-*` harness projects. It never touches the `kargain` project or its volumes. Run it after long local runs, or when `docker system df` shows reclaimable build cache.

## Documentation map (single sources)

| Topic | Source |
|-------|--------|
| EVM addresses, SVM program ids and start slots | [`lib/web3/commercial-active.ts`](lib/web3/commercial-active.ts) ([SPEC I.9](docs/contracts/SPEC.md#i9-multi-chain-deployment-matrix) must match) |
| Contract behaviour | [SPEC Part I](docs/contracts/SPEC.md#part-i--generation-v2-current) |
| Multi-chain custody and trust | [SPEC §I.12](docs/contracts/SPEC.md#i12-multi-chain-architecture-normative) |
| Contract versions | [`scripts/lib/contract-versions.ts`](scripts/lib/contract-versions.ts) |
| Ponder routes | [`docs/indexer/README.md`](docs/indexer/README.md) |
| Reindex | [`docs/indexer/OPERATIONS.md`](docs/indexer/OPERATIONS.md) |
| UI | [`docs/design-spec.md`](docs/design-spec.md) ([§10 Instrument Layer](docs/design-spec.md#10-instrument-layer) wins over §4 for factual typography, accent, and trust colours) |
| Env | [`.env.example`](.env.example) |
| On-chain operations | [`docs/ops/deploys/`](docs/ops/deploys/) |
| Commercial RPC | [ADR 0025](docs/adr/0025-commercial-rpc-layer.md) |
| Decisions | [`docs/adr/`](docs/adr/) · [earlier decisions](docs/adr/earlier-decisions.md) |
| Engineering method | [`docs/engineering/`](docs/engineering/) |

Tool- or editor-specific configuration stays out of the repository. This file and the docs it links are the only rule files.

## UI essentials

Read [`docs/design-spec.md`](docs/design-spec.md) before UI work.

- Tokens from [`app/globals.css`](app/globals.css) only.
- No `box-shadow` except `--focus-ring`.
- Weights 400 / 500; sentence case; radius at most `rounded-lg`.
- Icons from [`@/components/ui/icons`](components/ui/icons.tsx) with `strokeWidth={1.5}`.
- Factual on-chain fields in `font-mono tabular-nums`.
- Prices never in accent.
- Wallet selector states `ok` / `wrong_network` / `wrong_vm`.
- The logo is never modified.

## Forbidden

- Privy or any MPC custody; Tableland; nft.storage.
- Paid RPC providers; DAO governance.
- `NEXT_PUBLIC_*` for secrets.
- Chain id / namespace / address literals in components.
- `DEFAULT_CHAIN_ID` or any silent hub fallback.
- Never patch a workflow to hide a product, typecheck, or build failure.
- `@solana/web3.js` in `app`, `components`, `lib`, `hooks`.
- `console.log` in `app/`, `components/`, `lib/`, `hooks/`.
- `: any` in Ponder reads (`lib/web3/ponder-*.ts`, [`lib/types/ponder.ts`](lib/types/ponder.ts)), the indexer [`src/`](src/), [`lib/nostr/`](lib/nostr/), [`lib/messaging/`](lib/messaging/) (includes the XMTP adapter), and [`hooks/`](hooks/).
- `font-semibold` / `font-bold`; Title Case in UI.
- Public docs linking to files that are not in git.
