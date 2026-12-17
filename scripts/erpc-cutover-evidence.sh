#!/usr/bin/env bash
# #145 local Docker cutover evidence (ADR 0022 §j step 2).
# Owns Compose project kargain-145-erpc-cutover only.
# Fresh Postgres + production eRPC table + writer → tip both chains;
# preflight red with plant-no-history, green with production;
# tip request rates per method/chain from eRPC metrics.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

PROJECT=kargain-145-erpc-cutover
COMPOSE_FILE=scripts/erpc-cutover-evidence/docker-compose.yml
COMPOSE=(docker compose -p "$PROJECT" -f "$COMPOSE_FILE")
PONDER_IMAGE=kargain-145-erpc-cutover-ponder:writer
export PONDER_IMAGE
export POSTGRES_PASSWORD="${POSTGRES_PASSWORD:-cutover-evidence-local}"
export ERPC_CONFIG_PATH=scripts/erpc/config/production.ts

ERPC_IMAGE="$(
  node --import tsx -e 'import { erpcImageRef } from "./lib/architecture/erpc-pin.ts"; process.stdout.write(erpcImageRef());'
)"
export ERPC_IMAGE

ERPC_HTTP="http://127.0.0.1:14001"
ERPC_METRICS="http://127.0.0.1:14002/metrics"
PONDER_HTTP="http://127.0.0.1:42079"
EVIDENCE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/kargain-145-erpc-evidence.XXXXXX")"

cleaned=0
cleanup() {
  local status=$?
  trap - EXIT INT TERM
  if [[ "$cleaned" == "0" ]]; then
    cleaned=1
    ERPC_IMAGE="$ERPC_IMAGE" PONDER_IMAGE="$PONDER_IMAGE" POSTGRES_PASSWORD="$POSTGRES_PASSWORD" \
      ERPC_CONFIG_PATH="${ERPC_CONFIG_PATH:-scripts/erpc/config/production.ts}" \
      "${COMPOSE[@]}" down -v --remove-orphans --timeout 5 \
      >/dev/null 2>&1 || true
    docker rmi -f "$PONDER_IMAGE" >/dev/null 2>&1 || true
    rm -rf "$EVIDENCE_DIR" >/dev/null 2>&1 || true
  fi
  exit "$status"
}
trap cleanup EXIT INT TERM

if ! command -v docker >/dev/null 2>&1; then
  echo "ERROR: docker is required for erpc-cutover-evidence" >&2
  exit 1
fi

echo "==> pull pinned eRPC ${ERPC_IMAGE}"
docker pull "$ERPC_IMAGE"

echo "==> build ponder image ${PONDER_IMAGE}"
docker build -f Dockerfile.ponder -t "$PONDER_IMAGE" .

wait_erpc() {
  local ready=0
  local _
  for _ in $(seq 1 90); do
    if curl -sf -o /tmp/erpc-cutover-chain.json -X POST "${ERPC_HTTP}/main/evm/84532" \
      -H 'content-type: application/json' \
      --data '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' 2>/dev/null \
      && grep -q '0x14a34' /tmp/erpc-cutover-chain.json 2>/dev/null; then
      ready=1
      break
    fi
    sleep 1
  done
  if [[ "$ready" != "1" ]]; then
    echo "ERROR: eRPC not ready" >&2
    "${COMPOSE[@]}" logs erpc >&2 || true
    exit 1
  fi
  echo "erpc_ready: $(cat /tmp/erpc-cutover-chain.json)"
}

up_erpc_profile() {
  local config_path="$1"
  export ERPC_CONFIG_PATH="$config_path"
  echo "==> up erpc+postgres with config ${config_path}"
  ERPC_IMAGE="$ERPC_IMAGE" PONDER_IMAGE="$PONDER_IMAGE" POSTGRES_PASSWORD="$POSTGRES_PASSWORD" \
    ERPC_CONFIG_PATH="$ERPC_CONFIG_PATH" \
    "${COMPOSE[@]}" up -d --force-recreate postgres erpc
  wait_erpc
}

