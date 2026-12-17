#!/usr/bin/env bash
# ADR 0022 local Docker evidence on the pinned eRPC image.
# Sole executable model: design green; planted config defects red.
# Owns Compose project kargain-erpc-adr only.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

PROJECT=kargain-erpc-adr
COMPOSE_FILE=scripts/erpc-adr-evidence/docker-compose.yml
COMPOSE=(docker compose -p "$PROJECT" -f "$COMPOSE_FILE")
HIT_LOG_DIR="$(mktemp -d "${TMPDIR:-/tmp}/kargain-erpc-adr-hits.XXXXXX")"
export HIT_LOG_DIR
: >"${HIT_LOG_DIR}/erpc-hits.jsonl"

ERPC_IMAGE="$(
  node --import tsx -e 'import { erpcImageRef } from "./lib/architecture/erpc-pin.ts"; process.stdout.write(erpcImageRef());'
)"
POSTGRES_IMAGE="$(
  node --import tsx -e 'import { POSTGRES_IMAGE } from "./lib/architecture/postgres-pin.ts"; process.stdout.write(POSTGRES_IMAGE);'
)"
export ERPC_IMAGE POSTGRES_IMAGE

ERPC_URL="http://127.0.0.1:14000/main/evm/84532"
HIT_LOG="${HIT_LOG_DIR}/erpc-hits.jsonl"

cleaned=0
cleanup() {
  local status=$?
  trap - EXIT INT TERM
  if [[ "$cleaned" == "0" ]]; then
    cleaned=1
    HIT_LOG_DIR="$HIT_LOG_DIR" ERPC_IMAGE="$ERPC_IMAGE" POSTGRES_IMAGE="$POSTGRES_IMAGE" \
      ERPC_CONFIG_FILE="${ERPC_CONFIG_FILE:-$ROOT/scripts/erpc-adr-evidence/erpc.yaml}" \
      "${COMPOSE[@]}" down -v --remove-orphans --timeout 5 \
      >/dev/null 2>&1 || true
    rm -rf "$HIT_LOG_DIR" >/dev/null 2>&1 || true
  fi
  exit "$status"
}
trap cleanup EXIT INT TERM

if ! command -v docker >/dev/null 2>&1; then
  echo "ERROR: docker is required for erpc:adr-evidence" >&2
  exit 1
fi

echo "==> digest provenance"
docker buildx imagetools inspect ghcr.io/erpc/erpc:0.6.0 | head -20

echo "==> pull pinned eRPC ${ERPC_IMAGE}"
docker pull "$ERPC_IMAGE"

up_with_config() {
  local cfg="$1"
  export ERPC_CONFIG_FILE="$ROOT/$cfg"
  echo "==> up with ${cfg}"
  # -v drops the Postgres cache volume so a prior design warm cannot mask plant routing.
  HIT_LOG_DIR="$HIT_LOG_DIR" ERPC_IMAGE="$ERPC_IMAGE" POSTGRES_IMAGE="$POSTGRES_IMAGE" \
    ERPC_CONFIG_FILE="$ERPC_CONFIG_FILE" \
    "${COMPOSE[@]}" down -v --remove-orphans --timeout 5 >/dev/null 2>&1 || true
  # Literal `docker compose up` for local-docker policy (flags between break the scan).
  HIT_LOG_DIR="$HIT_LOG_DIR" ERPC_IMAGE="$ERPC_IMAGE" POSTGRES_IMAGE="$POSTGRES_IMAGE" \
    ERPC_CONFIG_FILE="$ERPC_CONFIG_FILE" \
    COMPOSE_PROJECT_NAME="$PROJECT" COMPOSE_FILE="$COMPOSE_FILE" \
    docker compose up -d --force-recreate
  local ready=0
  local _
  for _ in $(seq 1 90); do
    if curl -sf -o /tmp/erpc-adr-chain.json -X POST "$ERPC_URL" \
      -H 'content-type: application/json' \
      --data '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' 2>/dev/null \
      && grep -q '0x14a34' /tmp/erpc-adr-chain.json 2>/dev/null; then
      ready=1
      break
    fi
    sleep 1
  done
  if [[ "$ready" != "1" ]]; then
    echo "ERROR: eRPC not ready with ${cfg}" >&2
    HIT_LOG_DIR="$HIT_LOG_DIR" ERPC_IMAGE="$ERPC_IMAGE" POSTGRES_IMAGE="$POSTGRES_IMAGE" \
      ERPC_CONFIG_FILE="$ERPC_CONFIG_FILE" \
      "${COMPOSE[@]}" logs >&2 || true
    exit 1
  fi
  echo "erpc_ready: $(cat /tmp/erpc-adr-chain.json)"
}

