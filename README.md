# Kargain

Decentralized peer-to-peer marketplace for used vehicles.
Vehicle history as an NFT passport. Community-driven verification.
Messaging and payments without intermediaries. Including Lightning for verification fees and seller settlement notes.

**Multi-chain platform** — Nuclear #7 on Base Sepolia (84532) and Ethereum Sepolia (11155111), plus Solana Devnet commercial namespace **2000040168**: KarPassport, KarPro, FixedPrice/Ascending commerce modes, and bridge gateway (EVM) / SVM programs. Commerce follows the passport’s custody chain. Mainnet stays gated on the LayerZero Phase 2 checkpoint in [SPEC §7.6](docs/contracts/SPEC.md#76-layerzero-security-configuration-normative).

MIT License · Open Source

---

## What is Kargain?

Kargain combines on-chain vehicle passports, professional verification, and mode-based commerce:

| Layer | Role |
|-------|------|
| **KarPassport** | NFT passport; metadata on Arweave; UNVERIFIED → VERIFIED → DISPUTED. Anyone may mint on EVM and Solana (permissionless `MintPassport`); see [SPEC](docs/contracts/SPEC.md) |
| **KarPro** | Soulbound verifier credential + refundable stake (`KarProStaking`); verification fees (ETH / USDC / Lightning) |
| **FixedPriceConsignment** | Fixed-price listings, agent mandates, native/ERC-20 checkout, external payment confirmation |
| **AscendingConsignment** | English ascending auctions with settlement hold (browse at `/auctions`) |
| **Bridge** | Symmetric gateway hub↔spoke (Base Sepolia ↔ Ethereum Sepolia; Solana pathway on Devnet); trust resets on every crossing |
| **Off-chain** | [Ponder](https://ponder.kargain.com) indexer (+ `svm-ingest` for Solana), Nostr (profiles, comments, watchlist, notifications), XMTP messaging, Lightning (LNURL-pay + optional NWC) |

Contract behavior, metadata rules, and addresses: **[docs/contracts/SPEC.md](docs/contracts/SPEC.md)** ([I.9.1](docs/contracts/SPEC.md#i91-active-deployment-base-sepolia-84532) Base · [I.9.2](docs/contracts/SPEC.md#i92-active-deployment-ethereum-sepolia-11155111) Eth · [I.9.3](docs/contracts/SPEC.md#i93-active-deployment-solana-devnet-2000040168) Solana · multichain [§I.12](docs/contracts/SPEC.md#i12-multi-chain-architecture-normative)).
UI layout: **[docs/design-spec.md](docs/design-spec.md)**.

---

## Documentation

**Start here:** [docs/README.md](docs/README.md)

| Topic | Document |
|-------|----------|
| Contracts, metadata, deploy addresses | [docs/contracts/SPEC.md](docs/contracts/SPEC.md) |
| Ponder indexer (API, ops, v2 reference) | [docs/indexer/README.md](docs/indexer/README.md) |
| VPS reindex runbook | [docs/indexer/OPERATIONS.md](docs/indexer/OPERATIONS.md) |
| Active commercial stacks | [SPEC I.9](docs/contracts/SPEC.md#i91-active-deployment-base-sepolia-84532) (N7 EVM + Solana) · historical [nuclear-4.md](docs/ops/deploys/archive/nuclear-4.md) |
| Addresses (active) | [SPEC I.9.1](docs/contracts/SPEC.md#i91-active-deployment-base-sepolia-84532) · [I.9.2](docs/contracts/SPEC.md#i92-active-deployment-ethereum-sepolia-11155111) · [I.9.3](docs/contracts/SPEC.md#i93-active-deployment-solana-devnet-2000040168) |
| Contributing | [CONTRIBUTING.md](CONTRIBUTING.md) |

---

## Tech stack

| Layer | Technology |
|-------|------------|
| Frontend | Next.js 16, React 19, Tailwind v4, wagmi 2, viem |
| Indexer | Ponder 0.16, PostgreSQL |
| Contracts | Solidity 0.8.28, Hardhat 3, OpenZeppelin 5 |
| Storage | Arweave via Turbo (ArDrive / ar.io) |
| Social / messaging | Nostr (NIP-01, NIP-51, NIP-78), XMTP |
| Payments | ETH / USDC on-chain; Lightning (LNURL-pay, NWC); seller settlement notes (bank / BTC / Lightning) |
| Display FX | USD hub + fiat/crypto display currencies (Chainlink + CoinGecko) |
| Chains (today) | Base Sepolia **84532** + Ethereum Sepolia **11155111** + Solana Devnet **2000040168** (commerce on custody chain; EVM bridge both ways) |

---

## App routes

| Route | Purpose |
|-------|---------|
| `/` | Marketplace browse |
| `/passport/new` | Mint KarPassport |
| `/passport/[tokenId]/edit` | Edit passport metadata |
| `/auctions` | Active auction browse |
| `/marketplace/[tokenId]` | Listing / passport detail (sell, buy, bridge) |
| `/marketplace/[tokenId]/edit` | Seller listing edit |
| `/kar-pro` | KarPro hub (profile, fee, payments, membership, Commons) |
| `/pro/[slug]` | KarPro verifier showroom |
| `/pro/[slug]/consignments` | Public active consignments catalog |
| `/verifiers` | Verifier directory |
| `/profile/[handle]` | Public profile |
| `/about` | Product overview (public prose) |
| `/messages`, `/notifications` | XMTP inbox, alerts + watchlist |

---

## Development setup

### Prerequisites

- Node.js 24.22.1 (see `.node-version`), pnpm
- Base Sepolia ETH for on-chain testing — [faucet](https://faucet.quicknode.com/base/sepolia)

### Install and run

```bash
git clone https://github.com/kargain-com/kargain.git
cd kargain
pnpm install
pnpm install:svm-lab          # svm/stand + lab typecheck (paths into svm/lab/node_modules)
cp .env.example .env.local
pnpm dev                    # Next.js → http://localhost:3000
pnpm ponder:dev             # Ponder → http://localhost:42069 (needs Postgres)
```

Configure `.env.local` from [`.env.example`](.env.example). Contract addresses come only from the registry in [`lib/web3/commercial-active.ts`](lib/web3/commercial-active.ts) (must match [SPEC I.9.1](docs/contracts/SPEC.md#i91-active-deployment-base-sepolia-84532) and [I.9.2](docs/contracts/SPEC.md#i92-active-deployment-ethereum-sepolia-11155111)). For mobile wallets, set `NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID` from [WalletConnect Cloud](https://cloud.walletconnect.com). Dual-chain RPC: `NEXT_PUBLIC_RPC_BY_CHAIN` (or `ETH_SEPOLIA_RPC_URL`) must include **11155111**.

### Local contracts and indexer (31337)

Hardhat `31337` serves contracts and the indexer, not the Next.js app. The app runs with `pnpm dev` against the registry networks (ADR 0018).

```bash
./scripts/dev-local.sh       # Postgres + Hardhat + deploy + Ponder
pnpm test:e2e                # same stack, one-shot harness
```

Details: [SPEC Appendix A — local E2E](docs/contracts/SPEC.md#appendix-a--local-e2e-hardhat-31337).

### Tests

```bash
pnpm hardhat test
pnpm test:e2e
node --import tsx --test test/*.test.ts
pnpm deploy:sepolia          # nuclear stack on Base Sepolia (84532)
pnpm deploy:sepolia:eth      # identical nuclear stack on Ethereum Sepolia (11155111)
pnpm deploy:nuclear:dry-run  # print 84532 vs 11155111 parameter parity (no txs)
pnpm smoke:sepolia
pnpm verify:sepolia
```

After compile: `node scripts/export-abis.mjs`

---

## Production indexer

- API: https://ponder.kargain.com (Nuclear #7 EVM + Solana Devnet; hub **46119704** / Eth **11591966** — see [OPERATIONS.md](docs/indexer/OPERATIONS.md))
- Stack: `docker compose up -d` (Ponder + `svm-ingest`) · diagnostic: `pnpm ponder:config`
- Reindex after schema or address cutover: [docs/indexer/OPERATIONS.md](docs/indexer/OPERATIONS.md)

---

## Known limitations

- **Storage uploads** use the connected wallet to sign ANS-104 items and to pay Turbo for Arweave storage. Photos are re-encoded to WebP (up to 100 KB each) in the browser before upload. Contract wallets cannot sign the items and are refused before upload; the app shows a preflight warning on the photo step. Testnet media sits on the ar.io Testnet Sandbox and is purged after about 3 days.
- **Create passport** (`/passport/new`) mints on the selected commercial network (EVM or Solana). On Solana, a concurrent mint may require a one-time resubmit — see [SPEC](docs/contracts/SPEC.md).
- **Passport bridge** is testnet-scope until the LayerZero Phase 2 checkpoint in [SPEC §7.6](docs/contracts/SPEC.md#76-layerzero-security-configuration-normative) clears — no mainnet pathway yet.
- **Disputed passports** can still be listed; status is shown in the UI before purchase.

---

## Governance

Protocol standards: [kargain-com/kips](https://github.com/kargain-com/kips) ([KIP-1](https://github.com/kargain-com/kips/blob/master/kip-0001.md)).

## License

MIT — see [LICENSE](LICENSE).
