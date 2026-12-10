#!/usr/bin/env bash
# Self-contained metadata-capture harness: ephemeral Postgres → port suite → teardown.
# Container/port distinct from e2e (55432) and svm-ingest (55433).
# Usage (from repo root): pnpm test:metadata-capture
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
# shellcheck source=lib/harness-postgres.sh
source "${ROOT}/scripts/lib/harness-postgres.sh"

META_PG_NAME="${KARGAIN_METADATA_CAPTURE_PG_NAME:-kargain-metadata-capture-pg}"
META_PG_PORT="${KARGAIN_METADATA_CAPTURE_PG_PORT:-55434}"
META_PG_PASSWORD="${KARGAIN_METADATA_CAPTURE_PG_PASSWORD:-test}"
STARTED_PG=0

cleanup() {
  if [[ "${STARTED_PG}" == "1" ]]; then
    docker rm -f -v "${META_PG_NAME}" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT INT TERM

if ! command -v docker >/dev/null 2>&1; then
  echo "ERROR: docker is required for test:metadata-capture" >&2
  exit 1
fi

STARTED_PG=1
harness_postgres_start "${META_PG_NAME}" test "${META_PG_PASSWORD}" kargain_test "${META_PG_PORT}"

export METADATA_CAPTURE_DATABASE_URL="postgresql://test:${META_PG_PASSWORD}@127.0.0.1:${META_PG_PORT}/kargain_test"

echo "==> Running metadata-capture port suite…"
set +e
pnpm test:metadata-capture:suite
STATUS=$?
set -e
if [[ "${STATUS}" != "0" ]]; then
  echo "ERROR: metadata-capture suite failed (exit ${STATUS})" >&2
  docker logs "${META_PG_NAME}" 2>&1 | tail -n 80 >&2 || true
  exit "${STATUS}"
fi

echo "==> metadata-capture passed."
