#!/usr/bin/env bash
# Local upgradeable-stand compatibility: base programs, open lots, hold, upgrade, then settle paths.
# Creates only stand-owned validator, payer, and scratch keys. Never prints key material.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
export PATH="${HOME}/.local/share/solana/install/active_release/bin:${HOME}/.cargo/bin:${PATH}"
export NODE_PATH="${ROOT}/svm/lab/node_modules${NODE_PATH:+:$NODE_PATH}"

BASE_ELF_DIR="${KARGAIN_192_BASE_ELF_DIR:-/tmp/kargain-192-base-elfs}"
DEPLOY_DIR="$ROOT/svm/target/stand-v3"
COMPAT_DIR="$(mktemp -d "${TMPDIR:-/tmp}/kargain-192-compat.XXXXXX")"
STAND_PAYER=""
VAL_PID=""
VAL_LOG=""

cleanup() {
  if [[ -n "${VAL_PID}" ]]; then
    kill "$VAL_PID" 2>/dev/null || true
    wait "$VAL_PID" 2>/dev/null || true
  fi
  if [[ -n "${STAND_PAYER}" && -f "${STAND_PAYER}" ]]; then
    rm -f "${STAND_PAYER}"
  fi
  if [[ -n "${VAL_LOG}" && -f "${VAL_LOG}" ]]; then
    rm -f "${VAL_LOG}"
  fi
  rm -rf "$COMPAT_DIR"
  rm -rf /tmp/kargain-svm-stand-deploy
}
trap cleanup EXIT INT TERM

if [[ ! -d "$BASE_ELF_DIR" ]]; then
  echo "missing base ELF dir $BASE_ELF_DIR" >&2
  exit 1
fi

echo "==> install base ELFs into stand-v3 (keypairs stay)"
for so in "$BASE_ELF_DIR"/*.so; do
  cp "$so" "$DEPLOY_DIR/$(basename "$so")"
done

echo "==> build upgraded stand programs"
pnpm svm:build-artifacts -- --purpose stand_upgradeable --programs mock-endpoint,kar-passport,kar-gateway,mock-staking,kar-pro-staking,kar-pro-pass,money-harness,consignment-harness,kar-fixed-price,kar-ascending
UPGRADED_DIR="$(mktemp -d "${TMPDIR:-/tmp}/kargain-192-upgraded.XXXXXX")"
for stem in kar_pro_pass kar_pro_staking kar_passport kar_gateway kar_fixed_price kar_ascending mock_endpoint mock_staking money_harness consignment_harness; do
  cp "$DEPLOY_DIR/${stem}.so" "$UPGRADED_DIR/${stem}.so"
done
for so in "$BASE_ELF_DIR"/*.so; do
  cp "$so" "$DEPLOY_DIR/$(basename "$so")"
done

STAND_PAYER="$(mktemp "${TMPDIR:-/tmp}/kargain-svm-stand-payer.XXXXXX.json")"
solana-keygen new --no-bip39-passphrase -o "$STAND_PAYER" --force >/dev/null
export SOLANA_KEYPAIR="$STAND_PAYER"
export KARGAIN_SVM_STAND_DEPLOY_DIR="$DEPLOY_DIR"
export KARGAIN_SVM_STAND_LOAD=upgradeable
export KARGAIN_192_COMPAT_DIR="$COMPAT_DIR"

pnpm exec tsx svm/stand/wait-stand-ready.ts
VAL_LOG="$(mktemp -t kargain-svm-stand.XXXXXX.log)"
KARGAIN_SVM_STAND_LOAD=upgradeable KARGAIN_SVM_STAND_DEPLOY_DIR="$DEPLOY_DIR" ./svm/stand/start-validator.sh >"$VAL_LOG" 2>&1 &
VAL_PID=$!
pnpm exec tsx svm/stand/wait-stand-ready.ts --skip-isolation
KARGAIN_SVM_STAND_DEPLOY_DIR="$DEPLOY_DIR" KARGAIN_SVM_STAND_MAX_LEN_DIR="$UPGRADED_DIR" ./svm/stand/deploy-stand-programs.sh

echo "==> compat pre (base programs)"
pnpm exec tsx svm/stand/live-upgrade-compat.ts pre

PASS_ID="$(solana-keygen pubkey "$DEPLOY_DIR/kar_pro_pass-keypair.json")"
STAKING_ID="$(solana-keygen pubkey "$DEPLOY_DIR/kar_pro_staking-keypair.json")"
PASSPORT_ID="$(solana-keygen pubkey "$DEPLOY_DIR/kar_passport-keypair.json")"
GATEWAY_ID="$(solana-keygen pubkey "$DEPLOY_DIR/kar_gateway-keypair.json")"
FP_ID="$(solana-keygen pubkey "$DEPLOY_DIR/kar_fixed_price-keypair.json")"
ASC_ID="$(solana-keygen pubkey "$DEPLOY_DIR/kar_ascending-keypair.json")"

for stem in kar_pro_pass kar_pro_staking kar_passport kar_gateway kar_fixed_price kar_ascending; do
  cp "$UPGRADED_DIR/${stem}.so" "$DEPLOY_DIR/${stem}.so"
done

GUARDIAN_KP="$(mktemp "${TMPDIR:-/tmp}/kargain-192-guardian.XXXXXX.json")"
solana-keygen new --no-bip39-passphrase -o "$GUARDIAN_KP" --force >/dev/null
GUARDIAN="$(solana-keygen pubkey "$GUARDIAN_KP")"
rm -f "$GUARDIAN_KP"

echo "==> six-program stand upgrade"
AUTH_KP=/tmp/kargain-svm-stand-deploy/upgrade-authority.json
upgrade_one() {
  local stem="$1"
  local pid="$2"
  echo "  upgrade $stem → $pid"
  solana program deploy "$DEPLOY_DIR/${stem}.so" \
    -u http://127.0.0.1:8899 \
    --program-id "$DEPLOY_DIR/${stem}-keypair.json" \
    --upgrade-authority "$AUTH_KP" \
    --keypair "$SOLANA_KEYPAIR"
  local dump
  dump="$(mktemp "${TMPDIR:-/tmp}/kargain-192-dump.XXXXXX.so")"
  solana program dump "$pid" "$dump" -u http://127.0.0.1:8899 --keypair "$SOLANA_KEYPAIR" >/dev/null
  python3 - "$DEPLOY_DIR/${stem}.so" "$dump" << 'PY'
import sys
want = open(sys.argv[1], "rb").read()
got = open(sys.argv[2], "rb").read()
if got[: len(want)] != want:
    raise SystemExit("on-chain bytes differ from the upgraded ELF")
PY
  rm -f "$dump"
}
upgrade_one kar_pro_pass "$PASS_ID"
upgrade_one kar_pro_staking "$STAKING_ID"
upgrade_one kar_passport "$PASSPORT_ID"
upgrade_one kar_gateway "$GATEWAY_ID"
upgrade_one kar_fixed_price "$FP_ID"
upgrade_one kar_ascending "$ASC_ID"
pnpm exec tsx svm/stand/live-upgrade-compat.ts guardian "$GUARDIAN"

echo "==> compat post (upgraded programs)"
pnpm exec tsx svm/stand/live-upgrade-compat.ts post
rm -rf "$UPGRADED_DIR"
echo "==> upgrade compatibility PASS"
