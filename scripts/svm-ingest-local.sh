#!/usr/bin/env bash
# Self-contained svm-ingest gate: ephemeral Postgres → suite → teardown.
# Container/port distinct from e2e (kargain-e2e-pg / 55432).
# Usage (from repo root): pnpm test:svm-ingest  OR  ./scripts/svm-ingest-local.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

INGEST_PG_NAME="${KARGAIN_SVM_INGEST_PG_NAME:-kargain-svm-ingest-pg}"
INGEST_PG_PORT="${KARGAIN_SVM_INGEST_PG_PORT:-55433}"
INGEST_PG_PASSWORD="${KARGAIN_SVM_INGEST_PG_PASSWORD:-test}"
STARTED_PG=0

POSTGRES_IMAGE="$(
  node --import tsx -e "import { POSTGRES_IMAGE } from './lib/architecture/postgres-pin.ts'; console.log(POSTGRES_IMAGE)"
)"

cleanup() {
  if [[ "${STARTED_PG}" == "1" ]]; then
    docker rm -f -v "${INGEST_PG_NAME}" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT INT TERM

if ! command -v docker >/dev/null 2>&1; then
  echo "ERROR: docker is required for test:svm-ingest" >&2
  exit 1
fi

echo "==> Starting ephemeral Postgres (${INGEST_PG_NAME} on :${INGEST_PG_PORT})…"
docker rm -f -v "${INGEST_PG_NAME}" >/dev/null 2>&1 || true
docker run -d --name "${INGEST_PG_NAME}" \
  -e POSTGRES_USER=test \
  -e POSTGRES_PASSWORD="${INGEST_PG_PASSWORD}" \
  -e POSTGRES_DB=kargain_test \
  -p "127.0.0.1:${INGEST_PG_PORT}:5432" \
  "${POSTGRES_IMAGE}" >/dev/null
STARTED_PG=1

# Wait for a real query on POSTGRES_DB (pg_isready can race the init server).
PG_READY=0
for _ in $(seq 1 90); do
  if docker exec "${INGEST_PG_NAME}" \
    psql -U test -d kargain_test -v ON_ERROR_STOP=1 -c 'SELECT 1' \
    >/dev/null 2>&1; then
    PG_READY=1
    break
  fi
  sleep 1
done
if [[ "${PG_READY}" != "1" ]]; then
  echo "ERROR: Postgres did not become ready (${INGEST_PG_NAME})" >&2
  docker logs "${INGEST_PG_NAME}" 2>&1 | tail -n 80 >&2 || true
  exit 1
fi

export RAW_SENTINEL_DATABASE_URL="postgresql://test:${INGEST_PG_PASSWORD}@127.0.0.1:${INGEST_PG_PORT}/kargain_test"

echo "==> Running svm-ingest suite…"
set +e
pnpm test:svm-ingest:suite
STATUS=$?
set -e
if [[ "${STATUS}" != "0" ]]; then
  echo "ERROR: svm-ingest suite failed (exit ${STATUS})" >&2
  docker logs "${INGEST_PG_NAME}" 2>&1 | tail -n 80 >&2 || true
  exit "${STATUS}"
fi

echo "==> svm-ingest passed."
