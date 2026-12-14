# Ponder writer DDL fixtures (ADR 0021 reader harness)

Recorded for issue #133 from a live Ponder schema create.

## Previous-identity shape (pre-0021)

`passport` and `verifier` only — schema-only dump of the tables Ponder creates
at the ADR 0021 merge tip (`20d02d39`). Bigint columns are `numeric(78,0)` as
Ponder 0.18.2 maps `t.bigint()`.

```bash
# 2026-12-14 — ./scripts/record-ponder-writer-ddl.sh
# Live Ponder on harness Postgres :55436; schema k_ccc… (40 hex).
# pg_dump -U ponder -d kargain_ponder --schema-only \
#   -t <schema>.passport -t <schema>.verifier
# Triggers / Ponder-internal functions stripped; tables + primary keys kept.
```

File: `pre-0021-passport-verifier.sql` (`__SCHEMA__` placeholder).

## ADR 0021 shape (post-0021)

The previous-identity dump plus `verifier.last_metadata_change_at numeric(78,0)
DEFAULT 0 NOT NULL`, typed as Ponder types `passport.last_metadata_change_at`.
The implementation PR (#131) re-records this from its own Ponder; the recording
must match.

File: `post-0021-passport-verifier.sql`.

## SVM projection

Use repository `svm-ingest/db/projection-schema.sql` as-is (not copied here).
