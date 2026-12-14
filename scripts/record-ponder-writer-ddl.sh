#!/usr/bin/env bash
# Record passport + verifier DDL from a live Ponder schema create (issue #133).
# Owns its Postgres container and Ponder process; removes both on exit.
# Usage (from repo root): ./scripts/record-ponder-writer-ddl.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
# shellcheck source=lib/harness-postgres.sh
source "${ROOT}/scripts/lib/harness-postgres.sh"

PG_NAME="kargain-record-ponder-ddl-pg"
PG_PORT=55436
PG_PASSWORD=test
PONDER_PORT=42136
SCHEMA="k_cccccccccccccccccccccccccccccccccccccccc"
OUT_DIR="${ROOT}/test/fixtures/ponder-writer-ddl"
WORKDIR="$(mktemp -d "${TMPDIR:-/tmp}/kargain-record-ddl.XXXXXX")"
HARDHAT_PID=""
PONDER_PID=""
STARTED_PG=0

cleanup() {
  if [[ -n "${PONDER_PID}" ]] && kill -0 "${PONDER_PID}" 2>/dev/null; then
    kill -TERM -"${PONDER_PID}" 2>/dev/null || kill -TERM "${PONDER_PID}" 2>/dev/null || true
    wait "${PONDER_PID}" 2>/dev/null || true
  fi
  if [[ -n "${HARDHAT_PID}" ]] && kill -0 "${HARDHAT_PID}" 2>/dev/null; then
    kill -TERM "${HARDHAT_PID}" 2>/dev/null || true
    wait "${HARDHAT_PID}" 2>/dev/null || true
  fi
  if [[ "${STARTED_PG}" == "1" ]]; then
    docker rm -f -v "${PG_NAME}" >/dev/null 2>&1 || true
  fi
  rm -rf "${WORKDIR}"
}
trap cleanup EXIT INT TERM

if ! command -v docker >/dev/null 2>&1; then
  echo "ERROR: docker is required" >&2
  exit 1
fi

echo "==> Starting Hardhat…"
pnpm hardhat node --hostname 127.0.0.1 --port 8545 >"${WORKDIR}/hardhat.log" 2>&1 &
HARDHAT_PID=$!
for _ in $(seq 1 30); do
  if curl -s -X POST -H 'content-type: application/json' \
    --data '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' \
    http://127.0.0.1:8545 >/dev/null 2>&1; then
    break
  fi
  sleep 1
done

echo "==> Deploying local…"
pnpm deploy:local >/dev/null
eval "$(node --import tsx "$ROOT/scripts/lib/print-local-env.ts")"
unset PONDER_KAR_PASSPORT_ADDRESS PONDER_KAR_PRO_PASS_ADDRESS PONDER_KAR_PRO_STAKING_ADDRESS \
  PONDER_FIXED_PRICE_CONSIGNMENT_ADDRESS PONDER_ASCENDING_CONSIGNMENT_ADDRESS \
  PONDER_USDC_ADDRESS PONDER_NATIVE_FEED_ADDRESS
export PONDER_ENABLE_LOCAL=1
export PONDER_LOCAL_ONLY=1
export PONDER_RPC_URL_31337=http://127.0.0.1:8545
export PONDER_START_BLOCK_31337=0
export PONDER_SQL_API_URL="http://127.0.0.1:${PONDER_PORT}"
unset PONDER_PGLITE_DIR

STARTED_PG=1
harness_postgres_start "${PG_NAME}" ponder "${PG_PASSWORD}" kargain_ponder "${PG_PORT}"
export DATABASE_URL="postgresql://ponder:${PG_PASSWORD}@127.0.0.1:${PG_PORT}/kargain_ponder"
export DATABASE_SCHEMA="${SCHEMA}"

echo "==> Starting Ponder (schema ${SCHEMA})…"
pnpm ponder:start --schema "${SCHEMA}" -p "${PONDER_PORT}" \
  >"${WORKDIR}/ponder.log" 2>&1 &
PONDER_PID=$!

READY=0
for _ in $(seq 1 120); do
  if curl -sf "http://127.0.0.1:${PONDER_PORT}/ready" >/dev/null 2>&1; then
    READY=1
    break
  fi
  sleep 1
done
if [[ "${READY}" != "1" ]]; then
  echo "ERROR: Ponder /ready not 200" >&2
  tail -n 80 "${WORKDIR}/ponder.log" >&2 || true
  exit 1
fi

