# Commercial program in-place upgrade

Maintainer operation. This page does not send a transaction. The command
prints its plan on `--dry-run` and writes on a live run.

Callee before caller, same program ids:

1. `kar_pro_pass`
2. `kar_pro_staking`
3. `kar_passport`
4. `kar_gateway`
5. `kar_fixed_price`
6. `kar_ascending`

A run may name any subset with `--programs`. Selected programs still follow
that order. The default is all six.

After each program the operation checks that the program id is unchanged, the
on-chain digest matches the shipping ELF, and capacity still holds the artifact.
A failed step re-upgrades the previous ELF of that program and of every program
already upgraded in this operation, in reverse order.

`--no-auto-extend` stays. If a new artifact does not fit, extension is a
separate maintainer-approved step at 125 % of that artifact.

The identity of a program binary is the SHA-256 of its ELF image. ProgramData
padding is not part of that identity. `--previous-dir` belongs to one
operation. Before the first change the command saves the previous binary of
each program that will change, once. A later run never replaces those files.
A program whose chain binary already equals the artifact and whose record says
the same is skipped and stays out of the rollback set. When the chain has the
new binary and the record does not, and that program has no saved previous
binary, the previous binary is lost and the command refuses, including on
`--dry-run`. Before the first change it also refuses when the chain binary of
a selected program is neither the saved previous nor the new binary. A rerun
after an interruption skips a program whose digest already matches the
shipping ELF and writes the evidence for that program. `--rollback` re-upgrades
the saved binaries, checks the chain, and restores the evidence. Rollback does
not read `svm/target/deploy-v3`. `--rollback --dry-run` reads the chain and the
saved previous binaries, refuses when those binaries or the record from before
the upgrade are missing, and prints each program that would be restored and the
digest it would restore. It sends no transaction and writes no record.

The command reads program ids from the commercial registry. It materializes
the deployer key from `SOLANA_DEPLOYER_PRIVATE_KEY` and deletes that folder on
every exit, including `SIGINT`, `SIGTERM`, and `SIGHUP`. An interrupted command
stops its Solana child. `SOLANA_UPGRADE_AUTHORITY` is required and must equal
the deployer pubkey. The command never needs a default key of the Solana CLI.
A finished run and a rerun close leftover upgrade buffers.

`--dry-run` reads the chain and refuses what the live run would refuse: another
authority, too little capacity, too little SOL for the largest buffer, an
unclean tree, stale artifacts, a lost previous binary, or a `--previous-dir`
that belongs to another operation.

Changing a sale-program guardian is not part of this operation.

Before an upgrade that changes sale-program bytecode, count the payment-token
records of both sale programs through the keyless public endpoint. A non-zero
count stops the upgrade.

```bash
# kar-fixed-price discriminator kp_fptk\0, program id from the commercial registry
curl -sS https://api.devnet.solana.com \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"getProgramAccounts","params":["HmKV5QEVQLdpCiyQAvP4dpqPDBUedi35RSCcWL5XTxyu",{"encoding":"base64","dataSlice":{"offset":0,"length":0},"filters":[{"memcmp":{"offset":0,"bytes":"JyHxpEBbp5m"}}]}]}'

# kar-ascending discriminator kp_aptk\0
curl -sS https://api.devnet.solana.com \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"getProgramAccounts","params":["HMGnyNMFNi9Rjakrch3iAfmoNWRFK7DEBzsEyLiQNt74",{"encoding":"base64","dataSlice":{"offset":0,"length":0},"filters":[{"memcmp":{"offset":0,"bytes":"JyHxofTwfNP"}}]}]}'
```

## Dry run

```bash
pnpm svm:upgrade -- --dry-run \
  --rpc https://api.devnet.solana.com \
  --previous-dir <durable-previous-binaries-dir>
```

## Live upgrade

```bash
pnpm svm:upgrade -- \
  --rpc https://api.devnet.solana.com \
  --previous-dir <durable-previous-binaries-dir>
```

A subset:

```bash
pnpm svm:upgrade -- \
  --rpc https://api.devnet.solana.com \
  --previous-dir <durable-previous-binaries-dir> \
  --programs kar_passport,kar_gateway
```

## Rollback

A dry run of the rollback reads the chain and the saved previous binaries. It
refuses when `--previous-dir` has no saved binaries, or when the record from
before the upgrade is missing. It prints the programs that would be restored
and the digest of each saved binary. It sends no transaction, writes no
record, and does not read `svm/target/deploy-v3`.

```bash
pnpm svm:upgrade -- --rollback --dry-run \
  --rpc https://api.devnet.solana.com \
  --previous-dir <durable-previous-binaries-dir>
```

```bash
pnpm svm:upgrade -- --rollback \
  --rpc https://api.devnet.solana.com \
  --previous-dir <durable-previous-binaries-dir>
```

Commercial shipping artifacts come from `svm/target/deploy-v3`.
