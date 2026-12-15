#!/usr/bin/env bash
# Metadata-capture replay harness (ADR 0020 / #101 switch): Hardhat + Postgres +
# fixture gateway → dual-identity Ponder suite. Product handlers never fetch;
# readers join kargain_metadata. P1: identity A with the gateway up, identity B
# with the network blocked at the process boundary, store present in both →
# answers equal. Plants use the overlay + gateway to turn those checks red.
# Own Postgres (55435) and Ponder HTTP port (42135 — never 42069). Cleanup kills
# only recorded process groups and the fixture gateway this script started.
# Usage (from repo root): pnpm test:metadata-capture:replay
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
# shellcheck source=lib/harness-postgres.sh
source "${ROOT}/scripts/lib/harness-postgres.sh"

REPLAY_PG_NAME="${KARGAIN_METADATA_REPLAY_PG_NAME:-kargain-metadata-replay-pg}"
REPLAY_PG_PORT="${KARGAIN_METADATA_REPLAY_PG_PORT:-55435}"
REPLAY_PG_PASSWORD="${KARGAIN_METADATA_REPLAY_PG_PASSWORD:-replay_local}"
# Own HTTP port — never 42069 (developer / e2e default).
REPLAY_PONDER_PORT="${KARGAIN_METADATA_REPLAY_PONDER_PORT:-42135}"
REPLAY_NODE_LOG="${KARGAIN_METADATA_REPLAY_NODE_LOG:-/tmp/kargain-metadata-replay-node.log}"
REPLAY_WORKDIR="${KARGAIN_METADATA_REPLAY_WORKDIR:-/tmp/kargain-metadata-replay-work}"
REPLAY_GATEWAY_LOG="${KARGAIN_METADATA_REPLAY_GATEWAY_LOG:-/tmp/kargain-metadata-replay-gateway.log}"

NODE_PID=""
GATEWAY_PID=""
STARTED_PG=0

print_harness_logs() {
  echo "---- Hardhat node log (tail) ----" >&2
  tail -n 80 "${REPLAY_NODE_LOG}" 2>/dev/null >&2 || true
  echo "---- Fixture gateway log (tail) ----" >&2
  tail -n 40 "${REPLAY_GATEWAY_LOG}" 2>/dev/null >&2 || true
  echo "---- Ponder logs (tail) ----" >&2
  if [[ -d "${REPLAY_WORKDIR}" ]]; then
    # shellcheck disable=SC2012
    for f in "${REPLAY_WORKDIR}"/ponder-*.log; do
      if [[ -f "${f}" ]]; then
        echo "==== ${f} ====" >&2
        tail -n 80 "${f}" 2>/dev/null >&2 || true
      fi
    done
  fi
}

cleanup() {
  if [[ -n "${GATEWAY_PID}" ]] && kill -0 "${GATEWAY_PID}" 2>/dev/null; then
    kill "${GATEWAY_PID}" 2>/dev/null || true
    wait "${GATEWAY_PID}" 2>/dev/null || true
  fi
  if [[ -n "${NODE_PID}" ]] && kill -0 "${NODE_PID}" 2>/dev/null; then
    kill "${NODE_PID}" 2>/dev/null || true
    wait "${NODE_PID}" 2>/dev/null || true
  fi
  # Only process groups this harness/suite recorded — never kill by port filter.
  if [[ -f "${REPLAY_WORKDIR}/ponder.pids" ]]; then
    while IFS= read -r pid || [[ -n "${pid}" ]]; do
      [[ -n "${pid}" ]] || continue
      kill -TERM -"${pid}" 2>/dev/null || kill -TERM "${pid}" 2>/dev/null || true
    done < "${REPLAY_WORKDIR}/ponder.pids"
  fi
  if [[ "${STARTED_PG}" == "1" ]]; then
    docker rm -f -v "${REPLAY_PG_NAME}" >/dev/null 2>&1 || true
  fi
  rm -rf "${REPLAY_WORKDIR}"
}
trap cleanup EXIT INT TERM

if ! command -v docker >/dev/null 2>&1; then
  echo "ERROR: docker is required for test:metadata-capture:replay" >&2
  exit 1
fi

rm -rf "${REPLAY_WORKDIR}"
mkdir -p "${REPLAY_WORKDIR}"

echo "==> Starting Hardhat node…"
npx hardhat node > "${REPLAY_NODE_LOG}" 2>&1 &
NODE_PID=$!

HARDHAT_READY=0
for _ in $(seq 1 30); do
  if curl -sf --max-time 2 -X POST -H "Content-Type: application/json" \
    --data '{"jsonrpc":"2.0","method":"eth_chainId","params":[],"id":1}' \
    http://127.0.0.1:8545 >/dev/null 2>&1; then
    HARDHAT_READY=1
    break
  fi
  sleep 1
done
if [[ "${HARDHAT_READY}" != "1" ]]; then
  echo "ERROR: Hardhat node did not answer eth_chainId on :8545 within 30s" >&2
  print_harness_logs
  exit 1
fi

echo "==> Deploying to localhost…"
if ! pnpm deploy:local; then
  echo "ERROR: pnpm deploy:local failed" >&2
  print_harness_logs
  exit 1
fi

eval "$(node --import tsx "$ROOT/scripts/lib/print-local-env.ts")"
unset PONDER_KAR_PASSPORT_ADDRESS PONDER_KAR_PRO_PASS_ADDRESS PONDER_KAR_PRO_STAKING_ADDRESS \
  PONDER_FIXED_PRICE_CONSIGNMENT_ADDRESS PONDER_ASCENDING_CONSIGNMENT_ADDRESS \
  PONDER_USDC_ADDRESS PONDER_NATIVE_FEED_ADDRESS