run_preflight_through_erpc() {
  local label="$1"
  echo "==> preflight through eRPC (${label})"
  node --import tsx -e '
import { commercialErpcRpcUrl } from "./lib/architecture/erpc-writer-transport.ts";
import { probeAllCommercialPonderRpcs, ponderRpcProbeVerdictRefusesDeploy } from "./scripts/lib/ponder-rpc-probe.ts";
const hostBase = (chainId) => `http://127.0.0.1:14001/main/evm/${chainId}`;
const results = await probeAllCommercialPonderRpcs({ rpcUrl: hostBase });
const refuses = results.some((r) => r.providers.some((p) => ponderRpcProbeVerdictRefusesDeploy(p.verdict)));
for (const r of results) {
  for (const p of r.providers) {
    console.log(`preflight_${process.env.PREFLIGHT_LABEL} chain=${r.chainId} verdict=${p.verdict} ok=${r.ok}${p.detail ? ` detail=${p.detail}` : ""}`);
  }
}
console.log(`preflight_${process.env.PREFLIGHT_LABEL}_summary refuses=${refuses} ok=${results.every((r) => r.ok)}`);
process.exit(refuses || !results.every((r) => r.ok) ? 1 : 0);
' | tee "${EVIDENCE_DIR}/preflight-${label}.txt"
}

echo "==> PREFLIGHT RED: history upstreams removed (plant-no-history)"
up_erpc_profile scripts/erpc-cutover-evidence/config/plant-no-history.ts
set +e
PREFLIGHT_LABEL=red run_preflight_through_erpc red
red_status=$?
set -e
if [[ "$red_status" == "0" ]]; then
  echo "ERROR: planted no-history preflight was green (expected red)" >&2
  exit 1
fi
echo "preflight_plant_red: ok (exit ${red_status})"

echo "==> PREFLIGHT GREEN: production table"
up_erpc_profile scripts/erpc/config/production.ts
PREFLIGHT_LABEL=green run_preflight_through_erpc green
echo "preflight_production_green: ok"

echo "==> up writer (fresh DB already via volume recreate)"
ERPC_IMAGE="$ERPC_IMAGE" PONDER_IMAGE="$PONDER_IMAGE" POSTGRES_PASSWORD="$POSTGRES_PASSWORD" \
  ERPC_CONFIG_PATH=scripts/erpc/config/production.ts \
  "${COMPOSE[@]}" up -d --force-recreate ponder

echo "==> wait for ponder tip (both chains; OPERATIONS tip check)"
# Full backfill from registry start blocks; bound so a hang is named.
# Tip = /ready 200, or /status block numbers within TIP_LAG_MAX of public RPC.
TIP_DEADLINE_SECS="${TIP_DEADLINE_SECS:-21600}" # 6h
TIP_LAG_MAX="${TIP_LAG_MAX:-30}"
started=$SECONDS
tip_ok=0
while (( SECONDS - started < TIP_DEADLINE_SECS )); do
  ready_code="$(curl -sf -o /dev/null -w "%{http_code}" "${PONDER_HTTP}/ready" 2>/dev/null || echo 000)"
  if status_json="$(curl -sf "${PONDER_HTTP}/status" 2>/dev/null)"; then
    printf '%s\n' "$status_json" >"${EVIDENCE_DIR}/status-latest.json"
    if node --import tsx -e '
const fs = await import("node:fs");
const raw = fs.readFileSync(process.argv[1], "utf8");
const lagMax = Number(process.argv[2]);
const readyCode = process.argv[3];
let data;
try { data = JSON.parse(raw); } catch { process.exit(2); }
// Ponder /status: { baseSepolia: { id, block: { number } }, ethereumSepolia: { … } }
const rows = [];
if (data && typeof data === "object" && !Array.isArray(data)) {
  for (const [name, row] of Object.entries(data)) {
    if (row && typeof row === "object" && "id" in row) {
      rows.push({ name, id: Number(row.id), number: Number(row.block?.number) });
    }
  }
}
async function tip(chainId) {
  const urls = {
    84532: "https://base-sepolia-rpc.publicnode.com",
    11155111: "https://sepolia.drpc.org",
  };
  const url = urls[chainId];
  if (!url) return null;
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] }),
  });
  const body = await res.json();
  return parseInt(body.result, 16);
}
let near = 0;
for (const row of rows) {
  if (row.id !== 84532 && row.id !== 11155111) continue;
  if (!Number.isFinite(row.number)) {
    console.log(`status_row chain=${row.id} name=${row.name} number=missing`);
    continue;
  }
  const rpcTip = await tip(row.id);
  const lag = rpcTip == null ? null : rpcTip - row.number;
  const ok = lag != null && lag >= 0 && lag <= lagMax;
  if (ok) near++;
  console.log(`status_row chain=${row.id} name=${row.name} indexed=${row.number} rpcTip=${rpcTip} lag=${lag} near=${ok}`);
}
if (readyCode === "200" && near >= 2) process.exit(0);
if (near >= 2) process.exit(0);
process.exit(1);
' "${EVIDENCE_DIR}/status-latest.json" "$TIP_LAG_MAX" "$ready_code"; then
      tip_ok=1
      break
    fi
  fi
  sleep 30