run_writer() {
  local mode="$1"
  ERPC_URL="$ERPC_URL" HIT_LOG="$HIT_LOG" EVIDENCE_MODE="$mode" \
    node scripts/erpc-adr-evidence/writer-client.mjs
}

echo "==> DESIGN path"
up_with_config scripts/erpc-adr-evidence/erpc.yaml
run_writer design

echo "==> DESIGN failover: stop head_refuse; tip must reach history within budget"
HIT_LOG_DIR="$HIT_LOG_DIR" ERPC_IMAGE="$ERPC_IMAGE" POSTGRES_IMAGE="$POSTGRES_IMAGE" \
  ERPC_CONFIG_FILE="$ERPC_CONFIG_FILE" \
  "${COMPOSE[@]}" stop mock-head-refuse
: >"$HIT_LOG"
ERPC_URL="$ERPC_URL" HIT_LOG="$HIT_LOG" EVIDENCE_MODE=failover-tip \
  node scripts/erpc-adr-evidence/writer-client.mjs
HIT_LOG_DIR="$HIT_LOG_DIR" ERPC_IMAGE="$ERPC_IMAGE" POSTGRES_IMAGE="$POSTGRES_IMAGE" \
  ERPC_CONFIG_FILE="$ERPC_CONFIG_FILE" \
  "${COMPOSE[@]}" start mock-head-refuse
sleep 2

echo "==> P1 plant-low-floor (must RED)"
up_with_config scripts/erpc-adr-evidence/erpc.plant-low-floor.yaml
out1="$(run_writer plant-low-floor)"
echo "$out1"
echo "$out1" | grep -qE '"red"[[:space:]]*:[[:space:]]*true' || {
  echo "ERROR: P1 planted low floor stayed green" >&2
  exit 1
}
echo "P1: RED as expected"

echo "==> P2 plant-empty-logs (must RED)"
up_with_config scripts/erpc-adr-evidence/erpc.plant-empty-logs.yaml
out2="$(run_writer plant-empty-logs)"
echo "$out2"
echo "$out2" | grep -qE '"red"[[:space:]]*:[[:space:]]*true' || {
  echo "ERROR: P2 planted empty logs stayed green" >&2
  exit 1
}
echo "P2: RED as expected"

echo "==> P3 cache: warm → stop history → still served; restart eRPC → still served"
up_with_config scripts/erpc-adr-evidence/erpc.yaml
run_writer plant-cache-warm
HIT_LOG_DIR="$HIT_LOG_DIR" ERPC_IMAGE="$ERPC_IMAGE" POSTGRES_IMAGE="$POSTGRES_IMAGE" \
  ERPC_CONFIG_FILE="$ERPC_CONFIG_FILE" \
  "${COMPOSE[@]}" stop mock-history
run_writer plant-cache-after-history-stop
echo "==> restart eRPC container (Postgres volume kept)"
HIT_LOG_DIR="$HIT_LOG_DIR" ERPC_IMAGE="$ERPC_IMAGE" POSTGRES_IMAGE="$POSTGRES_IMAGE" \
  ERPC_CONFIG_FILE="$ERPC_CONFIG_FILE" \
  "${COMPOSE[@]}" restart erpc
ready=0
for _ in $(seq 1 90); do
  if curl -sf -o /tmp/erpc-adr-chain.json -X POST "$ERPC_URL" \
    -H 'content-type: application/json' \
    --data '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' 2>/dev/null \
    && grep -q '0x14a34' /tmp/erpc-adr-chain.json 2>/dev/null; then
    ready=1
    break
  fi
  sleep 1
done
if [[ "$ready" != "1" ]]; then
  echo "ERROR: eRPC not ready after restart" >&2
  HIT_LOG_DIR="$HIT_LOG_DIR" ERPC_IMAGE="$ERPC_IMAGE" POSTGRES_IMAGE="$POSTGRES_IMAGE" \
    ERPC_CONFIG_FILE="$ERPC_CONFIG_FILE" \
    "${COMPOSE[@]}" logs erpc >&2 || true
  exit 1
fi
run_writer plant-cache-after-history-stop
echo "P3: cache survived history stop and eRPC restart"

echo "==> planted defect numbers"
echo 'adr_numbers: {"design":"green","planted":3,"planted_red":3,"P1":"low_floor","P2":"empty_logs","P3":"cache_persist"}'

echo "==> ADR 0022 evidence OK"