export PONDER_ENABLE_LOCAL=1
export PONDER_LOCAL_ONLY=1
export PONDER_RPC_URL_31337=http://127.0.0.1:8545
export PONDER_START_BLOCK_31337=0
export KARGAIN_METADATA_REPLAY_PONDER_PORT="${REPLAY_PONDER_PORT}"
export PONDER_SQL_API_URL="http://127.0.0.1:${REPLAY_PONDER_PORT}"
unset PONDER_PGLITE_DIR

STARTED_PG=1
if ! harness_postgres_start "${REPLAY_PG_NAME}" ponder "${REPLAY_PG_PASSWORD}" kargain_ponder "${REPLAY_PG_PORT}"; then
  print_harness_logs
  exit 1
fi

export DATABASE_URL="postgresql://ponder:${REPLAY_PG_PASSWORD}@127.0.0.1:${REPLAY_PG_PORT}/kargain_ponder"

echo "==> Applying empty kargain_svm_projection (UNION arm)…"
docker exec -i "${REPLAY_PG_NAME}" psql -U ponder -d kargain_ponder \
  < "$ROOT/svm-ingest/db/projection-schema.sql" >/dev/null

echo "==> Applying kargain_metadata (ADR 0020 join tables)…"
node --import tsx -e '
import pg from "pg";
import { applyMetadataCaptureSchema } from "./lib/metadata-capture/schema.ts";
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
await applyMetadataCaptureSchema(pool);
await pool.end();
'

export REPLAY_WORKDIR
echo "==> Writing fixture gateway map…"
node --import tsx - <<'NODE'
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { readHarnessPassport } from "./test/fixtures/ar-gateway-metadata/index.ts";
import { buildKarProMetadataJson } from "./lib/kar-pro/kar-pro-metadata.ts";

const work = process.env.REPLAY_WORKDIR!;
const passport = readHarnessPassport("type3");
const karProId = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const karProBody = buildKarProMetadataJson({
  categoryIndex: 2,
  name: "Replay Verifier",
  slug: "replay-verifier",
  location: {
    placeId: "ChIJReplayPlaceId0001",
    countryCode: "PT",
    label: "Lisbon",
    city: "Lisbon",
  },
});
const karProPath = join(work, "kar-pro.json");
const passportPath = join(work, "passport.json");
writeFileSync(passportPath, passport.payload);
writeFileSync(karProPath, karProBody);
writeFileSync(
  join(work, "gateway-map.json"),
  JSON.stringify({ [passport.id]: passportPath, [karProId]: karProPath }),
);
writeFileSync(
  join(work, "ids.json"),
  JSON.stringify({
    passportId: passport.id,
    passportUri: `ar://${passport.id}`,
    karProId,
    karProUri: `ar://${karProId}`,
    make: "Honda",
    vin: "1HGBH41JXMN109186",
    slug: "replay-verifier",
  }),
);
console.log(`passport=${passport.id} karPro=${karProId}`);
NODE

echo "==> Starting fixture gateway…"
node --import tsx "$ROOT/scripts/lib/metadata-replay-fixture-gateway.ts" \
  --port 0 --map "${REPLAY_WORKDIR}/gateway-map.json" \
  > "${REPLAY_GATEWAY_LOG}" 2>&1 &
GATEWAY_PID=$!

GATEWAY_PORT=""
for _ in $(seq 1 30); do
  if [[ -f "${REPLAY_GATEWAY_LOG}" ]]; then
    GATEWAY_PORT="$(sed -n 's/^GATEWAY_PORT=//p' "${REPLAY_GATEWAY_LOG}" | head -n1 || true)"
    if [[ -n "${GATEWAY_PORT}" ]]; then
      break
    fi
  fi
  if ! kill -0 "${GATEWAY_PID}" 2>/dev/null; then
    echo "ERROR: fixture gateway exited before binding a port" >&2
    print_harness_logs
    exit 1
  fi
  sleep 0.2
done
if [[ -z "${GATEWAY_PORT}" ]]; then
  echo "ERROR: fixture gateway did not print GATEWAY_PORT" >&2
  print_harness_logs
  exit 1
fi

export KARGAIN_METADATA_REPLAY_GATEWAY_PORT="${GATEWAY_PORT}"
export KARGAIN_METADATA_REPLAY_GATEWAY_PID="${GATEWAY_PID}"
echo "${GATEWAY_PID}" > "${REPLAY_WORKDIR}/gateway.pid"
export KARGAIN_METADATA_REPLAY_FIXTURE_GATEWAY="http://127.0.0.1:${GATEWAY_PORT}"
export KARGAIN_METADATA_REPLAY=1
# Join-at-read: live and blocked identities must answer the same (ADR 0020 P1).
export KARGAIN_METADATA_REPLAY_ASSERT=equality
export KARGAIN_METADATA_REPLAY_IDS_PATH="${REPLAY_WORKDIR}/ids.json"
export KARGAIN_METADATA_REPLAY_WORKDIR="${REPLAY_WORKDIR}"
export KARGAIN_METADATA_REPLAY_PG_NAME="${REPLAY_PG_NAME}"

echo "==> Fixture gateway on ${KARGAIN_METADATA_REPLAY_FIXTURE_GATEWAY}"
echo "==> Running metadata-capture replay suite…"
set +e
pnpm test:metadata-capture:replay:suite
STATUS=$?
set -e
if [[ "${STATUS}" != "0" ]]; then
  echo "ERROR: metadata-capture replay suite failed (exit ${STATUS})" >&2
  print_harness_logs
  exit "${STATUS}"
fi

echo "==> metadata-capture replay passed."
