#!/usr/bin/env bash
# Deploy stand programs through the upgradeable loader onto a running
# local validator. Program ids come from *-keypair.json beside the .so
# (KARGAIN_SVM_STAND_DEPLOY_DIR, default svm/target/stand-v3 for stand upgradeable arch).
# No Devnet writes. Never mutate global CLI config; every CLI call passes -u/--keypair.
#
# Prerequisites: validator up at RPC; artifacts built via svm:build-artifacts
# --purpose stand_upgradeable (or upgradeable_ship for commercial-only).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEPLOY="${KARGAIN_SVM_STAND_DEPLOY_DIR:-$ROOT/target/stand-v3}"
export PATH="${HOME}/.local/share/solana/install/active_release/bin:${HOME}/.cargo/bin:${PATH}"

RPC="${SVM_STAND_RPC:-http://127.0.0.1:8899}"
WORK="${SVM_STAND_DEPLOY_WORK:-/tmp/kargain-svm-stand-deploy}"
PAYER="$WORK/payer.json"
rm -rf "$WORK"
mkdir -p "$WORK"

filter_cli() {
  # Drop buffer-recovery banners and bare 12-word mnemonic lines (never log key material).
  grep -E -v -i \
    'seed phrase|Recover the intermediate|12-word|ephemeral keypair|To resume a deploy|solana-keygen recover|solana program close|=====|^[a-z]+( [a-z]+){11}$' \
    || true
}

need_cmd() {
  command -v "$1" >/dev/null 2>&1 || {
    echo "missing $1" >&2
    exit 1
  }
}
need_cmd solana
need_cmd solana-keygen

solana-keygen new --no-bip39-passphrase -o "$PAYER" --force >/dev/null
solana-keygen new --no-bip39-passphrase -o "$WORK/upgrade-authority.json" --force >/dev/null
AUTH="$(solana-keygen pubkey "$WORK/upgrade-authority.json")"
echo "stand upgradeable deploy → $RPC (upgrade-authority $AUTH)"

# Airdrop failure is red; assert non-zero balance before deploy.
solana airdrop 100 -u "$RPC" --keypair "$PAYER" >/dev/null
BAL_RAW="$(solana balance -u "$RPC" --keypair "$PAYER" --lamports)"
BAL_LAMPORTS="$(echo "$BAL_RAW" | awk '{print $1}')"
if [[ -z "${BAL_LAMPORTS}" || "${BAL_LAMPORTS}" -le 0 ]]; then
  echo "ERROR: payer balance after airdrop is zero (${BAL_RAW})" >&2
  exit 1
fi

deploy_one() {
  local name="$1"
  local so="$DEPLOY/${name}.so"
  local kp="$DEPLOY/${name}-keypair.json"
  if [[ ! -f "$so" || ! -f "$kp" ]]; then
    echo "missing $so or $kp — build via pnpm svm:build-artifacts -- --purpose stand_upgradeable" >&2
    exit 1
  fi
  local pid
  pid="$(solana-keygen pubkey "$kp")"
  echo "  deploy $name → $pid"
  MAX_ARGS=()
  if [[ -n "${KARGAIN_SVM_STAND_MAX_LEN_DIR:-}" && -f "${KARGAIN_SVM_STAND_MAX_LEN_DIR}/${name}.so" ]]; then
    base_len="$(wc -c < "$so" | tr -d ' ')"
    up_len="$(wc -c < "${KARGAIN_SVM_STAND_MAX_LEN_DIR}/${name}.so" | tr -d ' ')"
    max_len="$base_len"
    if [[ "$up_len" -gt "$max_len" ]]; then
      max_len="$up_len"
    fi
    MAX_ARGS=(--max-len "$max_len")
    echo "  max-len $name $max_len"
  fi
  set +e
  OUT="$(solana program deploy "$so" \
    -u "$RPC" \
    --program-id "$kp" \
    --upgrade-authority "$WORK/upgrade-authority.json" \
    --keypair "$PAYER" \
    "${MAX_ARGS[@]}" 2>&1)"
  RC=$?
  set -e
  echo "$OUT" | filter_cli
  if [[ "$RC" -ne 0 ]]; then
    echo "deploy $name failed (exit $RC)" >&2
    exit 1
  fi
  SHOW="$(solana program show "$pid" -u "$RPC" --keypair "$PAYER")"
  if ! echo "$SHOW" | grep -q "Authority: $AUTH"; then
    echo "FAIL: $name authority mismatch" >&2
    echo "$SHOW" >&2
    exit 1
  fi
  if ! echo "$SHOW" | grep -q "Owner: BPFLoaderUpgradeab1e"; then
    echo "FAIL: $name not owned by upgradeable loader" >&2
    echo "$SHOW" >&2
    exit 1
  fi
}

for name in mock_endpoint kar_passport kar_gateway mock_staking kar_pro_staking kar_pro_pass money_harness consignment_harness kar_fixed_price kar_ascending; do
  deploy_one "$name"
done

echo "stand upgradeable deploy PASS (10 programs)"
