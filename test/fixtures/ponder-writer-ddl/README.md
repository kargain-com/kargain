# Ponder writer DDL fixtures (ADR 0021 reader harness)

Recorded for issue #133 from a live Ponder schema create.

## How to (re)record

```bash
# Previous-identity shape + derived ADR 0021 shape (harness PR):
./scripts/record-ponder-writer-ddl.sh --ref 20d02d39 --shape both

# Implementation PR (#131): live dump of the post shape from that tree, then
# diff against the committed post file:
./scripts/record-ponder-writer-ddl.sh --ref HEAD --shape post
git diff --exit-code test/fixtures/ponder-writer-ddl/post-0021-passport-verifier.sql
```

The script pins Ponder to the given git ref (detached worktree), dumps
`passport` and `verifier` only, and normalizes: `__SCHEMA__` placeholder,
strip triggers / SET / indexes, stable header. Running it must reproduce the
committed `*.sql` files byte for byte (`git diff --exit-code` on those paths).

## Previous-identity shape (pre-0021)

`pre-0021-passport-verifier.sql` — schema-only dump at ref `20d02d39` (ADR 0021
merge tip). Bigint columns are `numeric(78,0)` as Ponder 0.18.2 maps `t.bigint()`.

## ADR 0021 shape (post-0021)

`post-0021-passport-verifier.sql` — the previous-identity dump plus
`verifier.last_metadata_change_at` typed as Ponder types
`passport.last_metadata_change_at` (`numeric(78,0) DEFAULT 0 NOT NULL`).
#131 re-records with `--shape post` from its own Ponder; the recording must match.

## SVM projection

Use repository `svm-ingest/db/projection-schema.sql` as-is (not copied here).