done

if [[ "$tip_ok" != "1" ]]; then
  echo "ERROR: writer did not reach tip within ${TIP_DEADLINE_SECS}s" >&2
  curl -si "${PONDER_HTTP}/ready" | head -20 >&2 || true
  curl -si "${PONDER_HTTP}/status" | head -40 >&2 || true
  "${COMPOSE[@]}" logs ponder 2>&1 | tail -80 >&2 || true
  exit 1
fi

echo "==> writer at tip; capture /status"
curl -sf "${PONDER_HTTP}/status" | tee "${EVIDENCE_DIR}/status-at-tip.json"
echo
curl -si "${PONDER_HTTP}/ready" | head -5 | tee "${EVIDENCE_DIR}/ready-at-tip.txt"

echo "==> tip rate sample (10 min) via eRPC metrics"
curl -sf "$ERPC_METRICS" >"${EVIDENCE_DIR}/metrics-t0.txt" || true
sleep 600
curl -sf "$ERPC_METRICS" >"${EVIDENCE_DIR}/metrics-t1.txt" || true

node --import tsx -e '
import { readFileSync, writeFileSync } from "node:fs";
function parseUpstream(text) {
  const out = new Map();
  for (const line of text.split(/\n/)) {
    if (!line || line.startsWith("#")) continue;
    // erpc_upstream_request_total{...method="eth_getBlockByNumber",...upstream="...",...} 123
    const m = /^(erpc_upstream_request_total|upstream_request_total)\{([^}]*)\}\s+([0-9.eE+-]+)/.exec(line);
    if (!m) continue;
    const labels = Object.fromEntries(
      [...m[2].matchAll(/([a-zA-Z_]+)="([^"]*)"/g)].map((x) => [x[1], x[2]]),
    );
    const key = `${labels.network ?? labels.chainId ?? "?"}|${labels.method ?? "?"}|${labels.upstream ?? labels.upstreamId ?? "?"}`;
    out.set(key, Number(m[3]));
  }
  return out;
}
const t0 = parseUpstream(readFileSync(process.argv[1], "utf8"));
const t1 = parseUpstream(readFileSync(process.argv[2], "utf8"));
const rows = [];
for (const [key, v1] of t1) {
  const v0 = t0.get(key) ?? 0;
  const delta = v1 - v0;
  if (delta <= 0) continue;
  const [network, method, upstream] = key.split("|");
  const perHour = (delta / 600) * 3600;
  rows.push({ network, method, upstream, delta, perHour: Math.round(perHour) });
}
rows.sort((a, b) => b.perHour - a.perHour);
console.log("tip_rate_sample_window_sec=600");
for (const r of rows) {
  console.log(`tip_rate network=${r.network} method=${r.method} upstream=${r.upstream} delta=${r.delta} per_hour≈${r.perHour}`);
}
const protectedHits = rows.filter((r) => /tenderly/i.test(r.upstream) && /getBlockByNumber/i.test(r.method));
const protectedTip = protectedHits.reduce((s, r) => s + r.delta, 0);
console.log(`tip_rate_protected_getBlockByNumber_delta=${protectedTip}`);
writeFileSync(process.argv[3], JSON.stringify({ rows, protectedTip }, null, 2));
' "${EVIDENCE_DIR}/metrics-t0.txt" "${EVIDENCE_DIR}/metrics-t1.txt" "${EVIDENCE_DIR}/tip-rates.json"

echo "==> evidence artifacts in ${EVIDENCE_DIR}"
ls -la "$EVIDENCE_DIR"
# Keep a copy under gitignored .local-evidence/ for the PR Evidence section.
mkdir -p .local-evidence/erpc-cutover
cp -a "${EVIDENCE_DIR}/." .local-evidence/erpc-cutover/
echo "erpc_cutover_evidence: green (copied to .local-evidence/erpc-cutover/)"
