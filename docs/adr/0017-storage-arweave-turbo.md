# 0017 — Permanent storage stays on Arweave; uploads go through Turbo; the user pays in ETH or SOL from the gas wallet

## Context

Measured on `28a57c9` (`master`, 2026-11-20). Upstream facts were checked on 27 Nov 2026. Each fact names its source. Dependency sources are npm tarballs whose `sha512` integrity was compared:
- `@irys/web-upload@0.0.15` and `@irys/upload-core@0.0.10` against `pnpm-lock.yaml`. Both match.
- `@ardrive/turbo-sdk@2.2.0` (`4KIiHIE…/TQ==`) and `@dha-team/arbundles@1.2.0` (`HwEHXxf…BS1Q==`) against registry `dist.integrity`. Both match.

**Invariants**

1. **A KarPassport's history outlives the marketplace.**
   - Chain state stores only `ar://{id}`: EVM `tokenURI` and Metaplex Core `uri`.
   - Contracts and the SVM program enforce only a length ceiling: `svm/programs/kar-passport/src/uri.rs:49` and `lib/web3/declared-uri-ceiling.ts:13`, which is 160 bytes. An `ar://` id is 48 bytes.
2. **Storage payment** (`docs/contracts/SPEC.md:1129`):
   - The user pays from the wallet that pays gas, in the chain's native token.
   - The product owns the deposit transfer.
   - The product never double-pays while a pending deposit record is open.
   - The product never calls SDK `fund()`.
3. **Non-custody** (`SPEC.md:579`; the same rule for messaging fees at `SPEC.md:563`, `:567`):
   - Kargain holds no user funds and no user keys, and makes no payment on a user's behalf.
   - Kargain does not fund or subsidise a third-party balance that pays for user actions.
   - A user may pay a third-party operator directly.
   - The user signs and pays for every action. Kargain provides a safe path to do so: it checks the deposit target and never double-pays.

**What changed upstream (Irys)**

4. Irys retired `node1.irys.xyz` and `mainnet.arweave.irys.xyz` on 1 Nov 2026.
   - `uploader.irys.xyz` now sends new uploads to Irys L1.
   - Historical data is not migrated.
   - Irys tells integrators who still need Arweave to "choose and test an Arweave-compatible upload service".
   - `devnet.irys.xyz` keeps data about 60 days.
   - Source: docs.irys.xyz/onchain-storage/bundlers. `node2.irys.xyz` is not named there; the maintainer's probe on 27 Nov saw `307 → gateway.irys.xyz`.
5. **Kargain has no mainnet storage row, so no passport is affected today.**
   - The admit table lists only 84532, 11155111 and Solana Devnet (`lib/storage/irys-upload-plan.ts:55–62`).
   - `IRYS_MAINNET_BUNDLER_URL` (`:46`) is reachable only through `bundlerUrlForNetwork` (`:64–66`) for a `mainnet` row that does not exist.
   - Mainnet must not open on this code.
6. **Today's photo ids already belong to a throwaway key.**
   - Irys `uploadFolder` signs each photo with a throwaway Arweave key (`@irys/web-upload` `dist/esm/upload.js:41–58`).
   - It wraps the photos in one bundle data item (`Bundle-Format: binary`, `Bundle-Version: 2.0.0`) signed by the user (`@irys/upload-core` `dist/esm/upload.js:179–200`).
   - Result: one wallet prompt per photo batch, and inner photo items owned by an ephemeral key. The passport metadata, which the user signs, is what binds the photos.

**What Turbo (ar.io / ArDrive) offers**

7. **Payment API** (Turbo SDK 2.2.0 `lib/esm/common/payment.js`):
   - `POST {payment}/v1/account/balance/{token}` with `{ tx_id }` returns one of `creditedTransaction`, `pendingTransaction` or `failedTransaction` (`:420–466`).
   - The SDK treats submission as required for credit. On failure it tells the caller to save the tx id and resubmit (`:974`).
   - Balance: `GET /v1/account/balance/{token}?address=` returns 200, or 404 meaning zero (`:77–91`).
   - Free status: `GET /v1/account/free?address=` (`:92–99`).
   - Prices: `GET /v1/price/bytes/{n}` (`:139`) and `GET /v1/price/{token}/{amount}`, which returns winc after fees (`:150–159`).
   - Deposit addresses come from `GET /v1/info` (`:922–931`).
   - A plain native transfer is credited to its sender. Another address is credited only through tx data `turboCreditDestinationAddress=` (`common/token/ethereum.js:89`), which we never send.
