#!/usr/bin/env bash
# ADR 0027 local Docker evidence: svm-ingest replays seeded sale raw rows.
# Owns Compose project kargain-202-svm-owner only. Never the developer kargain project.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

PROJECT=kargain-202-svm-owner
COMPOSE_FILE=scripts/svm-projected-owner-evidence/docker-compose.yml
COMPOSE=(docker compose -p "$PROJECT" -f "$COMPOSE_FILE")
SVM_INGEST_IMAGE=kargain-202-svm-owner-svm-ingest
export SVM_INGEST_IMAGE
POSTGRES_IMAGE="$(
  node --import tsx -e 'import { POSTGRES_IMAGE } from "./lib/architecture/postgres-pin.ts"; process.stdout.write(POSTGRES_IMAGE);'
)"
export POSTGRES_IMAGE
export SVM_EVIDENCE_DATABASE_URL="postgresql://evidence:evidence@127.0.0.1:55434/kargain_evidence"
RPC_URL="$(
  node --import tsx -e 'import { providerById } from "./lib/architecture/providers.ts"; const base = providerById("rpc-solana-devnet-public")?.base; if (base == null || base.length === 0) { console.error("rpc-solana-devnet-public base missing"); process.exit(1); } process.stdout.write(base);'
)"
export SOLANA_RPC_URL="$RPC_URL"

cleaned=0
cleanup() {
  local status=$?
  trap - EXIT INT TERM
  if [[ "$cleaned" == "0" ]]; then
    cleaned=1
    POSTGRES_IMAGE="$POSTGRES_IMAGE" SVM_INGEST_IMAGE="$SVM_INGEST_IMAGE" \
      "${COMPOSE[@]}" down -v --remove-orphans --timeout 5 \
      >/dev/null 2>&1 || true
    docker rmi -f "$SVM_INGEST_IMAGE" >/dev/null 2>&1 || true
  fi
  exit "$status"
}
trap cleanup EXIT INT TERM

if ! command -v docker >/dev/null 2>&1; then
  echo "ERROR: docker is required for svm-projected-owner evidence" >&2
  exit 1
fi

rpc() {
  local method="$1"
  local utc
  utc="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "RPC ${method} ${utc} ${RPC_URL}" >&2
  curl -sf "$RPC_URL" \
    -H 'content-type: application/json' \
    --data "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"${method}\"}"
}

echo "==> public Devnet reads (read-only)"
SLOT_JSON="$(rpc getSlot)"
echo "$SLOT_JSON"
HEAD_SLOT="$(node --import tsx -e 'const j=JSON.parse(process.argv[1]); if (typeof j.result!=="number") process.exit(1); process.stdout.write(String(j.result));' "$SLOT_JSON")"
FIRST_JSON="$(rpc getFirstAvailableBlock)"
echo "$FIRST_JSON"

echo "==> start postgres"
POSTGRES_IMAGE="$POSTGRES_IMAGE" SVM_INGEST_IMAGE="$SVM_INGEST_IMAGE" \
  COMPOSE_PROJECT_NAME="$PROJECT" COMPOSE_FILE="$COMPOSE_FILE" \
  docker compose up -d postgres

ready=0
for _ in $(seq 1 40); do
  if "${COMPOSE[@]}" exec -T postgres pg_isready -U evidence -d kargain_evidence >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 1
done
if [[ "$ready" != "1" ]]; then
  echo "ERROR: evidence postgres not ready" >&2
  "${COMPOSE[@]}" logs postgres >&2 || true
  exit 1
fi

echo "==> apply schema, seed cursor at head ${HEAD_SLOT}, insert mint"
node --import tsx scripts/lib/svm-projected-owner-evidence-seed.ts schema
node --import tsx scripts/lib/svm-projected-owner-evidence-seed.ts cursor "$HEAD_SLOT"
MINT_JSON="$(node --import tsx scripts/lib/svm-projected-owner-evidence-seed.ts mint)"
echo "mint ${MINT_JSON}"
SELLER="$(node --import tsx -e 'process.stdout.write(JSON.parse(process.argv[1]).seller)' "$MINT_JSON")"
BUYER="$(node --import tsx -e 'process.stdout.write(JSON.parse(process.argv[1]).buyer)' "$MINT_JSON")"

echo "==> build and start svm-ingest"
POSTGRES_IMAGE="$POSTGRES_IMAGE" SVM_INGEST_IMAGE="$SVM_INGEST_IMAGE" \
  COMPOSE_PROJECT_NAME="$PROJECT" COMPOSE_FILE="$COMPOSE_FILE" \
  docker compose up -d --build svm-ingest

wait_live() {
  local _
  for _ in $(seq 1 90); do
    if curl -sf "http://127.0.0.1:42102/live" >/dev/null 2>&1; then
      return 0
    fi
    if ! "${COMPOSE[@]}" ps --status running --services | grep -qx svm-ingest; then
      echo "ERROR: svm-ingest exited" >&2
      "${COMPOSE[@]}" logs svm-ingest >&2 || true
      return 1
    fi
    sleep 1
  done
  echo "ERROR: svm-ingest /live timeout" >&2
  "${COMPOSE[@]}" logs svm-ingest >&2 || true
  return 1
}

wait_live
OWNER_BEFORE="$(node --import tsx scripts/lib/svm-projected-owner-evidence-seed.ts owner)"
echo "owner before sale: ${OWNER_BEFORE}"
if [[ "$OWNER_BEFORE" != "$SELLER" ]]; then
  echo "ERROR: owner before sale is not the mint seller" >&2
  exit 1
fi

echo "==> insert Bought row and restart so start replay folds the sale"
node --import tsx scripts/lib/svm-projected-owner-evidence-seed.ts sale
"${COMPOSE[@]}" restart svm-ingest
wait_live
OWNER_AFTER="$(node --import tsx scripts/lib/svm-projected-owner-evidence-seed.ts owner)"
echo "owner after sale: ${OWNER_AFTER}"
if [[ "$OWNER_AFTER" != "$BUYER" ]]; then
  echo "ERROR: owner after sale is not the buyer" >&2
  exit 1
fi

echo "==> insert undecodable sale row and restart"
BAD_ID="$(node --import tsx scripts/lib/svm-projected-owner-evidence-seed.ts undecodable)"
echo "undecodable event id: ${BAD_ID}"
"${COMPOSE[@]}" restart svm-ingest
wait_live
OWNER_REFUSAL="$(node --import tsx scripts/lib/svm-projected-owner-evidence-seed.ts owner)"
echo "owner after refusal: ${OWNER_REFUSAL}"
if [[ "$OWNER_REFUSAL" != "$BUYER" ]]; then
  echo "ERROR: refusal changed the last projected owner" >&2
  exit 1
fi
LOGS="$("${COMPOSE[@]}" logs svm-ingest)"
echo "$LOGS" | grep -F "svm-ingest projection refusal: eventId=${BAD_ID} cause=payload_undecodable"
if ! "${COMPOSE[@]}" ps --status running --services | grep -qx svm-ingest; then
  echo "ERROR: svm-ingest stopped after refusal" >&2
  exit 1
fi
echo "svm-ingest still running after refusal"
echo "==> evidence complete"
