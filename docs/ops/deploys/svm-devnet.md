# Solana Devnet — standing deploy runbook

Standing operating rules for upgradeable programs on Solana Devnet. **This file
owns upgrade-authority policy** and the current procedures that can still run.

Normative hot-role split: SPEC §I.13.8 (`upgrade authority` ≠ gateway config authority).

## Upgrade authority (S4–S9)

**On-chain upgrade authority = deployer** for the whole testnet port through **S9**. Same pattern as EVM `.env` roles:

| Env | Role |
|-----|------|
| `SOLANA_DEPLOYER_PRIVATE_KEY` | Secret that pays SOL and signs deploy/init (≈ `DEPLOYER_PRIVATE_KEY`) |
| `SOLANA_UPGRADE_AUTHORITY` | **Must equal** the pubkey of that secret (S4–S9) |
| `SOLANA_FORFEIT_RECIPIENT` | Public forfeit sink (≈ `FORFEIT_RECIPIENT`) |
| `SOLANA_GATEWAY_AUTHORITY` | Empty → deployer pubkey (gateway config) |

Upgrade, dry-run, init and extend **refuse** when `SOLANA_UPGRADE_AUTHORITY` ≠ deployer pubkey. Do not invent a session-only UA keypair outside `.env`. Do not hand off to an unreachable pubkey. Do **not** invent Squads at S9 without maintainer signers — Squads/48h = §7.6 Phase 2.

**Forbidden:** `--skip-new-upgrade-authority-signer-check` (locks programs when the new authority cannot co-sign — X3 and Y5-frozen abandon).

**Mainnet §7.6 Phase 2:** co-signed handoff / revocation of upgrade authority (and cold gateway config) — not a testnet default. Until then, retain deployer UA.

The upgrade, init, bind and extend commands materialize the deployer key and
delete the temporary folder on every exit. A check that needs only the public
key uses `solanaDeployerPubkeyFromEnv` and writes no file.

## First deploy of a new network

A new network is a commercial-registry change. After the six program accounts
exist under the ids the registry will carry:

1. Build shipping artifacts: `pnpm svm:build-artifacts -- --purpose upgradeable_ship`
2. Deploy each ELF with the upgradeable loader, `--upgrade-authority` and
   `--keypair` set to the deployer, `-u` set to the cluster RPC. Do not change
   the global Solana CLI config.
3. `pnpm svm:init -- --rpc <url>` — passport and gateway
4. `pnpm svm:s5-init -- --rpc <url>` — staking, pass, passport staking bind
5. `pnpm svm:init-modes -- --rpc <url>` — both sale programs
6. `pnpm svm:bind-modes -- --eid 40168 --rpc <url> --live` — passport binding
7. `pnpm svm:pathway-init` — bridge pathway

An existing commercial id is upgraded only by [`svm-six-program-upgrade.md`](./svm-six-program-upgrade.md).

## Evidence honesty

`pnpm verify:svm-authority` runs **at any time** over the program rows the evidence lists (each with a `programId`). Every such row’s `upgradeAuthority` must equal on-chain ProgramData Authority (sole owner: `scripts/lib/assert-svm-upgrade-authority.ts`). Incomplete commercial census is printed as a **summary** (`checked N of 6; incomplete: missing programId: …` and/or `missing deploySlot: …`) — same predicate as ingest (`programId` + `deploySlot`); it does **not** refuse. Full six-program census is the condition to **enable svm-ingest**, not to verify authority. Do not keep a live `plannedFinalUpgradeAuthority` field.

The verify reads ProgramData over JSON-RPC. It does not need a Solana CLI key.

## Program upgrade

The current operation is [`svm-six-program-upgrade.md`](./svm-six-program-upgrade.md).
The ADR 0026 Devnet result is [`svm-adr0026-devnet-upgrade.md`](./svm-adr0026-devnet-upgrade.md).

## Related

- Local A→B transfer lab only: [`svm/scripts/prove-upgradeable-deploy.sh`](../../../svm/scripts/prove-upgradeable-deploy.sh)
- Evidence: `deployments/svm-40168.json` (gitignored)
- Past records: [`archive/`](./archive/)