8. **Upload API.**
   - `POST {upload}/v1/tx/{token}` takes signed ANS-104 bytes (`common/upload.js:131`, base `${url}/v1` at `:51`).
   - A duplicate of an item the service holds is charged `'0'` (`lib/types/types.d.ts:301–305`).
   - Pricing is per item: a fixed charge plus bytes, rounded up per item (`common/upload.js:1112–1150`).
   - `GET {upload}/tx/{id}/status` returns `CONFIRMED` or `FINALIZED`, and 404 when unknown (docs.ar.io › Turbo › Upload › Transaction Data).
9. **SDK `uploadFolder` costs one wallet prompt per photo.** It signs and uploads each file separately (`common/upload.js:802`, `:869`).
10. **Signers** (`@dha-team/arbundles@1.2.0`):
   - `InjectedEthereumSigner` needs only `signMessage`. It recovers the public key from one fixed-message signature (`src/signing/chains/injectedEthereumSigner.ts`).
   - `HexInjectedSolanaSigner` (ANS-104 signature type 4) needs only `publicKey.toBuffer()` and `signMessage` (`HexInjectedSolanaSigner.ts`, `injectedSolanaSigner.ts`).
   - The Turbo SDK uses exactly these two for browser wallets (`common/factory.js:130`, `:136`).
   - Neither needs `@solana/web3.js` or `signTransaction`.
11. **Bundled data items (nested bundles).**
    - The public AGPL copy of Turbo's upload service (`permaweb/turbo-upload-service@3545942`, 2024-03-26) unpacks a bundle data item one level and posts the inner headers to the gateways' optical bridge (`src/jobs/optical-post.ts:37–66`, `src/jobs/unbundle-bdi.ts`).
    - ar.io gateways index nested bundles (`ar-io/ar-io-node@abb5150`: `src/events.ts:59`, `src/system.ts:933`, `src/data/ans104-offset-source.ts:276`).
    - Live behaviour is an acceptance probe (Consequences › Acceptance probes).
12. **Older Turbo deployments behave badly on duplicates.**
    - The same 2024 code answers a duplicate POST with 202 and no body.
    - It carries `TODO: REFUND BALANCE` on the database-exists path (`src/routes/dataItemPost.ts:146–152`, `:460–472`).
    - So re-posting before asking `/status` can charge twice.
13. **Source availability.** `github.com/ardriveapp/turbo-upload-service` and `turbo-payment-service` return 404 on 27 Nov 2026, from two networks. No public payment-service source exists.
14. **Live values on 27 Nov 2026.**
    - `upload.ardrive.io/info` free tier: `maxItemBytes 107520`, lifetime 10 MiB, per-IP 10 MiB.
    - Mainnet deposit addresses: `0x6A0A10FFD285c971B841bee8892878c0d583Bf67` for both `ethereum` and `base-eth`, and `HepiT2k93CFQaSB7i3ZNXhybZKn5MeWiv3UkLsaJKk4i` for `solana`.
    - Sandbox (`payment.services.ar-io.dev/v1/info`): `0x9B13eb5096264B12532b8C648Eba4A662b4078ce` for `ethereum` and `base-eth`, and `Bg5HnSVtgHVXEGqJYWqxWad9Vrcgva9JrKw3XFSEGvaB` for `solana`.
    - Prices: 1 MiB = 12 999 185 255 winc; a 1-byte item = 4 855 524 winc.
    - 1 ETH via `base-eth` = 487 274 805 372 476 winc, after a "Turbo Infrastructure Fee" with multiplier 0.65.
    - So 1 MiB ≈ 2.7 × 10⁻⁵ ETH, and a passport with ten 100 KiB photos costs about that.
