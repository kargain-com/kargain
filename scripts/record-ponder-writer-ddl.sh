#!/usr/bin/env bash
# Record passport + verifier DDL from a live Ponder schema create (issue #133).
# Owns its Postgres container and Ponder process; removes both on exit.
#
# Usage (from repo root):
#   ./scripts/record-ponder-writer-ddl.sh --ref <git-ref> --shape pre|post|both
#
# --ref   Git commit/tag whose tree is used to run Ponder (worktree; not the
#         working tree). Previous-identity recording pins 20d02d39.
# --shape pre   → test/fixtures/ponder-writer-ddl/pre-0021-passport-verifier.sql
#         post  → test/fixtures/ponder-writer-ddl/post-0021-passport-verifier.sql
#                 (live dump from that ref — for #131 when the column exists)
#         both  → write pre from the dump, then derive post by adding
#                 verifier.last_metadata_change_at typed as passport's column
#
# Normalization (placeholder, strip triggers/SET/indexes, stable header) lives
# only here. Running the script must reproduce the committed SQL files byte
# for byte (git diff --exit-code test/fixtures/ponder-writer-ddl/*.sql).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
# shellcheck source=lib/harness-postgres.sh
source "${ROOT}/scripts/lib/harness-postgres.sh"

REF=""
SHAPE=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --ref) REF="${2:-}"; shift 2 ;;
    --shape) SHAPE="${2:-}"; shift 2 ;;
    -h|--help)
      sed -n '2,20p' "$0"
      exit 0
      ;;
    *)
      echo "ERROR: unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

if [[ -z "${REF}" || -z "${SHAPE}" ]]; then
  echo "ERROR: usage: $0 --ref <git-ref> --shape pre|post|both" >&2
  exit 1
fi
case "${SHAPE}" in
  pre|post|both) ;;
  *)
    echo "ERROR: --shape must be pre, post, or both" >&2
    exit 1
    ;;
esac

REF_SHA="$(git rev-parse --verify "${REF}^{commit}")"
PG_NAME="kargain-record-ponder-ddl-pg"
PG_PORT=55436
PG_PASSWORD=test
PONDER_PORT=42136
SCHEMA="k_cccccccccccccccccccccccccccccccccccccccc"
OUT_DIR="${ROOT}/test/fixtures/ponder-writer-ddl"
WORKDIR="$(mktemp -d "${TMPDIR:-/tmp}/kargain-record-ddl.XXXXXX")"
WT="${WORKDIR}/wt"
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
  git worktree remove --force "${WT}" >/dev/null 2>&1 || rm -rf "${WT}"
  rm -rf "${WORKDIR}"
}
trap cleanup EXIT INT TERM

if ! command -v docker >/dev/null 2>&1; then
  echo "ERROR: docker is required" >&2
  exit 1
fi

echo "==> Worktree at ${REF_SHA}…"
git worktree add --detach "${WT}" "${REF_SHA}"
# Install is not required when node_modules is hoisted; prefer repo root modules
# via PATH but run ponder from the pinned tree so schema files match the ref.
cd "${WT}"
if [[ ! -d "${WT}/node_modules" && -d "${ROOT}/node_modules" ]]; then
  ln -s "${ROOT}/node_modules" "${WT}/node_modules"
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
eval "$(node --import tsx "${WT}/scripts/lib/print-local-env.ts")"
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

echo "==> Starting Ponder from ${REF_SHA} (schema ${SCHEMA})…"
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
DUMP_RAW="${WORKDIR}/dump.sql"
docker exec "${PG_NAME}" pg_dump -U ponder -d kargain_ponder \
  --schema-only --no-owner --no-privileges \
  -t "${SCHEMA}.passport" -t "${SCHEMA}.verifier" \
  >"${DUMP_RAW}"

