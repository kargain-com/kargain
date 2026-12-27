# Six-program in-place upgrade (ADR 0026)

Maintainer operation. This page does not send a transaction. The command below
prints its plan on `--dry-run` and writes on a live run.

Callee before caller, same program ids:

1. `kar_pro_pass`
2. `kar_pro_staking`
3. `kar_passport`
4. `kar_gateway`
5. `kar_fixed_price`
6. `kar_ascending`

After each program the operation checks that the program id is unchanged, the
on-chain digest matches the shipping ELF, and capacity still holds the artifact.
A failed step re-upgrades the previous ELF of that program and of every program
already upgraded in this operation, in reverse order. Immediately after the
sixth program, `SetGuardian` moves the guardian of both sale programs to the
public key named on the command line.

`--no-auto-extend` stays. If a new artifact does not fit, extension is a
separate maintainer-approved step at 125 % of that artifact.

The operation learns already-upgraded programs from chain digests. Before the
first change it saves the six binaries that are on chain, once, in
`--previous-dir`. A later run never replaces those files. A rerun after an
interruption skips a program whose digest already matches the shipping ELF and
writes the evidence for that program. `--rollback` re-upgrades the saved
binaries, checks the chain, and restores the evidence.

The command has one mode. It reads program ids from the commercial registry and
accepts only the registered deployer.

Before the upgrade, count the payment-token records of both sale programs on
Devnet through the keyless public endpoint. The expected number is zero. A
non-zero count stops the upgrade: a token lot opened before this change could
hold its escrow at an address other than the associated token account.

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

## Dry run (Devnet, registered upgrade authority)

```bash
pnpm svm:upgrade -- --six --dry-run \
  --rpc https://api.devnet.solana.com \
  --deployer-keypair <upgrade-authority-keypair-path> \
  --mode-authority-keypair <sale-config-authority-keypair-path> \
  --guardian <guardian-public-key> \
  --previous-dir <durable-previous-binaries-dir> \
  --evidence deployments/svm-40168.json
```

## Live upgrade

```bash
pnpm svm:upgrade -- --six \
  --rpc https://api.devnet.solana.com \
  --deployer-keypair <upgrade-authority-keypair-path> \
  --mode-authority-keypair <sale-config-authority-keypair-path> \
  --guardian <guardian-public-key> \
  --previous-dir <durable-previous-binaries-dir> \
  --evidence deployments/svm-40168.json
```

## Rollback

```bash
pnpm svm:upgrade -- --six --rollback \
  --rpc https://api.devnet.solana.com \
  --deployer-keypair <upgrade-authority-keypair-path> \
  --mode-authority-keypair <sale-config-authority-keypair-path> \
  --previous-dir <durable-previous-binaries-dir> \
  --evidence deployments/svm-40168.json
```

The guardian argument is a public key. The command never takes a guardian
keypair. `SetGuardian` is signed by the sale-program config authority.

Commercial shipping artifacts come from `svm/target/deploy-v3`.