15. **ar.io Testnet Sandbox** (docs.ar.io/build/testnet):
    - Upload `upload.services.ar-io.dev`, payment `payment.services.ar-io.dev`, gateway `ar-io.dev`.
    - Data is served about 3 days, then purged, and is never posted to Arweave.
    - Funding: `base-eth` (Base Sepolia) and `solana` (Devnet) are documented. `ethereum` (Sepolia) appears in `/v1/info`, and the SDK README calls it "manual top-up only", which is the flow we use.
    - Items over 10 MiB get 413.
    - Free tier on 27 Nov 2026 (`upload.services.ar-io.dev/info`): 5 MiB per item, 100 MiB per wallet, 100 MiB per IP. A whole passport fits, so a deposit runs only for an item over 5 MiB.
    - `/v1/price/{base-eth|ethereum|solana}/{amount}` all answer with a winc quote, and an unknown token is refused. The SDK's development map verifies `ethereum` on Sepolia, `base-eth` on Base Sepolia and `solana` on Devnet (`lib/esm/utils/common.js:26–35`).
16. **Gateways.**
    - Turbo declares `https://turbo-gateway.com` as its gateway (`upload.ardrive.io/info`). Optimistic copies of new items appear there first.
    - ar.io handed operation of `arweave.net` back to Forward Research on 1 Mar 2026 (ar.io, "The Dock Isn't the Lake").
17. **Upload path prefix depends on the host.** On the consolidated `turbo.ardrive.io`, upload routes are at the root and `/v1` returns 404 (docs.ar.io/apis/turbo). On `upload.ardrive.io` and the sandbox, the SDK and docs use `/v1/tx`.
18. **Turbo credits are not refundable or exchangeable** (ArDrive Turbo FAQ).
19. **Protocol windows outlast sandbox retention.** These are compile-time constants on both VMs: dispute 14 d; auction 3–30 d; protection 7–45 d; abandonment 30 d (`contracts/KarPassport.sol:40`, `contracts/AscendingConsignment.sol:56–62`, `svm/programs/kar-passport/src/state.rs:10`, `svm/programs/kar-ascending/src/ix.rs:68–73`).

**Defects in today's owner that become lost money on Turbo.** Each was planted in the model below and turned it red.

| # | Where | Defect | Failure on Turbo |
|---|---|---|---|
| D1 | `lib/storage/irys-deposit.ts:300–303`, `:614–617` | Pending record cleared when balance ≥ price, before the deposit was credited | The tx is never submitted, so the money is never credited (P2) |
| D2 | `lib/storage/irys-bundler-deposit-post.ts:1–4`, `:36–41`; `irys-deposit.ts:398–403` | Status-class POST: 200/202 means "accepted", and the record is cleared | Turbo answers `pendingTransaction` until its own confirmations, so the next attempt pays again (P1, P2) |
| D3 | `irys-deposit.ts:452–475` (SVM), `:533–543` (EVM), `:559` | Record written only after the wallet returns the hash | Tab closed with the wallet prompt open: the deposit lands with no record (P1, P2) |
| D4 | `irys-deposit.ts:619–654` | localStorage read, then send, with no cross-tab lock | Two tabs pay twice (P1) |
| D5 | `lib/storage/upload-with-retry.ts:8–21`; callers `lib/passport/upload-passport-metadata.ts:146,177,189`, `lib/passport/upload-evidence.ts:30`, `lib/kar-pro/upload-kar-pro-metadata.ts:39` | Retry re-runs the SDK upload, which signs again | New id on each retry; metadata can point at an id that was never kept (P5); duplicate charges |
| D6 | `upload-passport-metadata.ts:134`, `:169` | Separate deposits for photos and for metadata | Up to two deposit txs per passport |
| D7 | `lib/storage/ar-gateway.ts:24–26`; `lib/storage/next-image-config.ts:37–38` | `??` on trimmed strings | An empty `NEXT_PUBLIC_ARWEAVE_GATEWAY` hides `ARWEAVE_GATEWAY` |
| D8 | `lib/storage/irys-client.ts:24`; `irys-upload-plan.ts:46` | `IRYS_GATEWAY` has no reader; the mainnet bundler URL is unreachable | Dead code |

