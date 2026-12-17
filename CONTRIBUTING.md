# Contributing to Kargain

Thank you for your interest. Kargain is MIT licensed. This repository is the
app, contracts, and indexer; protocol proposals live in
[kargain-com/kips](https://github.com/kargain-com/kips).

Contributor rules live in [`AGENTS.md`](AGENTS.md). Engineering method lives
in [`docs/engineering/`](docs/engineering/). Architecture decisions live in
[`docs/adr/`](docs/adr/). The contributor contract (brief, branch shape,
untracked files, Docker evidence, report) is in
[`AGENTS.md` § How work flows](AGENTS.md#how-work-flows) — this file links it
and does not restate it.

## How work flows

1. Open or pick a GitHub issue. Opening proposes work; implementing an
   issue never opens further issues — see
   [`AGENTS.md` § How work flows](AGENTS.md#how-work-flows).
2. Follow the branch and PR rules in
   [`AGENTS.md` § How work flows](AGENTS.md#how-work-flows).
3. CI runs every `CI_JOBS` member (always-on plus path-filtered toolchain
   jobs for e2e / svm / svm-ingest — see
   [`lib/architecture/ci-verify-partition.ts`](lib/architecture/ci-verify-partition.ts)).
   The required check is the `gates` aggregator. Review reads CI on the PR head.
4. Only the maintainer merges.

Useful labels: `good first issue`, `area:*` (`app`, `contracts`, `svm`,
`indexer`, `ci`, `docs`), `needs-adr` (pause-class work that needs an ADR PR
first — see [`AGENTS.md` § Pause classes](AGENTS.md#pause-classes-adr-first)).

## Picking an issue

| You want to change… | Start here |
|---------------------|------------|
| A **protocol standard** | [KIP-1](https://github.com/kargain-com/kips/blob/master/kip-0001.md) → PR in `kips` |
| **App UI** | [design-spec.md](docs/design-spec.md) + [`AGENTS.md`](AGENTS.md) |
| **Smart contracts** | [contracts/SPEC.md](docs/contracts/SPEC.md) |
| **Indexer / reindex** | [indexer/README.md](docs/indexer/README.md), [OPERATIONS.md](docs/indexer/OPERATIONS.md) |
| **All public docs** | [docs/README.md](docs/README.md) |

Prefer issues labelled `good first issue` or a single `area:*` that matches
your tools.

## Development setup

See [README.md](README.md) § Development setup. Minimum:

```bash
git clone https://github.com/kargain-com/kargain.git
cd kargain
pnpm install
pnpm install:svm-lab
cp .env.example .env.local
pnpm dev
```

`pnpm typecheck` needs the `svm/lab` Node modules (`pnpm install:svm-lab`);
that package needs Node, not Rust. For the full on-chain + indexer local
stack: `./scripts/dev-local.sh` (see README).

## Per-area checks

Locally, run the area that matches your change (and the `area:*` label). A UI
contributor needs neither Docker nor Rust (`gates:app` closes under `compile`
via gate prerequisites). Documentation-only changes use `gates:docs`. Before
every push, `pnpm gates:pr` must be green on the head — it runs the same gate
set CI will run for the change set against `origin/master`:

```bash
pnpm gates:app
pnpm gates:contracts
pnpm gates:svm
pnpm gates:indexer
pnpm gates:docs
pnpm gates:pr
```

Area membership lives only in
[`lib/architecture/ci-verify-partition.ts`](lib/architecture/ci-verify-partition.ts).
The change-type → targeted `test:*` map lives in
[`docs/engineering/gates.md`](docs/engineering/gates.md). Gate results for the
PR follow the Evidence rules in
[`AGENTS.md` § How work flows](AGENTS.md#how-work-flows).

## Licence

Contributions are under the MIT licence (inbound = outbound) under GitHub's
terms of service. There is no CLA and no DCO. Pseudonyms and noreply emails
are fine.

## Security

Report vulnerabilities through GitHub
[private vulnerability reporting](https://github.com/kargain-com/kargain/security/advisories/new)
only. Do not open a public issue for a security report.

## UI contributions

Follow [design-spec.md](docs/design-spec.md) and
[`AGENTS.md` § UI essentials](AGENTS.md#ui-essentials).

## Contract contributions

- Behaviour must match [contracts/SPEC.md](docs/contracts/SPEC.md); update the
  same file in the PR.
- Read commercial addresses from
  [`lib/web3/commercial-active.ts`](lib/web3/commercial-active.ts) through its
  typed doors — never hardcode a single-network assumption.

## Questions

Use [GitHub Issues](https://github.com/kargain-com/kargain/issues) in this
repo for bugs and app features. Use
[kips issues](https://github.com/kargain-com/kips/issues) for protocol
proposals.
