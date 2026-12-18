#!/usr/bin/env bash
# #138 Acceptance evidence: deploy owns eRPC start / health / recreate-by-identity.
# Owns Compose project kargain-138-erpc-deploy only. Removes it on exit.
#
# Proves on a host where erpc is not running:
#   1) force-recreate starts erpc and /healthcheck is OK for every commercial chain;
#   2) after stopping erpc, waitErpcHealthy refuses with a named reason;
#   3) force-recreate again restores health (identity-change path).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

PROJECT=kargain-138-erpc-deploy
COMPOSE_FILE=scripts/erpc-deploy-ensure-evidence/docker-compose.yml
COMPOSE=(docker compose -p "$PROJECT" -f "$COMPOSE_FILE")

ERPC_IMAGE="$(
  node --import tsx -e 'import { erpcImageRef } from "./lib/architecture/erpc-pin.ts"; process.stdout.write(erpcImageRef());'
)"
export ERPC_IMAGE

cleaned=0
cleanup() {
  local status=$?
  trap - EXIT INT TERM
  if [[ "$cleaned" == "0" ]]; then
    cleaned=1
    ERPC_IMAGE="$ERPC_IMAGE" \
      "${COMPOSE[@]}" down -v --remove-orphans --timeout 5 \
      >/dev/null 2>&1 || true
  fi
  exit "$status"
}
trap cleanup EXIT INT TERM

if ! command -v docker >/dev/null 2>&1; then
  echo "ERROR: docker is required for erpc-deploy-ensure-evidence" >&2
  exit 1
fi

echo "==> pull pinned eRPC ${ERPC_IMAGE}"
docker pull "$ERPC_IMAGE"

echo "==> #138 evidence: erpc absent"
ERPC_IMAGE="$ERPC_IMAGE" \
  "${COMPOSE[@]}" down -v --remove-orphans --timeout 5 >/dev/null 2>&1 || true
cid=$(ERPC_IMAGE="$ERPC_IMAGE" "${COMPOSE[@]}" ps -a -q erpc 2>/dev/null || true)
[[ -z "$cid" ]] || { echo "ERROR: erpc still present after down"; exit 1; }
echo "erpc_absent: ok"

echo "==> recreate erpc (deploy host verb shape: up -d --no-build --force-recreate)"
# Literal docker compose for local-docker policy scan.
ERPC_IMAGE="$ERPC_IMAGE" COMPOSE_PROJECT_NAME="$PROJECT" COMPOSE_FILE="$COMPOSE_FILE" \
  docker compose up -d --no-build --force-recreate erpc
echo "erpc_recreate: ok"

echo "==> waitErpcHealthy through published evidence port"
node --import tsx -e '
import { waitErpcHealthy } from "./scripts/lib/erpc-deploy-health.ts";
import { commercialErpcOwnedChainIds, ERPC_PROJECT_ID } from "./lib/architecture/erpc-writer-transport.ts";

const chains = commercialErpcOwnedChainIds();
const fetchFn = async (input, init) => {
  const u = String(input).replace(
    "http://erpc:4000/",
    "http://127.0.0.1:14011/",
  );
  return fetch(u, init);
};
const r = await waitErpcHealthy({
  fetch: fetchFn,
  chainIds: chains,
  timeoutMs: 90_000,
});
if (!r.ok) {
  console.error("wait_erpc_healthy_failed:", r.reason);
  process.exit(1);
}
console.log("wait_erpc_healthy: ok chains=" + chains.join(","));
console.log(
  "healthcheck_paths: " +
    chains.map((c) => `/${ERPC_PROJECT_ID}/evm/${c}/healthcheck`).join(" "),
);
'

echo "==> stop erpc; wait must refuse with a named reason"
ERPC_IMAGE="$ERPC_IMAGE" "${COMPOSE[@]}" stop erpc
node --import tsx -e '
import { waitErpcHealthy } from "./scripts/lib/erpc-deploy-health.ts";
const fetchFn = async (input, init) => {
  const u = String(input).replace(
    "http://erpc:4000/",
    "http://127.0.0.1:14011/",
  );
  return fetch(u, init);
};
const r = await waitErpcHealthy({
  fetch: fetchFn,
  chainIds: [84532],
  timeoutMs: 5_000,
  attemptTimeoutMs: 500,
});
if (r.ok) {
  console.error("expected refusal while erpc stopped");
  process.exit(1);
}
console.log("erpc_unhealthy_refuse: reason=" + r.reason);
'

echo "==> recreate erpc again (identity-change path); health OK"
ERPC_IMAGE="$ERPC_IMAGE" \
  "${COMPOSE[@]}" up -d --no-build --force-recreate erpc
node --import tsx -e '
import { waitErpcHealthy } from "./scripts/lib/erpc-deploy-health.ts";
const fetchFn = async (input, init) => {
  const u = String(input).replace(
    "http://erpc:4000/",
    "http://127.0.0.1:14011/",
  );
  return fetch(u, init);
};
const r = await waitErpcHealthy({ fetch: fetchFn, timeoutMs: 90_000 });
if (!r.ok) {
  console.error("wait_erpc_healthy_failed_after_recreate:", r.reason);
  process.exit(1);
}
console.log("erpc_recreate_after_identity_change: ok");
'

echo "erpc_deploy_ensure_evidence: green"