**What breaks without a recorded answer:** mainnet passports with no permanent media, and an ad-hoc provider switch that inherits D1–D5.

## Decision

1. **Arweave stays the storage layer. The content address stays `ar://{ANS-104 data item id}`.**
   - The id is SHA-256 of the item signature, fixed when the item is signed and independent of who posts it.
   - No contract, program, Ponder schema, metadata schema or stored URI changes.
   - The Ponder indexing identity does change (Consequences › Indexer).

2. **Turbo is the upload service. One plan table owns every storage endpoint and rule** (`lib/storage/storage-upload-plan.ts`).
   - **Service rows:**
     - `turbo-ardrive`: upload base `https://upload.ardrive.io/v1`, payment base `https://payment.ardrive.io/v1`, read gateways `https://turbo-gateway.com`, then `https://arweave.net`.
     - `turbo-ario-sandbox`: upload base `https://upload.services.ar-io.dev/v1`, payment base `https://payment.services.ar-io.dev/v1`, read gateway `https://ar-io.dev`.
     - Each row also holds `maxSingleRequestBytes` (10 MiB) and the pinned deposit address per token.
     - Bases include their path prefix (Context 17). The first read gateway is the one the service declares in `/info` (Context 16).
   - **Namespace rows:** 84532 → (`turbo-ario-sandbox`, `base-eth`); 11155111 → (`turbo-ario-sandbox`, `ethereum`); 2000040168 → (`turbo-ario-sandbox`, `solana`). Mainnet rows → `turbo-ardrive` when SPEC §7.6 opens.
   - No other module holds a storage URL, token name, gateway or deposit address.
   - **Invariant:** all namespace rows connected by the bridge share one storage service, because the bridge carries URIs between them. A policy test enforces it.

