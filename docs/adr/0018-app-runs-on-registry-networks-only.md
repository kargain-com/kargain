# 0018 — The app runs on registry networks only; the local Hardhat chain is tooling

## Context

Measured on `c1ad1eb`.

[ADR 0002](./0002-commercial-active-sole-runtime-source.md) makes `COMMERCIAL_ACTIVE` the only runtime source of network identity. The local Hardhat chain (`31337`) has no registry row by design (choke-point `ponder-read-namespaces`, `lib/architecture/chokepoints.ts:897`), and #26 removed the app's last address source for it.

What is left of an app mode on `31337`:

- `NEXT_PUBLIC_ENABLE_LOCAL_CHAIN=1` adds viem `hardhat` to `kargainChains` (`lib/web3/supported-chains.ts:13–17`). From there it reaches the wagmi chains and transports (`lib/web3/wagmi-config.ts:9`, `:13`), the EVM switch targets (`lib/web3/chain-selector-state.ts:206`) and the `?chain=` write-chain filter (`lib/web3/chain-context.ts:57`). A fallback RPC for `31337` sits in `lib/web3/supported-chains.ts:98`.
- Every namespace door resolves through the registry. On `31337`, `resolveEvmChain` returns `unresolved_namespace` (`lib/web3/commercial-active.ts:496–499`), so every door and chrome seam soft-disables. A wallet can switch to `31337`, and nothing can be read or written there. The mode is offered and cannot work.
- Rules and docs still present it as supported:
  - choke-point `eip155-chain-doors`: "keep Hardhat 31337" and "adapter keeps WriteUnion for Hardhat" (`lib/architecture/chokepoints.ts:475`);
  - [ADR 0007](./0007-eip155-chain-doors.md) Consequences: "Hardhat `31337` stays on the private write-union path";
  - `lib/web3/active-account-provider.tsx:166`, `lib/web3/supported-chains.ts:77`, `:131`;
  - README "Local chain (31337)" (`README.md:102–111`), `scripts/dev-local.sh:88–93`, `scripts/lib/print-local-env.ts:8–9`, `.env.example:41–46` and `:117–120`, SPEC Appendix A (`docs/contracts/SPEC.md:1442`).
- The flag is a deploy input. `lib/web3/supported-chains.ts` is in the Ponder indexing closure (`src/lib/ponder-kar-pro-metadata.ts:2` → `lib/storage/ar-gateway.ts:1–4` → `lib/web3/chain-context.ts:22` → `lib/web3/chain-selector-state.ts:16`). So the key is in the indexing env census as `local` (`scripts/lib/ponder-indexing-env-census.ts:37`), and the deploy preflight refuses it when set (`test/deploy-preflight.test.ts:486`).

The local chain itself is in use and stays:

- the Hardhat suites and `pnpm deploy:local` → `deployments/31337.json`;
- local Ponder: `PONDER_ENABLE_LOCAL`, `LOCALHOST_CHAIN_ID` (`lib/web3/local-chain.ts:5`, `scripts/lib/ponder-env.ts:278`, `:377`, `src/lib/ponder-read-namespaces.ts:16–17`);
- the strict e2e harness (`scripts/e2e-local.sh`, a CI job), which drives contracts and the indexer, not the Next.js app;
- the long-window e2e of #103, which drives owners in the harness, not the app.

Solana has no app local mode: the app reaches Solana only through its registry row.

## Decision

1. **The app runs only on networks that have a `COMMERCIAL_ACTIVE` row, on every VM.** No flag, env key or address source adds a network to the app.
2. **The wagmi write-union equals the EVM rows of the registry.** Owner: `lib/web3/supported-chains.ts`. The policy behind choke-point `eip155-chain-doors` checks both directions: every EVM row is a write-union member, and every write-union member is an EVM row. A planted `hardhat` member is red.
3. **`NEXT_PUBLIC_ENABLE_LOCAL_CHAIN` is removed.** No file reads it, and a policy is red on a read under `app`, `components`, `hooks` or `lib`. It leaves the indexing env census and becomes a removed key: the deploy preflight refuses it as `removed_env_key`, like the commercial start-block keys of [ADR 0016 §a](./0016-one-writer-schema-per-indexing-identity.md).
4. **`31337` is a tooling and indexer chain.** It serves the Hardhat suites, `pnpm deploy:local`, local Ponder, the strict e2e harness and harnesses that drive owners. `LOCALHOST_CHAIN_ID` keeps one owner. `scripts/lib/print-local-env.ts` prints only the `PONDER_*` keys.
5. **Supported local scope:**
   - app: `pnpm dev` against the registry networks;
   - contracts: `pnpm test`;
   - contracts with the indexer: `./scripts/dev-local.sh` and `pnpm test:e2e`.

This amends the last sentence of ADR 0007 Consequences. ADR 0007 itself is not edited.

## One rejected alternative and why

A local registry row for `31337` built from `deployments/31337.json`. Rejected:

- it brings back a runtime address source outside the committed registry, which ADR 0002 and #26 removed;
- deploy manifests are gitignored deploy-machine evidence, not part of the runtime graph;
- a registry row is commercial identity: it would reach the network picker, the label owner and the Ponder read namespaces, and choke-point `ponder-read-namespaces` forbids a localhost id in the registry (`lib/architecture/chokepoints.ts:897`).

## Consequences

- **Removed:** `hardhat` and the flag from `kargainChains`; the `31337` fallback RPC; the flag's census row; the app lines of `print-local-env.ts`; the Hardhat clauses of `eip155-chain-doors`; the app's local-chain sections of the README, `dev-local.sh`, SPEC Appendix A and `.env.example`.
- **Unchanged behaviour on 84532, 11155111 and Solana Devnet.** With the flag unset, `kargainChains` is already `[baseSepolia, sepolia]` (`lib/web3/supported-chains.ts:15–17`). The flag is never set on the server, because the preflight refuses it.
- **Indexing identity changes.** `lib/web3/supported-chains.ts` is in the indexing closure, so the implementation changes the indexing identity. The next Ponder deploy creates a new schema and backfills it ([ADR 0016 §c, §h](./0016-one-writer-schema-per-indexing-identity.md)). No manual drop and no separate reindex decision. Rows on commercial chains keep their meaning.
- **Not decided here.** `lib/web3/protocol-address.ts:148–153` gives an unregistered, non-reserved namespace the EVM checksum, with the local path as the stated reason (`:7`, `:168`). Whether that becomes a named absence is an ingress question for #27. Here only the wording changes: the comment states the behaviour, without the retired reason.
- **Later steps extend this.** A new EVM registry row (mainnet included) adds its write-union member in the same PR, and the two-way policy fails until it does. A second local VM for the app is not a mode: local runs of either VM go through harnesses that drive owners (#103). A tooling network table for deploy ids (#34) may take `LOCALHOST_CHAIN_ID` without touching the app.

## Status

Accepted. The maintainer’s merge of this ADR PR is the acceptance.
