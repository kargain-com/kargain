# Ponder writer DDL fixtures (ADR 0021 reader harness)

Recorded for issue #133 against commit `20d02d39` (ADR 0021 merge tip).

## Previous-identity shape (pre-0021)

`passport` and `verifier` physical columns as Ponder creates them at that
commit (`ponder.schema.ts`: passport has `last_metadata_change_at`; verifier
does not).

```bash
# 2026-12-14 — derive CREATE TABLE from ponder.schema.ts physical names at 20d02d39
# (passport + verifier only; no live Ponder migrate). Applied under harness
# Postgres and checked with:
#   psql "$METADATA_CAPTURE_DATABASE_URL" -c '\d kargain.passport'
#   psql "$METADATA_CAPTURE_DATABASE_URL" -c '\d kargain.verifier'
```

Files: `pre-0021-passport-verifier.sql`.

## ADR 0021 shape (post-0021)

Same tables with `verifier.last_metadata_change_at BIGINT NOT NULL DEFAULT 0`
(typed as on `passport`). File: `post-0021-passport-verifier.sql`.

## SVM projection

Use repository `svm-ingest/db/projection-schema.sql` as-is (not copied here).
