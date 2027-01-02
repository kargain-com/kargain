# Architecture decision records

Short, numbered, immutable records of decisions that shape the codebase.

**When required.** Pause-class work follows [`AGENTS.md` § Pause classes](../../AGENTS.md#pause-classes-adr-first).

Decisions made before the numbered log: [earlier-decisions.md](./earlier-decisions.md).

**Statuses.** `Proposed` · `Accepted` · `Superseded by NNNN`.

**Shape.** Context · Decision · One rejected alternative and why · Consequences · Status.

**Template.** [0000-template.md](./0000-template.md).

## Index

| ADR | Title | Status |
|-----|-------|--------|
| [0001](./0001-commercial-namespace-product-key.md) | Product key is the commercial namespace | Accepted |
| [0002](./0002-commercial-active-sole-runtime-source.md) | Commercial registry is the sole runtime source | Accepted |
| [0003](./0003-bridge-star-trust-resets.md) | Bridge is a star; trust resets on every crossing | Accepted |
| [0004](./0004-solana-full-protocol-parity.md) | Full protocol parity on Solana | Accepted |
| [0005](./0005-svm-raw-never-dropped.md) | `kargain_svm_raw` is never dropped | Accepted |
| [0006](./0006-svm-client-kit-wallet-standard.md) | SVM client is Kit + Wallet Standard | Accepted |
| [0007](./0007-eip155-chain-doors.md) | Branded `Eip155ChainId` for EVM-only doors | Accepted |
| [0008](./0008-development-model.md) | Issue, branch, PR, CI, review | Accepted |
| [0009](./0009-node-runtime-single-owner.md) | One pinned Node.js runtime | Accepted |
| [0010](./0010-serialized-pinned-deploys.md) | Serialized, SHA-pinned, self-evidencing deploys | Accepted |
| [0011](./0011-ponder-0-18-upgrade.md) | Ponder 0.18.2 upgrade | Accepted |
| [0012](./0012-deploy-preflight.md) | Deploy preflight before replacing the running container | Accepted |
| [0013](./0013-preflight-rate-limited.md) | Preflight refuses on provider evidence, not on `rate_limited` | Accepted |
| [0014](./0014-per-deployment-ponder-schema.md) | One Ponder schema per deployment, stable read surface | Superseded by [0015](./0015-per-deployment-ponder-schema-own-reads.md) |
| [0015](./0015-per-deployment-ponder-schema-own-reads.md) | Per-deployment Ponder schema, own-schema reads, no views | Superseded by [0016](./0016-one-writer-schema-per-indexing-identity.md) |
| [0016](./0016-one-writer-schema-per-indexing-identity.md) | One Ponder writer, one schema per indexing identity, automatic switch | Accepted |
| [0017](./0017-storage-arweave-turbo.md) | Permanent storage stays on Arweave; uploads go through Turbo; the user pays in ETH or SOL from the gas wallet | Accepted |
| [0018](./0018-app-runs-on-registry-networks-only.md) | The app runs on registry networks only; the local Hardhat chain is tooling | Accepted |
| [0020](./0020-metadata-captured-outside-indexers.md) | Metadata is captured once, outside the indexers, and joined at read | Accepted |
| [0021](./0021-indexed-uri-became-current.md) | Indexed time a metadata URI became current | Accepted |
| [0022](./0022-erpc-proxy-ponder-rpc.md) | eRPC proxy for Ponder commercial RPC | Superseded by [0023](./0023-kargain-history-archive.md) |
| [0023](./0023-kargain-history-archive.md) | Kargain history archive | Superseded by [0025](./0025-commercial-rpc-layer.md) |
| [0025](./0025-commercial-rpc-layer.md) | Commercial RPC layer | Accepted |
| [0026](./0026-svm-account-loading.md) | One owner loads Solana program accounts; a purchase carries a spending limit | Accepted |
| [0027](./0027-svm-projected-owner-from-sale-events.md) | Solana projected passport owner follows stored sale events | Accepted |
