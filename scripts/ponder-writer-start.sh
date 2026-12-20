#!/usr/bin/env bash
# Writer-start gate (#169): the real writer image must start through the
# production eRPC configuration. Owns Compose project kargain-writer-start only.
# Passes when every commercial chain logs the backfill start line within the
# stated timeout and the writer has not exited. Ends before backfill (#115).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

PROJECT=kargain-writer-start
COMPOSE_FILE=scripts/ponder-writer-start/docker-compose.yml
COMPOSE=(docker compose -p "$PROJECT" -f "$COMPOSE_FILE")
PONDER_IMAGE=kargain-writer-start-ponder:writer
export PONDER_IMAGE
export POSTGRES_PASSWORD="${POSTGRES_PASSWORD:-writer-start-local}"

START_TIMEOUT_SECS="${START_TIMEOUT_SECS:-180}"
START_LINE='Started fetching backfill JSON-RPC data'
HUB_CHAIN_ID=84532
SPOKE_CHAIN_ID=11155111
HUB_CHAIN_NAME=baseSepolia
SPOKE_CHAIN_NAME=ethereumSepolia

ERPC_IMAGE="$(
  node --import tsx -e 'import { erpcImageRef } from "./lib/architecture/erpc-pin.ts"; process.stdout.write(erpcImageRef());'
)"
export ERPC_IMAGE

ERPC_HTTP="http://127.0.0.1:14011"
ERPC_METRICS="http://127.0.0.1:14012/metrics"

cleaned=0
cleanup() {
  local status=$?
  trap - EXIT INT TERM
  if [[ "$cleaned" == "0" ]]; then
    cleaned=1
    ERPC_IMAGE="$ERPC_IMAGE" PONDER_IMAGE="$PONDER_IMAGE" POSTGRES_PASSWORD="$POSTGRES_PASSWORD" \
      "${COMPOSE[@]}" down -v --remove-orphans --timeout 5 \
      >/dev/null 2>&1 || true
    docker rmi -f "$PONDER_IMAGE" >/dev/null 2>&1 || true
  fi
  exit "$status"
}
trap cleanup EXIT INT TERM

if ! command -v docker >/dev/null 2>&1; then
  echo "ERROR: docker is required for ponder-writer-start" >&2
  exit 1
fi

echo "==> pull pinned eRPC ${ERPC_IMAGE}"
docker pull "$ERPC_IMAGE"

echo "==> build ponder image ${PONDER_IMAGE}"
docker build -f Dockerfile.ponder -t "$PONDER_IMAGE" .

echo "==> up postgres + production erpc"
"${COMPOSE[@]}" up -d --force-recreate postgres erpc

ready=0
for _ in $(seq 1 90); do
  if curl -sf -o /tmp/kargain-writer-start-chain.json -X POST "${ERPC_HTTP}/main/evm/${HUB_CHAIN_ID}" \
    -H 'content-type: application/json' \
    --data '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' 2>/dev/null \
    && grep -q '0x14a34' /tmp/kargain-writer-start-chain.json 2>/dev/null; then
    ready=1
    break
  fi
  sleep 1
done
if [[ "$ready" != "1" ]]; then
  echo "ERROR: eRPC not ready" >&2
  "${COMPOSE[@]}" logs erpc >&2 || true
  fail_after_scrape
fi
echo "erpc_ready: $(cat /tmp/kargain-writer-start-chain.json)"

echo "==> up writer on an empty database"
"${COMPOSE[@]}" up -d --force-recreate ponder

chain_started() {
  local chain_name="$1"
  local logs
  logs="$("${COMPOSE[@]}" logs ponder 2>/dev/null || true)"
  printf '%s\n' "$logs" | grep -F "$START_LINE" | grep -Fq "chain=${chain_name}"
}

dump_start_logs() {
  local logs
  logs="$("${COMPOSE[@]}" logs ponder 2>/dev/null || true)"
  printf '%s\n' "$logs" \
    | grep -E 'Started fetching|Unable to fetch|unserved|ErrUpstream|eth_getBlockByNumber|block not found|baseSepolia|ethereumSepolia' \
    >&2 || true
  printf '%s\n' "$logs" | tail -n 40 >&2 || true
}

writer_running() {
  local state
  state="$("${COMPOSE[@]}" ps -a --format '{{.Service}} {{.State}}' | awk '$1=="ponder" { print $2 }')"
  [[ "$state" == "running" ]]
}

# Scrape before every exit after eRPC is up, including writer failures.
# Prints the failed eth_getBlockByNumber count from the metric itself.
# Returns 0 only when the scrape answered and the total is 0.
scrape_failed_get_block() {
  local metrics
  echo "==> eRPC erpc_network_failed_request_total category=eth_getBlockByNumber"
  if ! metrics="$(curl -sf "$ERPC_METRICS")"; then
    echo "writer_start failed_eth_getBlockByNumber=unmeasured reason=metrics_scrape_failed"
    echo "ERROR: eRPC metrics scrape failed" >&2
    return 2
  fi
  printf '%s\n' "$metrics" | grep -E '^erpc_network_failed_request_total\{' | grep -F 'category="eth_getBlockByNumber"' || true
  printf '%s\n' "$metrics" | node --import tsx scripts/lib/writer-start-failed-get-block.ts
}

fail_after_scrape() {
  scrape_failed_get_block || true
  exit 1
}

echo "==> wait up to ${START_TIMEOUT_SECS}s for both commercial chains to start"
started_at=$SECONDS
hub_ok=0
spoke_ok=0
while (( SECONDS - started_at < START_TIMEOUT_SECS )); do
  if ! writer_running; then
    echo "ERROR: writer exited before both chains started" >&2
    dump_start_logs
    if ! chain_started "$HUB_CHAIN_NAME"; then
      echo "ERROR: chain ${HUB_CHAIN_ID} did not log ${START_LINE}" >&2
    fi
    if ! chain_started "$SPOKE_CHAIN_NAME"; then
      echo "ERROR: chain ${SPOKE_CHAIN_ID} did not log ${START_LINE}" >&2
    fi
    fail_after_scrape
  fi
  if chain_started "$HUB_CHAIN_NAME"; then hub_ok=1; fi
  if chain_started "$SPOKE_CHAIN_NAME"; then spoke_ok=1; fi
  if [[ "$hub_ok" == "1" && "$spoke_ok" == "1" ]]; then
    break
  fi
  sleep 2
done

if [[ "$hub_ok" != "1" ]]; then
  echo "ERROR: chain ${HUB_CHAIN_ID} did not log ${START_LINE} within ${START_TIMEOUT_SECS}s" >&2
  dump_start_logs
  fail_after_scrape
fi
if [[ "$spoke_ok" != "1" ]]; then
  echo "ERROR: chain ${SPOKE_CHAIN_ID} did not log ${START_LINE} within ${START_TIMEOUT_SECS}s" >&2
  dump_start_logs
  fail_after_scrape
fi
if ! writer_running; then
  echo "ERROR: writer exited after the start lines" >&2
  dump_start_logs
  fail_after_scrape
fi

echo "writer_start hub=${HUB_CHAIN_ID} started=1"
echo "writer_start spoke=${SPOKE_CHAIN_ID} started=1"

if ! scrape_failed_get_block; then
  echo "ERROR: eth_getBlockByNumber failed before both chains logged the start line" >&2
  exit 1
fi

echo "ponder_writer_start: green"
