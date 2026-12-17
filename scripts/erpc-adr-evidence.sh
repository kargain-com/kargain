#!/usr/bin/env bash
# ADR 0022 local Docker evidence on the pinned eRPC image.
# Sole executable model: design properties green; planted config defects red.
# Owns Compose project kargain-erpc-adr only.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

PROJECT=kargain-erpc-adr
COMPOSE_FILE=scripts/erpc-adr-evidence/docker-compose.yml
COMPOSE=(docker compose -p "$PROJECT" -f "$COMPOSE_FILE")
HIT_LOG_DIR="$(mktemp -d "${TMPDIR:-/tmp}/kargain-erpc-adr-hits.XXXXXX")"
CONFIG_DIR="$(mktemp -d "${TMPDIR:-/tmp}/kargain-erpc-adr-cfg.XXXXXX")"
export HIT_LOG_DIR
: >"${HIT_LOG_DIR}/erpc-hits.jsonl"

ERPC_IMAGE="$(
  node --import tsx -e 'import { erpcImageRef } from "./lib/architecture/erpc-pin.ts"; process.stdout.write(erpcImageRef());'
)"
export ERPC_IMAGE

ERPC_URL="http://127.0.0.1:14000/main/evm/84532"
HIT_LOG="${HIT_LOG_DIR}/erpc-hits.jsonl"

cleaned=0
cleanup() {
  local status=$?
  trap - EXIT INT TERM
  if [[ "$cleaned" == "0" ]]; then
    cleaned=1
    HIT_LOG_DIR="$HIT_LOG_DIR" ERPC_IMAGE="$ERPC_IMAGE" \
      ERPC_CONFIG_FILE="${ERPC_CONFIG_FILE:-$CONFIG_DIR/design.yaml}" \
      "${COMPOSE[@]}" down -v --remove-orphans --timeout 5 \
      >/dev/null 2>&1 || true
    rm -rf "$HIT_LOG_DIR" "$CONFIG_DIR" >/dev/null 2>&1 || true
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

render_profile() {
  local profile="$1"
  local out="$CONFIG_DIR/${profile}.yaml"
  node --import tsx scripts/erpc-adr-evidence/render-config.ts "$profile" "$out" >&2
  printf '%s' "$out"
}

up_with_profile() {
  local profile="$1"
  local cfg
  cfg="$(render_profile "$profile")"
  export ERPC_CONFIG_FILE="$cfg"
  echo "==> up with profile ${profile}"
  HIT_LOG_DIR="$HIT_LOG_DIR" ERPC_IMAGE="$ERPC_IMAGE" \
    ERPC_CONFIG_FILE="$ERPC_CONFIG_FILE" \
    "${COMPOSE[@]}" down -v --remove-orphans --timeout 5 >/dev/null 2>&1 || true
  # Literal `docker compose up` for local-docker policy (flags between break the scan).
  HIT_LOG_DIR="$HIT_LOG_DIR" ERPC_IMAGE="$ERPC_IMAGE" \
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
    echo "ERROR: eRPC not ready with profile ${profile}" >&2
    HIT_LOG_DIR="$HIT_LOG_DIR" ERPC_IMAGE="$ERPC_IMAGE" \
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
up_with_profile design
run_writer design

echo "==> DESIGN failover: stop head_refuse; tip must reach history within budget"
HIT_LOG_DIR="$HIT_LOG_DIR" ERPC_IMAGE="$ERPC_IMAGE" \
  ERPC_CONFIG_FILE="$ERPC_CONFIG_FILE" \
  "${COMPOSE[@]}" stop mock-head-refuse
: >"$HIT_LOG"
run_writer failover-tip
HIT_LOG_DIR="$HIT_LOG_DIR" ERPC_IMAGE="$ERPC_IMAGE" \
  ERPC_CONFIG_FILE="$ERPC_CONFIG_FILE" \
  "${COMPOSE[@]}" start mock-head-refuse
sleep 2

echo "==> DESIGN cache: warm → stop history → start still served"
run_writer cache-warm
HIT_LOG_DIR="$HIT_LOG_DIR" ERPC_IMAGE="$ERPC_IMAGE" \
  ERPC_CONFIG_FILE="$ERPC_CONFIG_FILE" \
  "${COMPOSE[@]}" stop mock-history
run_writer cache-after-history-stop
echo "design_property: cache_serves_start_while_history_stopped"

echo "==> DESIGN budget-exhaust: exhausted history budget refuses"
up_with_profile budget-exhaust
run_writer budget-exhaust
echo "design_property: budget_exhaust_refuses"

echo "==> P1 plant-low-floor (must RED)"
up_with_profile plant-low-floor
out1="$(run_writer plant-low-floor)"
echo "$out1"
echo "$out1" | grep -qE '"red"[[:space:]]*:[[:space:]]*true' || {
  echo "ERROR: P1 planted low floor stayed green" >&2
  exit 1
}
echo "P1: RED as expected"

echo "==> P2 plant-empty-logs (must RED)"
up_with_profile plant-empty-logs
out2="$(run_writer plant-empty-logs)"
echo "$out2"
echo "$out2" | grep -qE '"red"[[:space:]]*:[[:space:]]*true' || {
  echo "ERROR: P2 planted empty logs stayed green" >&2
  exit 1
}
echo "P2: RED as expected"

echo "==> P3 plant-cache-disabled (must RED)"
up_with_profile plant-cache-disabled
run_writer cache-warm
HIT_LOG_DIR="$HIT_LOG_DIR" ERPC_IMAGE="$ERPC_IMAGE" \
  ERPC_CONFIG_FILE="$ERPC_CONFIG_FILE" \
  "${COMPOSE[@]}" stop mock-history
out3="$(run_writer plant-cache-disabled-after-history-stop)"
echo "$out3"
echo "$out3" | grep -qE '"red"[[:space:]]*:[[:space:]]*true' || {
  echo "ERROR: P3 planted cache-disabled stayed green" >&2
  exit 1
}
echo "P3: RED as expected"

echo "==> numbers"
echo 'adr_numbers: {"design_properties":["tip_prefer_head","by_hash_failopen","unsplit_catchup","failover_tip","cache_serves_start_while_history_stopped","budget_exhaust_refuses"],"design":"green","planted":3,"planted_red":3,"P1":"low_floor","P2":"empty_logs","P3":"cache_disabled"}'

echo "==> ADR 0022 evidence OK"
