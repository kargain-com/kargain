#!/usr/bin/env bash
# ADR 0022 local Docker evidence on the pinned eRPC image.
# Sole executable model: design properties green; planted config defects red.
# Owns Compose project kargain-erpc-adr only.
# The archive pool is the real history archive server (ADR 0023) on a served set
# written to a temporary store outside the repository.
# eRPC starts with TypeScript configs under scripts/erpc-adr-evidence/config/
# (imports erpc-upstream-config builder — no YAML generation).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

PROJECT=kargain-erpc-adr
COMPOSE_FILE=scripts/erpc-adr-evidence/docker-compose.yml
COMPOSE=(docker compose -p "$PROJECT" -f "$COMPOSE_FILE")
HIT_LOG_DIR="$(mktemp -d "${TMPDIR:-/tmp}/kargain-erpc-adr-hits.XXXXXX")"
export HIT_LOG_DIR
: >"${HIT_LOG_DIR}/erpc-hits.jsonl"
ARCHIVE_STORE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/kargain-erpc-adr-archive.XXXXXX")"
export ARCHIVE_STORE_DIR

ERPC_IMAGE="$(
  node --import tsx -e 'import { erpcImageRef } from "./lib/architecture/erpc-pin.ts"; process.stdout.write(erpcImageRef());'
)"
export ERPC_IMAGE

ERPC_URL="http://127.0.0.1:14000/main/evm/84532"
HIT_LOG="${HIT_LOG_DIR}/erpc-hits.jsonl"
export ERPC_PROFILE=design

cleaned=0
cleanup() {
  local status=$?
  trap - EXIT INT TERM
  if [[ "$cleaned" == "0" ]]; then
    cleaned=1
    HIT_LOG_DIR="$HIT_LOG_DIR" ERPC_IMAGE="$ERPC_IMAGE" ERPC_PROFILE="${ERPC_PROFILE:-design}" \
      "${COMPOSE[@]}" down -v --remove-orphans --timeout 5 \
      >/dev/null 2>&1 || true
    rm -rf "$HIT_LOG_DIR" "$ARCHIVE_STORE_DIR" >/dev/null 2>&1 || true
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

echo "==> archive served set (real format, real restore)"
node --import tsx scripts/erpc-adr-evidence/archive-store.ts "$ARCHIVE_STORE_DIR"

up_with_profile() {
  local profile="$1"
  export ERPC_PROFILE="$profile"
  echo "==> up with profile ${profile} (TS config)"
  HIT_LOG_DIR="$HIT_LOG_DIR" ERPC_IMAGE="$ERPC_IMAGE" ERPC_PROFILE="$ERPC_PROFILE" \
    "${COMPOSE[@]}" down -v --remove-orphans --timeout 5 >/dev/null 2>&1 || true
  # Literal `docker compose up` for local-docker policy (flags between break the scan).
  HIT_LOG_DIR="$HIT_LOG_DIR" ERPC_IMAGE="$ERPC_IMAGE" ERPC_PROFILE="$ERPC_PROFILE" \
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
    HIT_LOG_DIR="$HIT_LOG_DIR" ERPC_IMAGE="$ERPC_IMAGE" ERPC_PROFILE="$ERPC_PROFILE" \
      "${COMPOSE[@]}" logs >&2 || true
    exit 1
  fi
  echo "erpc_ready: $(cat /tmp/erpc-adr-chain.json)"
  # Head-floor primary_b must have been polled before routing assertions.
  # eth_chainId can succeed while that upstream is still unseen.
  case "$profile" in
    design|plant-low-floor|plant-cache-disabled|archive|plant-archive-latest-cut|plant-archive-tolerance-zero)
      local polled=0
      for _ in $(seq 1 90); do
        latest_b="$(curl -sf http://127.0.0.1:18546/counters 2>/dev/null | sed -n 's/.*"latest":\([0-9][0-9]*\).*/\1/p')"
        if [[ "${latest_b:-0}" -ge 1 ]]; then
          polled=1
          break
        fi
        sleep 1
      done
      if [[ "$polled" != "1" ]]; then
        echo "ERROR: primary_b was not polled with profile ${profile}" >&2
        exit 1
      fi
      ;;
  esac
  # eRPC must have initialized the archive server before archive routing assertions.
  if [[ "$profile" == "archive" ]]; then
    local initialized=0
    for _ in $(seq 1 90); do
      if curl -sf http://127.0.0.1:18550/health 2>/dev/null | grep -q '"eth_chainId":[1-9]'; then
        initialized=1
        break
      fi
      sleep 1
    done
    if [[ "$initialized" != "1" ]]; then
      echo "ERROR: eRPC did not initialize the archive server with profile ${profile}" >&2
      exit 1
    fi
  fi
}

run_writer() {
  local mode="$1"
  ERPC_URL="$ERPC_URL" HIT_LOG="$HIT_LOG" EVIDENCE_MODE="$mode" \
    node scripts/erpc-adr-evidence/writer-client.mjs
}

echo "==> DESIGN path"
up_with_profile design

echo "==> DESIGN poller-idle: protected latest/finalized with no client traffic (5m interval)"
sleep 3
curl -sf -X POST http://127.0.0.1:18547/reset >/dev/null
sleep 45
run_writer poller-idle
echo "design_property: poller_idle_quiet_at_5m"

run_writer design
echo "design_property: tip_on_primaries_only"

echo "==> DESIGN failover: stop primary_b; tip must reach primary_a (not protected)"
HIT_LOG_DIR="$HIT_LOG_DIR" ERPC_IMAGE="$ERPC_IMAGE" ERPC_PROFILE="$ERPC_PROFILE" \
  "${COMPOSE[@]}" stop mock-primary-b