PASSPORT_TIME_TYPE="$(
  docker exec "${PG_NAME}" psql -U ponder -d kargain_ponder -Atc \
    "SELECT format_type(a.atttypid, a.atttypmod)
     FROM pg_attribute a
     JOIN pg_class c ON c.oid = a.attrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = '${SCHEMA}' AND c.relname = 'passport'
       AND a.attname = 'last_metadata_change_at' AND NOT a.attisdropped"
)"
if [[ -z "${PASSPORT_TIME_TYPE}" ]]; then
  PASSPORT_TIME_TYPE="numeric(78,0)"
fi

export DUMP_RAW OUT_DIR SCHEMA PASSPORT_TIME_TYPE REF_SHA SHAPE
python3 - <<'PY'
from pathlib import Path
import os
import re

dump_raw = Path(os.environ["DUMP_RAW"]).read_text()
schema = os.environ["SCHEMA"]
out_dir = Path(os.environ["OUT_DIR"])
shape = os.environ["SHAPE"]
ref_sha = os.environ["REF_SHA"]
col_type = os.environ["PASSPORT_TIME_TYPE"]

normalized = dump_raw.replace(schema, "__SCHEMA__")

HEADER = (
    "-- Recorded from live Ponder via scripts/record-ponder-writer-ddl.sh\n"
    "-- Tables the capture reader reads only (passport, verifier).\n"
    f"-- ref {ref_sha}\n"
    "\n"
)

def extract_tables(raw: str) -> str:
    parts = [HEADER.rstrip() + "\n"]
    for table in ("passport", "verifier"):
        m = re.search(
            rf"CREATE TABLE __SCHEMA__\.{table} \((.*?)\n\);",
            raw,
            re.S,
        )
        if not m:
            raise SystemExit(f"missing CREATE TABLE __SCHEMA__.{table}")
        cols = m.group(1).strip("\n")
        parts.append(f"\nCREATE TABLE __SCHEMA__.{table} (\n{cols}\n);\n")
        parts.append(
            f"\nALTER TABLE ONLY __SCHEMA__.{table}\n"
            f"    ADD CONSTRAINT {table}_pkey PRIMARY KEY (id);\n"
        )
    return "".join(parts) + "\n"

def derive_post(pre_sql: str) -> str:
    """Add verifier.last_metadata_change_at typed as passport's column."""
    marker = "CREATE TABLE __SCHEMA__.verifier ("
    idx = pre_sql.find(marker)
    if idx < 0:
        raise SystemExit("verifier table missing in pre SQL")
    end = pre_sql.find("\n);", idx)
    if end < 0:
        raise SystemExit("verifier CREATE TABLE end not found")
    body = pre_sql[idx:end]
    if "last_metadata_change_at" in body:
        raise SystemExit(
            "pre shape already has verifier.last_metadata_change_at — "
            "use --shape post against the implementation ref instead of --shape both"
        )
    # Ensure trailing comma on the last column line.
    lines = body.splitlines()
    last = lines[-1].rstrip()
    if not last.endswith(","):
        lines[-1] = last + ","
    lines.append(f"    last_metadata_change_at {col_type} DEFAULT 0 NOT NULL")
    new_create = "\n".join(lines) + "\n);"
    return pre_sql[:idx] + new_create + pre_sql[end + 3 :]

pre_sql = extract_tables(normalized)
post_path = out_dir / "post-0021-passport-verifier.sql"
pre_path = out_dir / "pre-0021-passport-verifier.sql"

if shape in ("pre", "both"):
    pre_path.write_text(pre_sql)
    print(f"wrote {pre_path}")
if shape == "post":
    # Live dump from a tree that already has the column.
    post_path.write_text(pre_sql)
    print(f"wrote {post_path} (live dump)")
if shape == "both":
    post_path.write_text(derive_post(pre_sql))
    print(f"wrote {post_path} (derived from pre)")
PY

cd "${ROOT}"
echo "==> passport.last_metadata_change_at type: ${PASSPORT_TIME_TYPE}"
echo "==> Done (ref=${REF_SHA} shape=${SHAPE})."