3. **Signing is done in the browser with `@dha-team/arbundles` (web build). The Turbo SDK is not a dependency.**
   - **EVM:**
     - The signer is `InjectedEthereumSigner` over a viem `signMessage({ message: { raw } })`.
     - The recovered public key is cached per address and accepted only if it derives that address. This saves the pubkey prompt after the first upload.
     - Contract wallets are refused before signing. ANS-104 type 3 needs ECDSA recovery.
   - **Solana:** the signer is `HexInjectedSolanaSigner` over Wallet Standard `solana:signMessage`. No `@solana/web3.js`, no `signTransaction`.
   - **Photos:** each photo is a top-level data item, signed in memory by a throwaway ed25519 key (ANS-104 type 2) that is discarded after signing.
     - Each signed photo item fits the per-item free limit declared by the upload service (`/info` `freeUploadLimitBytes`), checked before signing. A photo item is never paid; if it does not fit, the job refuses and names the limit.
     - The user signs only the metadata, which names the photo ids and so binds them. One prompt per action.

   _Correction (5 Dec 2026, #113): photos were one user-signed bundle with throwaway-signed inner items. The sandbox gateway does not serve inner items of a bundle (keyless probes after the `5f2afc6` run, recorded on #113): parents and metadata are served, inner ids return 404. Top-level photo items are served on every row, fit the per-item free limit of both services, and remove the bundle builder._
   - **User-signed top-level items:** passport metadata, KarPro metadata and evidence files.

4. **One upload job per action:**
   1. Sign all items. The photo ids are known after the throwaway key signs them, so the metadata is built and signed before anything is posted.
   2. Quote the exact signed sizes from `/v1/price/bytes`. Quotes are always full price; free is decided separately.
   3. Free decision is per signed item: free only when size ≤ upload-service `/info` `freeUploadLimitBytes` and the free items together fit wallet `bytesRemaining` (`null` = unlimited). Deposit once for the paid items' winc. The job returns which path it took (`free` | `credit` | `deposited`).
   4. Post in order.
   - **On 402:** deposit for all remaining items at full price, then post the same bytes again.
   - **Retry:** `GET /tx/{id}/status` first; post the same bytes only if the answer is 404.
   - **While a deposit is pending:** the job waits, holding its signed bytes, instead of ending.

   _Correction (4 Dec 2026, #113): the free tier is decided per item, as Context records; the earlier text called it advisory only._

5. **The storage deposit owner** (`lib/storage/storage-deposit.ts`) is the only code that prepares a storage deposit. The user's wallet signs and sends it.
   - **Pending entries:**
     - Keyed by `kargain:storage-deposit:v2:{serviceId}|{vm}:{payer}`, which is the Turbo balance identity. Base and Ethereum share one winc balance per address.
     - Each entry carries its own namespace and token, and is resolved on its own chain.
     - Same three-state reader as today: absent, record, unreadable.
     - v1 `kargain:irys-deposit:` keys are deleted. Rows were testnet-only, see Context 5.
   - **Serialization:** the critical section runs under Web Locks `navigator.locks.request(key)`. If Web Locks is unavailable, it refuses with a named cause.
   - **Intent before send:**
     - EVM records the `pending` nonce.
     - SVM records the blockhash and `lastValidBlockHeight` that the transfer will use; the blockhash is injected into `sendSvmNativeTransfer`.
     - Recovery:
       - EVM: find the payer's tx at nonce ≥ the recorded one with `to` = pinned address and `value` = amount.
       - SVM: find a payer signature with that blockhash; the intent is not-sent only when the height is past `lastValidBlockHeight`.
       - EVM intents with nothing visible for 30 min and an empty RPC pending view become non-blocking watch entries. Watch entries are submitted if a matching tx appears and are pruned after 30 days.
   - **Confirm:**
     - Positive: EVM receipt success at one confirmation; SVM `finalized`. Credit is decided by the service.
     - Negative (cancelled, diverted, expired): only when the deciding tx is in a `finalized` block.
   - **Submit:**
     - `creditedTransaction` → clear the entry.
     - `failedTransaction` → clear it and show a message that names the plan-row credit holder and the full tx id (so the user can take it to that service; Kargain has no support desk for Turbo credit).
     - `pendingTransaction`, not-found, 5xx and network errors → keep the entry and resubmit.
     - Unrecognised submit body (`protocol`) → keep the entry and refuse the job with `deposit_ack_protocol` (funds were sent; do not wait silently). The refusal carries HTTP status and a bounded body excerpt.
     - Balance never clears an entry.

   _Correction (4 Dec 2026, #113): submit `protocol` keeps the entry and ends the job; the earlier list omitted that shape and product code waited as if pending._

   _Correction (4 Dec 2026, #113): failed / protocol / unreadable-deposit copy names the storage service from the plan row and shows the full tx id; it does not say "Contact support"._
   - **Amount:**
     - `ceil(shortfall × 11/10 / net rate)`, where the net rate comes from `/v1/price/{token}/{amount}`.
     - A forward quote must return at least the shortfall before sending.
     - The deposit target is `/v1/info.addresses[token]`. It must equal the pinned address, otherwise the owner refuses with `deposit_target_mismatch`.

6. **The Turbo transport** (`lib/storage/turbo-http.ts`) is the only HTTP client for the 8 endpoints in Context 7–8.
   - It returns typed unions and never throws on HTTP status.
   - The SDK is left out because it pulls `@solana/web3.js`, `@solana/spl-token`, `axios`, `ethers`, `commander` and `prompts` into the browser graph for 8 GET/POST calls.

7. **Gateways follow the record's service row, not a global chain pin.**
   - The resolver takes the namespace where the URI was written and returns that row's ordered read gateways.
   - `MAINNET_CHAIN_IDS` and the default-pin overload of `arUriToHttp` are deleted.
   - `next/image` hosts are generated from the plan's read gateways.
   - Ordered fallback and the "media unavailable" state are #102.

**Correction (15 Dec 2026, #102):** The env override `NEXT_PUBLIC_ARWEAVE_GATEWAY` / `ARWEAVE_GATEWAY` is removed. Storage service rows are the only source of read gateways for the app, indexer capture, and `next/image` hosts. A replay harness may still bind its own fixture gateway under a harness-owned variable.

8. **Single-request limit.**
   - A job item larger than the row's `maxSingleRequestBytes` (10 MiB) is refused before signing with a named cause. This covers evidence files, which have no cap today.
   - Chunked upload is out of scope.

9. **Irys is removed:** `@irys/*`, `adapters/irys-solana/`, its chokepoint, `ethers` (only `irys-client.ts` imports it) and `upload-with-retry.ts`.

10. **Non-custody holds by construction** (Context 3).
    - **Funds:**
      - The deposit is a native transfer from the user's wallet straight to Turbo's deposit address, signed by the user.
      - Credit lands on the sender's own address at Turbo (Context 7). Any remainder, including the 11/10 buffer, stays the user's Turbo credit under Turbo's terms.
      - Kargain has no address in this flow, no server step, no float, no subsidy, and no credit sharing (`x-paid-by`).
    - **Keys:**
      - Kargain never sees or stores a user key.
      - What it keeps in the browser is a public key per EVM address, and records holding tx ids.
      - The throwaway photo key holds no funds and pays for nothing. It never leaves memory and never reaches storage or the network. It can sign only those photo bytes; the user-signed metadata names the photo ids and so binds them.
    - **Payments:**
      - Every deposit is a wallet prompt that the user approves.
      - Before the prompt, the UI shows the amount in the native token, the recipient (Turbo, with the pinned address), that the credit is held by Turbo under the user's address, and that Turbo credits are not refundable (Context 18).
      - Kargain's automatic actions are reads and a free `POST` that reports the user's own tx id for credit. They move no money.
      - On 402, or when the price changes, the user is asked again. Kargain never pays silently.

**Executable model** (`storage-automaton.mjs`). Owners run as generators against a simulated chain (EVM and SVM), wallet, Turbo payment and upload services, and browser storage with Web Locks.

- **Scenarios (76):**
  - Two credit behaviours: credit only on resubmission, and background credit.
  - Service lag, submit 5xx, partial and enough balance, wallet reject.
  - Tab closed in the prompt: tx released later, or never signed.
  - Two tabs, free tier granted later, free tier revoked between quote and post.
  - Lost upload ack, with and without duplicate charging, network failures.
  - EVM speed-up, cancel, cancel followed by a shallow reorg, and a wallet-queued dApp tx.
- **Result:** with a crash injected after every mutation (store write, wallet send, deposit submit, upload post), 610 runs, 0 red.
- **Properties:**
  - P1: no deposit sent while an earlier one is open and both land.
  - P2: every landed deposit is credited.
  - P3: no item is charged twice.
  - P4: the job finishes.
  - P5: the accepted ids equal the signed ids, and the metadata reference resolves.
  - P6: deposit count bound.
- **12 planted defects, all red:** D1, D2, D3, D4, D5; clear on not-found; re-post without the status check (P3 under duplicate charging); EVM intent matching any tx; gross rate without a forward quote; SVM not-sent before `lastValidBlockHeight`; cancelled at one confirmation (red under reorg); ending the job on a pending deposit.
- **Residuals:**
  - (a) An EVM wallet that holds a signed deposit for more than 30 min, then broadcasts it, causes a double payment. Both deposits are credited, so nothing is lost.
  - (b) A crash between the photo posts and the metadata post re-signs the photos on the next visit under a new throwaway key. Photo items are free, so nothing is paid twice; the earlier items stay unreferenced.

**Testnet retention: the ar.io Testnet Sandbox for all testnet rows** (maintainer decision, 27 Nov 2026; consequences reviewed the same day).
- **Why:** testnet runs the same code and the same deposit path as mainnet, and needs no storage tokens inside the free tier.
- **Cost:** media is purged after ~3 days, shorter than every protocol window (Context 19). Covered by three items:
  - metadata snapshots, so indexed fields survive the purge and replay never fetches (#101);
  - an explicit "media unavailable" state (#102);
  - full-window lifecycle e2e on local chains with a simulated storage service (#103).
- **Not chosen: a Kargain-run testnet gateway.** It would be a new service to operate, and would make Kargain the host of testers' photos, only for testnet.
- **Not chosen: Irys devnet.** Its 60 days are shorter than the worst window (30 d auction + 45 d protection), and it keeps a second SDK alive.
- **Not possible: production Turbo with its free tier.** Evidence files over its per-item free limit (107 520 bytes) must be paid, and testnet tokens cannot pay it.

## One rejected alternative and why

**Irys L1 via `uploader.irys.xyz`.**
- It keeps the Irys SDK and ETH/SOL payment.
- It moves new data off Arweave. The maintainer rejected that.
- It would also turn `ar://` into a misnomer that every Arweave gateway and tool stops resolving.

Also considered:
- **everPay / ArSeeding:** a second ledger that the user must fund first.
- **`@permaweb/bundlers`:** AO funding.
- **Akord:** sunset on Arweave, moved to Walrus.
- **loaded-turbo-api:** Turbo-compatible API but off-chain S3, not Arweave.
- **Turbo credit sharing (`x-paid-by`) for top-level photo items:** the user would grant spending rights over their credit to a key held by the Kargain page, and a standing approval would live at Turbo. That breaks Context 3; throwaway-signed free photo items already give one user prompt (metadata only).
- **A self-run bundler:** Kargain would take users' payments and hold an AR float to post their data, which breaks Context 3. The only public code is also the 2024 upload service, with no payment service.
- **x402 (USDC, Base):** Turbo's raw x402 route signs with Turbo's key, so items would not be the user's. USDC is also not the native gas token.

## Consequences

**Code**

| File | Change |
|---|---|
| `lib/storage/storage-upload-plan.ts` (from `irys-upload-plan.ts`) | Service rows and namespace rows per Decision 2; named refusals; delete `IRYS_*` |
| `lib/storage/turbo-http.ts` (new) | Sole Turbo transport; typed unions for balance, free, price, token price, info, submit (3 variants + not-found/unavailable), post (200/202/402/413/other), status (exists/absent/unavailable) |
| `lib/storage/storage-deposit.ts` (from `irys-deposit.ts`) | Decision 5 automaton; drop `uploader.tokenConfig.minConfirm` |
| `lib/storage/storage-deposit-record.ts` (from `irys-deposit-record.ts`) | v2 key and entries; three-state reader; v1 key deletion |
| `lib/storage/data-item-signers.ts` (new) | EVM, Solana and throwaway signers; pubkey cache; contract-wallet refusal |
| `lib/storage/storage-upload.ts` (from `irys-client.ts`) | Upload job (Decision 4); photo items; status-checked retries |
| `lib/storage/storage-upload-estimate.ts` (from `irys-upload-estimate.ts`) | Per-item price from signed sizes; banner estimate keeps `formatUploadSize` / `sumFileBytes` |
| `lib/storage/ar-gateway.ts`, `next-image-config.ts` | Gateway by service row; D7 fix; hosts per Decision 7 |
| `lib/passport/upload-passport-metadata.ts`, `upload-evidence.ts`, `lib/kar-pro/upload-kar-pro-metadata.ts` | Callers of the job; one deposit per action |
| `hooks/use-irys-deposit-ports.ts` → `use-storage-deposit-ports.ts` | Ports: EVM send, switch, confirm (+finalized check), nonce read, intent search; SVM defaults |
| Deleted | `irys-bundler-deposit-post.ts`, `upload-with-retry.ts`, `adapters/irys-solana/*`, `@irys/*`, `ethers` |
| `lib/architecture/chokepoints.ts` | Replace `irys-upload-plan`, `irys-deposit`, `irys-solana-adapter` with `storage-upload-plan`, `storage-deposit`, `turbo-transport` and their guard tests |
| Docs | `SPEC.md:1129`; `docs/architecture/overview.md:16`, `:30`; `docs/design-spec.md:243`, `:361`; `AGENTS.md:62`; privacy page (`app/(public)/privacy/page.tsx:98`, processor name). SPEC lines 91, 881 and 1151 say "Arweave" and stay |

**Tests**
- A port of `storage-automaton.mjs` that drives the real owners against the simulated world, including the 12 planted defects. Each defect must be red.
- Recorded-response unit tests for `turbo-http`.
- Signer tests: an EVM item verifies, and the cached pubkey derives the address. A Solana type-4 item verifies.
- Policy tests for the three chokepoints.

**Acceptance probes**
- e2e on the sandbox for each testnet row:
  - photo items and the metadata posted and served by `ar-io.dev`; `next/image` renders a photo;
  - a user-signed evidence file over the per-item free limit (5–10 MiB), so a deposit runs → `creditedTransaction`, and the file is served.
- If `ethereum` on Sepolia is refused, that row declares no deposit token. That is a data change plus a named refusal.

**Indexer** (measured on `80b9cd9`)
- `lib/storage/ar-gateway.ts` is in the Ponder indexing closure: `src/index.ts:40` → `src/lib/ponder-kar-pro-metadata.ts:2`, and `src/lib/ponder-passport-metadata.ts:4` → `lib/passport/index-passport-metadata.ts:2`.
- Decision 7 changes that file, so the implementation is a new indexing identity (`scripts/lib/ponder-executable-fingerprint.ts:5–9`). Its deploy is a new schema and a full backfill under ADR 0016. The implementation PR states the reindex, and the deploy is recorded in `docs/ops/deploys/`.
- EVM handlers fetch metadata during indexing with the global `fetch` (`lib/passport/index-passport-metadata.ts:31`, `src/lib/ponder-kar-pro-metadata.ts:36`). Ponder's RPC cache does not hold these responses, so the backfill fetches again, through the new row gateway.
- `ar-io.dev` does not serve Irys-devnet items. On testnet, EVM records uploaded before the switch lose their indexed metadata fields: VIN, make, model, cover photo, KarPro slug and location. No `vin_index` row is written for them, so `duplicateVin` reads `false` (`src/lib/ponder-passport-metadata.ts:87`, `:97–115`).
- SVM keeps the snapshots it captured at ingest (`lib/svm/capture-metadata-at-ingest.ts:1–3`, ADR 0005), so SVM rows are not affected.
- **Accepted for testnet only** (maintainer decision, 2 Dec 2026):
  - Irys devnet keeps items about 60 days (Context 4), so these records lose their media anyway.
  - Mainnet has no storage row (Context 5), so no mainnet record predates the switch, and mainnet items are permanent on Arweave.
- The dependency itself remains: a gateway failure during any later backfill empties these fields silently (`src/lib/ponder-kar-pro-metadata.ts:48–50`, `lib/passport/index-passport-metadata.ts:32`, `:53–54`). #101 removes it, and is a mainnet precondition below.

**Before mainnet opens (§7.6)**
- Smoke on `turbo-ardrive` with a funded test wallet.
- Top-level photo ids resolve on `turbo-gateway.com` and, after settlement, on `arweave.net`.
- `/tx/{id}/status` reaches `FINALIZED`.
- #101 is merged: Ponder replay and SVM rebuild with the network blocked reproduce identical rows.

**Provider monitoring:** daily read-only canaries check pinned deposit addresses, gateways, prices and free tier, and open a maintainer issue on drift (#104).

**Open risk:** one operator. No second paid Arweave upload service with native ETH/SOL payment exists today, and Turbo's service source is no longer public. The signed bytes are portable to any ANS-104 bundler, so leaving Turbo means changing one plan row and the transport.

**Out of scope**
- Moving Irys-devnet media.
- The Vincent dataset on Irys testnet (`lib/passport/vincent-dataset.ts:19–20`). Its exit plan is recorded in #104.
- Chunked uploads over 10 MiB.
- A "permanent" badge from `/status`.
- A missing-media state in `ContentImage`.
- Persisting signed jobs across reloads (residual b).
- Fiat.

## Status

Accepted. The maintainer’s merge of this ADR PR is the acceptance.