: >"$HIT_LOG"
run_writer failover-tip
echo "design_property: failover_primary_to_primary"
HIT_LOG_DIR="$HIT_LOG_DIR" ERPC_IMAGE="$ERPC_IMAGE" ERPC_PROFILE="$ERPC_PROFILE" \
  "${COMPOSE[@]}" start mock-primary-b
sleep 2

echo "==> DESIGN planted shape: stop primary_a; tip still from primary_b"
HIT_LOG_DIR="$HIT_LOG_DIR" ERPC_IMAGE="$ERPC_IMAGE" ERPC_PROFILE="$ERPC_PROFILE" \
  "${COMPOSE[@]}" stop mock-primary-a
: >"$HIT_LOG"
run_writer failover-primary-removed
echo "design_property: tip_survives_one_primary_removed"
HIT_LOG_DIR="$HIT_LOG_DIR" ERPC_IMAGE="$ERPC_IMAGE" ERPC_PROFILE="$ERPC_PROFILE" \
  "${COMPOSE[@]}" start mock-primary-a
sleep 2

echo "==> DESIGN cache: warm → stop covering floor-0 peers → start still served"
run_writer cache-warm
HIT_LOG_DIR="$HIT_LOG_DIR" ERPC_IMAGE="$ERPC_IMAGE" ERPC_PROFILE="$ERPC_PROFILE" \
  "${COMPOSE[@]}" stop mock-primary-a mock-protected
run_writer cache-after-covering-stop
echo "design_property: cache_serves_start_while_covering_stopped"
HIT_LOG_DIR="$HIT_LOG_DIR" ERPC_IMAGE="$ERPC_IMAGE" ERPC_PROFILE="$ERPC_PROFILE" \
  "${COMPOSE[@]}" start mock-primary-a mock-protected
sleep 2

echo "==> DESIGN budget-exhaust: exhausted protected budget refuses"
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
HIT_LOG_DIR="$HIT_LOG_DIR" ERPC_IMAGE="$ERPC_IMAGE" ERPC_PROFILE="$ERPC_PROFILE" \
  "${COMPOSE[@]}" stop mock-primary-a mock-protected
out3="$(run_writer plant-cache-disabled-after-covering-stop)"
echo "$out3"
echo "$out3" | grep -qE '"red"[[:space:]]*:[[:space:]]*true' || {
  echo "ERROR: P3 planted cache-disabled stayed green" >&2
  exit 1
}
echo "P3: RED as expected"

echo "==> ARCHIVE path (ADR 0023): Base Sepolia pool, one head-floor primary + the real archive server"
up_with_profile archive
run_writer archive-cold-start
echo "design_property: archive_cold_start_primary_head"

run_writer archive-history
echo "design_property: archive_history_from_archive"

run_writer archive-history-after-poller
echo "design_property: archive_history_holds_after_poller_refusals"

run_writer archive-tip
echo "design_property: archive_tip_on_primaries_only"

run_writer archive-no-holder
echo "design_property: archive_no_holder_explicit"

echo "==> ARCHIVE primary down: stop head-floor primary; latest must fail explicitly"
HIT_LOG_DIR="$HIT_LOG_DIR" ERPC_IMAGE="$ERPC_IMAGE" ERPC_PROFILE="$ERPC_PROFILE" \
  "${COMPOSE[@]}" stop mock-primary-b
run_writer archive-primary-down
echo "design_property: archive_primary_down_latest_fails"

echo "==> P4 plant-archive-latest-cut (must RED)"
up_with_profile plant-archive-latest-cut
# Isolate the stub: with the primary healthy, latest stays on the primary head.
HIT_LOG_DIR="$HIT_LOG_DIR" ERPC_IMAGE="$ERPC_IMAGE" ERPC_PROFILE="$ERPC_PROFILE" \
  "${COMPOSE[@]}" stop mock-primary-b
out4="$(run_writer plant-archive-latest-cut)"
echo "$out4"
echo "$out4" | grep -qE '"red"[[:space:]]*:[[:space:]]*true' || {
  echo "ERROR: P4 planted archive latest=cut stayed green" >&2
  exit 1
}
echo "P4: RED as expected"

echo "==> P5 plant-archive-tolerance-zero (must RED)"
up_with_profile plant-archive-tolerance-zero
out5="$(run_writer plant-archive-tolerance-zero)"
echo "$out5"
echo "$out5" | grep -qE '"red"[[:space:]]*:[[:space:]]*true' || {
  echo "ERROR: P5 planted archive tolerance 0 stayed green" >&2
  exit 1
}
echo "P5: RED as expected"

echo "==> numbers"
echo 'adr_numbers: {"design_properties":["tip_on_primaries_only","by_hash_failopen","unsplit_catchup","failover_primary_to_primary","tip_survives_one_primary_removed","protected_no_tip_while_primary_healthy","poller_idle_quiet_at_5m","cache_serves_start_while_covering_stopped","budget_exhaust_refuses","archive_cold_start_primary_head","archive_history_from_archive","archive_history_holds_after_poller_refusals","archive_tip_on_primaries_only","archive_no_holder_explicit","archive_primary_down_latest_fails"],"design":"green","planted":5,"planted_red":5,"P1":"low_floor","P2":"empty_logs","P3":"cache_disabled","P4":"archive_latest_cut","P5":"archive_tolerance_zero"}'

echo "==> ADR 0022 / ADR 0023 evidence OK"