echo "==> Dumping passport + verifier DDL…"
DATE="$(date -u +%Y-%m-%d)"
HEAD="$(git rev-parse --short HEAD)"
DUMP_RAW="${WORKDIR}/dump.sql"
docker exec "${PG_NAME}" pg_dump -U ponder -d kargain_ponder \
  --schema-only --no-owner --no-privileges \
  -t "${SCHEMA}.passport" -t "${SCHEMA}.verifier" \
  >"${DUMP_RAW}"

# Normalize schema name to __SCHEMA__ placeholder for harness apply.
sed "s/${SCHEMA}/__SCHEMA__/g" "${DUMP_RAW}" >"${OUT_DIR}/pre-0021-passport-verifier.sql"

# Post-0021: same dump + verifier.last_metadata_change_at typed as passport's column.
PASSPORT_TIME_TYPE="$(
  docker exec "${PG_NAME}" psql -U ponder -d kargain_ponder -Atc \
    "SELECT data_type || CASE WHEN numeric_precision IS NOT NULL THEN '(' || numeric_precision || ')' ELSE '' END
     FROM information_schema.columns
     WHERE table_schema = '${SCHEMA}' AND table_name = 'passport'
       AND column_name = 'last_metadata_change_at'"
)"
# Ponder maps bigint → numeric(78); information_schema may report numeric / 78.
if [[ -z "${PASSPORT_TIME_TYPE}" || "${PASSPORT_TIME_TYPE}" == "numeric()" ]]; then
  PASSPORT_TIME_TYPE="numeric(78)"
fi
# Prefer the exact udt from pg_catalog when present.
UDT="$(
  docker exec "${PG_NAME}" psql -U ponder -d kargain_ponder -Atc \
    "SELECT format_type(a.atttypid, a.atttypmod)
     FROM pg_attribute a
     JOIN pg_class c ON c.oid = a.attrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = '${SCHEMA}' AND c.relname = 'passport'
       AND a.attname = 'last_metadata_change_at' AND NOT a.attisdropped"
)"
if [[ -n "${UDT}" ]]; then
  PASSPORT_TIME_TYPE="${UDT}"
fi

python3 - <<PY
from pathlib import Path
pre = Path("${OUT_DIR}/pre-0021-passport-verifier.sql").read_text()
col = """    last_metadata_change_at ${PASSPORT_TIME_TYPE} DEFAULT '0'::numeric NOT NULL,
"""
# Insert before the closing paren of verifier CREATE TABLE.
marker = "CREATE TABLE __SCHEMA__.verifier"
idx = pre.find(marker)
if idx < 0:
    raise SystemExit("verifier CREATE TABLE not found in dump")
# Find the end of that statement's column list: last line before ");" of verifier.
end = pre.find(");", idx)
# Insert column before the closing );
body = pre[:end] + col + pre[end:]
Path("${OUT_DIR}/post-0021-passport-verifier.sql").write_text(body)
PY

cat >"${OUT_DIR}/README.md" <<EOF
# Ponder writer DDL fixtures (ADR 0021 reader harness)

Recorded for issue #133 from a live Ponder schema create.

## Previous-identity shape (pre-0021)

\`passport\` and \`verifier\` only — schema-only dump of the tables Ponder
creates at commit \`${HEAD}\` (tree matching \`20d02d3\` / ADR 0021 merge tip
for these tables).

\`\`\`bash
# ${DATE} — ./scripts/record-ponder-writer-ddl.sh
# Ponder ${HEAD}, postgres harness :${PG_PORT}, schema ${SCHEMA}
# pg_dump -U ponder -d kargain_ponder --schema-only \\
#   -t ${SCHEMA}.passport -t ${SCHEMA}.verifier
\`\`\`

File: \`pre-0021-passport-verifier.sql\` (\`__SCHEMA__\` placeholder).

## ADR 0021 shape (post-0021)

The previous-identity dump plus \`verifier.last_metadata_change_at\` typed as
Ponder types \`passport.last_metadata_change_at\` (\`${PASSPORT_TIME_TYPE}\`).
The implementation PR (#131) re-records this from its own Ponder; the
recording must match.

File: \`post-0021-passport-verifier.sql\`.

## SVM projection

Use repository \`svm-ingest/db/projection-schema.sql\` as-is (not copied here).
EOF

echo "==> Wrote ${OUT_DIR}/pre-0021-passport-verifier.sql"
echo "==> Wrote ${OUT_DIR}/post-0021-passport-verifier.sql"
echo "==> passport.last_metadata_change_at type: ${PASSPORT_TIME_TYPE}"
echo "==> Done."
