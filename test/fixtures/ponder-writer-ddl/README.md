# Ponder writer DDL fixtures (ADR 0021 reader harness)

Recorded for issue #133 from a live Ponder schema create.

## How to (re)record

```bash
# Previous-identity shape + derived ADR 0021 shape (harness PR):
./scripts/record-ponder-writer-ddl.sh --ref 20d02d39 --shape both

# Implementation PR (#131): live dump to its own path (derived fixture stays),
# then compare whole shape via the catalog check on harness Postgres:
./scripts/record-ponder-writer-ddl.sh --ref HEAD --shape post
# writes: test/fixtures/ponder-writer-ddl/live-post-from-ponder.sql (gitignored)
pnpm test:metadata-capture
# → metadata-capture-ponder-writer-ddl-shape.test.ts compares
#   live-post-from-ponder.sql ↔ post-0021-passport-verifier.sql
#   (both tables, every column + PK, from pg_catalog after APPLY)
```

The script pins Ponder to the given git ref (detached worktree), refuses when
that ref's `pnpm-lock.yaml` differs from the installed lockfile, dumps
`passport` and `verifier` only, and normalizes: `__SCHEMA__` placeholder,
strip triggers / SET / indexes, stable header (no ref/provenance). Primary key
and `passport.last_metadata_change_at`'s type come from the dump/catalog —
absence is an error. Provenance (ref, date) lives in this README and PR Evidence.

Shape match is **not** a text or provenance diff. Each side is applied to a
scratch schema on harness Postgres; the catalog is compared (`format_type`,
`pg_get_expr`, `attnotnull`, `pg_constraint`). Empty either side is red.
`test/metadata-capture-ponder-writer-ddl-shape.test.ts` (in `test:metadata-capture`)
proves derived post against itself green and planted mismatches red (missing /
extra column, wrong type or default, nullable, changed primary key).

## Previous-identity shape (pre-0021)

`pre-0021-passport-verifier.sql` — schema-only dump at ref `20d02d39` (ADR 0021
merge tip, recorded 2026-12-14). Bigint columns are `numeric(78,0)` as Ponder
0.18.2 maps `t.bigint()`.

## ADR 0021 shape (post-0021)

`post-0021-passport-verifier.sql` — the previous-identity dump plus
`verifier.last_metadata_change_at` typed as Ponder types
`passport.last_metadata_change_at` (`numeric(78,0) DEFAULT 0 NOT NULL`).

`live-post-from-ponder.sql` — #131 live recording path only; never overwrites
the derived post fixture.

## SVM projection

Use repository `svm-ingest/db/projection-schema.sql` as-is (not copied here).
