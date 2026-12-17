#!/usr/bin/env bash
# ADR 0022 local Docker evidence: writer request patterns through pinned eRPC
# against recorded mock upstreams. Owns Compose project kargain-erpc-adr only.
#
# Usage (from repo root): pnpm erpc:adr-evidence
#   or: bash scripts/erpc-adr-evidence.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

PROJECT=kargain-erpc-adr
COMPOSE=(docker compose -p "$PROJECT" -f scripts/erpc-adr-evidence/docker-compose.yml)
HIT_LOG_DIR="$(mktemp -d "${TMPDIR:-/tmp}/kargain-erpc-adr-hits.XXXXXX")"
export HIT_LOG_DIR
: >"${HIT_LOG_DIR}/erpc-hits.jsonl"

ERPC_IMAGE="$(
  node --import tsx -e 'import { erpcImageRef } from "./lib/architecture/erpc-pin.ts"; process.stdout.write(erpcImageRef());'
)"
export ERPC_IMAGE

# Network name Compose assigns for the `erpc-adr` network under project prefix.
NETWORK="${PROJECT}_erpc-adr"

cleaned=0
cleanup() {
  local status=$?
  trap - EXIT INT TERM
  if [[ "$cleaned" == "0" ]]; then
    cleaned=1
    "${COMPOSE[@]}" down -v --remove-orphans --timeout 5 >/dev/null 2>&1 || true
    rm -rf "$HIT_LOG_DIR" >/dev/null 2>&1 || true
  fi
  exit "$status"
}
trap cleanup EXIT INT TERM

if ! command -v docker >/dev/null 2>&1; then
  echo "ERROR: docker is required for erpc:adr-evidence" >&2
  exit 1
fi

echo "==> ADR 0022 evidence: pull pinned eRPC ${ERPC_IMAGE}"
docker pull "$ERPC_IMAGE"

echo "==> ADR 0022 evidence: up mocks + eRPC (project=${PROJECT})"
# Literal trigger verb for local-docker policy (array form alone is not scanned).
HIT_LOG_DIR="$HIT_LOG_DIR" ERPC_IMAGE="$ERPC_IMAGE" \
  docker compose -p "$PROJECT" -f scripts/erpc-adr-evidence/docker-compose.yml up -d --force-recreate

echo "==> wait for eRPC on 127.0.0.1:14000"
ready=0
for _ in $(seq 1 90); do
  if curl -sf -o /tmp/erpc-adr-chain.json -w '' -X POST "http://127.0.0.1:14000/main/evm/84532" \
    -H 'content-type: application/json' \
    --data '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' 2>/dev/null; then
    if grep -q '0x14a34' /tmp/erpc-adr-chain.json 2>/dev/null; then
      ready=1
      break
    fi
  fi
  sleep 1
done
if [[ "$ready" != "1" ]]; then
  echo "ERROR: eRPC did not become ready" >&2
  "${COMPOSE[@]}" ps >&2 || true
  "${COMPOSE[@]}" logs >&2 || true
  exit 1
fi
echo "erpc_ready: $(cat /tmp/erpc-adr-chain.json)"

echo "==> writer-client through eRPC"
ERPC_URL="http://127.0.0.1:14000/main/evm/84532" \
  HIT_LOG="${HIT_LOG_DIR}/erpc-hits.jsonl" \
  node scripts/erpc-adr-evidence/writer-client.mjs

echo "==> planted defect: head_null answers null for the start block"
null_body="$(
  docker run --rm --network "$NETWORK" node:24.22.1-alpine \
    node -e '
      fetch("http://mock-head-null:18547",{method:"POST",headers:{"content-type":"application/json"},
        body:JSON.stringify({jsonrpc:"2.0",id:1,method:"eth_getBlockByNumber",params:["0x2bf0f18",false]})})
        .then(r=>r.text()).then(t=>process.stdout.write(t));
    '
)"
echo "planted_null_response=${null_body}"
if ! printf '%s' "$null_body" | grep -q '"result":null'; then
  echo "ERROR: head_null fixture did not return null for start block" >&2
  exit 1
fi
echo "planted_null_provider: RED as expected (null for missing history)"

echo "==> ADR 0022 evidence OK"
