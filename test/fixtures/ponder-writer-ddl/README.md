# Ponder writer DDL fixtures (ADR 0021 reader harness)

Recorded for issue #133 from a live Ponder schema create.

## How to (re)record

```bash
# Previous-identity shape + derived ADR 0021 shape (harness PR):
./scripts/record-ponder-writer-ddl.sh --ref 20d02d39 --shape both

# Implementation PR (#131): live dump of the post shape from that tree, then
# compare shape (not text) to the committed post fixture:
./scripts/record-ponder-writer-ddl.sh --ref HEAD --shape post
pnpm exec node --import tsx --test test/ponder-writer-ddl-shape.test.ts
```

The script pins Ponder to the given git ref (detached worktree), refuses when
that ref's `pnpm-lock.yaml` differs from the installed lockfile, dumps
`passport` and `verifier` only, and normalizes: `__SCHEMA__` placeholder,
strip triggers / SET / indexes, stable header (no ref/provenance). Primary key
and `passport.last_metadata_change_at`'s type come from the dump/catalog —
absence is an error. Provenance (ref, date) lives in this README and PR Evidence.

`#131` matches a live `--shape post` recording to the committed post fixture by
**shape** (column names, types, defaults, nullability, primary key — order
independent), via `test/ponder-writer-ddl-shape.test.ts`. That check is green
on the committed pre/post `passport` tables and red on planted mismatches
(missing column, wrong type/default, nullable).

## Previous-identity shape (pre-0021)

`pre-0021-passport-verifier.sql` — schema-only dump at ref `20d02d39` (ADR 0021
merge tip, recorded 2026-12-14). Bigint columns are `numeric(78,0)` as Ponder
0.18.2 maps `t.bigint()`.

## ADR 0021 shape (post-0021)

`post-0021-passport-verifier.sql` — the previous-identity dump plus
`verifier.last_metadata_change_at` typed as Ponder types
`passport.last_metadata_change_at` (`numeric(78,0) DEFAULT 0 NOT NULL`).
#131 re-records with `--shape post` from its own Ponder and compares shape.

## SVM projection

Use repository `svm-ingest/db/projection-schema.sql` as-is (not copied here).
