# ADR 0026 — Solana Devnet six-program upgrade

Operation run on 27 December 2026 from source
`155ddeff9fb97437b801fbc61fa27edea8141754` (clean tree, equal to `origin/master`).
Same program ids, same upgrade authority, same registry rows, same ingest floors.

The live run started at `2026-12-27T16:02:56Z` and finished at
`2026-12-27T16:05:21Z` with exit 0.

## Programs

| Program | Bytes | SHA-256 | Last deployed slot |
|---------|------:|---------|--------------------|
| kar_pro_pass | 164440 | `b0e833f40a902c8da486021f37475c2946768f7fceb20efeaa37885ec7c40ee9` | 537720590 |
| kar_pro_staking | 113928 | `9a5007f796e68541e03090c321228a7d92d4e75a72e7976b1875f25fc95933cc` | 537720703 |
| kar_passport | 290864 | `08540d430777bea7afc130d96dc7b3ae84f8581d615e6694d23e9c64d986139d` | 537720779 |
| kar_gateway | 259928 | `84b3e215e9794b1e41bce90d8c671bd0f237bca51d06ca9ce96175a94840cced` | 537720856 |
| kar_fixed_price | 353464 | `fd67de124d1ee36d54ed4abb21f9a353144098cd83a86ca277c00e53c5c8e2a9` | 537720974 |
| kar_ascending | 388648 | `de8e77e4eb9775a7db87470e24f2c219ef473f8a3bb31b02dde5acb2c3cd4c26` | 537721059 |

Upgrade authority remained `65Qmw9zhpkjxJApmFngx3dxmGo2KiZ4kyJycLsWh4gU9`.

## Guardian

Before the live run, [`s8-e-devnet-bind-modes.md`](./s8-e-devnet-bind-modes.md)
recorded guardian `65Qmw9zhpkjxJApmFngx3dxmGo2KiZ4kyJycLsWh4gU9` on both sale
programs. The live output printed a `set_guardian` step for each sale program;
the guardian did not change. A read of both config accounts at
`2026-12-27T16:14:32Z` returned that same guardian and the same authority.

## After the run

`pnpm verify:svm-authority` at `2026-12-27T16:05:24Z`: six of six evidence
rows matched on-chain Authority.

`pnpm verify:svm-binary-identity` at `2026-12-27T16:05:28Z`: six of six
digests matched the shipping ELFs from source `155ddeff`, padding 0.

Deployer balance after the run: `19.427871574` SOL. No upgrade buffer remained
open for the deployer.
