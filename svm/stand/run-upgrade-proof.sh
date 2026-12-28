#!/usr/bin/env bash
# Stand proof of the real upgrade command against a local validator.
# Registry program ids, throwaway deployer, shipping artifacts. No Devnet writes.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
export PATH="${HOME}/.local/share/solana/install/active_release/bin:${HOME}/.cargo/bin:${PATH}"

RPC="${SVM_STAND_RPC:-http://127.0.0.1:8899}"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/kargain-svm-upgrade-proof.XXXXXX")"
export TMPDIR="$WORK/tmp"
LEDGER="$WORK/ledger"
EVIDENCE_DIR="$WORK/evidence"
PREV_GENESIS="$WORK/genesis-prev"
SHIP_BAK="$WORK/ship-bak"
DUMP="$WORK/dump"
mkdir -p "$TMPDIR" "$EVIDENCE_DIR" "$PREV_GENESIS" "$SHIP_BAK" "$DUMP"
EVIDENCE="$EVIDENCE_DIR/svm-40168.json"
VAL_PID=""
UPGRADE_NODE_PID=""

filter_cli() {
  grep -E -v -i \
    'seed phrase|Recover the intermediate|12-word|ephemeral keypair|To resume a deploy|solana-keygen recover|solana program close|=====|^[a-z]+( [a-z]+){11}$' \
    || true
}

cleanup() {
  if [[ -n "${VAL_PID}" ]]; then
    kill "$VAL_PID" 2>/dev/null || true
    wait "$VAL_PID" 2>/dev/null || true
  fi
  if [[ -f "$SHIP_BAK/kar_ascending.so" ]]; then
    cp "$SHIP_BAK/kar_ascending.so" svm/target/deploy-v3/kar_ascending.so
  fi
  if [[ -f "$SHIP_BAK/deploy-artifact.manifest.json" ]]; then
    cp "$SHIP_BAK/deploy-artifact.manifest.json" svm/target/deploy-v3/deploy-artifact.manifest.json
  fi
  rm -rf "$WORK"
}
trap cleanup EXIT INT TERM

echo "==> upgrade proof: shipping artifacts"
pnpm svm:build-artifacts -- --purpose upgradeable_ship

for stem in kar_pro_pass kar_pro_staking kar_passport kar_gateway kar_fixed_price kar_ascending; do
  cp "svm/target/deploy-v3/${stem}.so" "$SHIP_BAK/${stem}.so"
done
cp svm/target/deploy-v3/deploy-artifact.manifest.json "$SHIP_BAK/deploy-artifact.manifest.json"

echo "==> RED: no Agave folder on PATH"
set +e
HOME_ISO="$(mktemp -d "${TMPDIR:-/tmp}/kargain-agave-iso.XXXXXX")"
NODE_BIN="$(dirname "$(command -v node)")"
PNPM_BIN="$(dirname "$(command -v pnpm)")"
RED_AGAVE="$(
  HOME="$HOME_ISO" PATH="${NODE_BIN}:${PNPM_BIN}:/usr/bin:/bin" \
    pnpm svm:upgrade -- --rpc "$RPC" --dry-run 2>&1
)"
RED_AGAVE_RC=$?
set -e
rm -rf "$HOME_ISO"
if [[ "$RED_AGAVE_RC" -eq 0 ]]; then
  echo "ERROR: upgrade succeeded without Agave" >&2
  exit 1
fi
echo "$RED_AGAVE" | grep -q "svm-agave-cli: solana cannot start" || {
  echo "ERROR: missing Agave did not refuse by name:" >&2
  echo "$RED_AGAVE" >&2
  exit 1
}
echo "    red ok: solana cannot start"

solana-keygen new --no-bip39-passphrase -o "$WORK/deployer.json" --force >/dev/null
AUTH="$(solana-keygen pubkey "$WORK/deployer.json")"
export SOLANA_UPGRADE_AUTHORITY="$AUTH"
export SOLANA_DEPLOYER_PRIVATE_KEY
SOLANA_DEPLOYER_PRIVATE_KEY="$(pnpm exec tsx svm/stand/upgrade-proof-record.ts secret-base58 --keypair "$WORK/deployer.json")"

python3 - <<'PY' "$SHIP_BAK" "$PREV_GENESIS"
import pathlib, sys
src, dst = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])
for p in src.glob("*.so"):
    b = bytearray(p.read_bytes())
    b[-1] ^= 0xFF
    (dst / p.name).write_bytes(b)
PY

IDS_JSON="$(pnpm exec tsx svm/stand/upgrade-proof-record.ts ids)"
id_of() {
  python3 -c 'import json,sys; print(json.loads(sys.argv[1])[sys.argv[2]])' "$IDS_JSON" "$1"
}

start_validator() {
  if [[ -n "${VAL_PID}" ]]; then
    kill "$VAL_PID" 2>/dev/null || true
    wait "$VAL_PID" 2>/dev/null || true
    VAL_PID=""
  fi
  rm -rf "$LEDGER"
  mkdir -p "$LEDGER"
  local args=(--ledger "$LEDGER" --reset --quiet)
  local stem
  for stem in kar_pro_pass kar_pro_staking kar_passport kar_gateway kar_fixed_price kar_ascending; do
    args+=(--upgradeable-program "$(id_of "$stem")" "$PREV_GENESIS/${stem}.so" "$AUTH")
  done
  solana-test-validator "${args[@]}" >"$WORK/validator.log" 2>&1 &
  VAL_PID=$!
  local i
  for i in $(seq 1 90); do
    if solana cluster-version -u "$RPC" >/dev/null 2>&1; then
      return 0
    fi
    if ! kill -0 "$VAL_PID" 2>/dev/null; then
      echo "validator exited early" >&2
      cat "$WORK/validator.log" >&2
      exit 1
    fi
    sleep 1
  done
  echo "validator not ready" >&2
  exit 1
}

dump_chain() {
  local stem id
  for stem in kar_pro_pass kar_pro_staking kar_passport kar_gateway kar_fixed_price kar_ascending; do
    id="$(id_of "$stem")"
    solana program dump "$id" "$DUMP/${stem}.so" -u "$RPC" --keypair "$WORK/deployer.json" >/dev/null
  done
}

buffers_text() {
  solana program show --buffers --buffer-authority "$AUTH" -u "$RPC" --keypair "$WORK/deployer.json" || true
}

assert_record() {
  dump_chain
  pnpm exec tsx svm/stand/upgrade-proof-record.ts equals-chain --evidence "$EVIDENCE" --dump-dir "$DUMP"
}

assert_previous_binaries() {
  dump_chain
  python3 - "$PREV_GENESIS" "$DUMP" <<'PY'
import hashlib, pathlib, sys
prev, dump = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])
stems = [
  "kar_pro_pass", "kar_pro_staking", "kar_passport",
  "kar_gateway", "kar_fixed_price", "kar_ascending",
]
for stem in stems:
    prev_b = (prev / f"{stem}.so").read_bytes()
    dump_b = (dump / f"{stem}.so").read_bytes()
    if dump_b[:len(prev_b)] != prev_b or any(b != 0 for b in dump_b[len(prev_b):]):
        raise SystemExit(f"{stem} is not the previous binary")
    print(f"{stem} previous {hashlib.sha256(prev_b).hexdigest()}")
PY
}

assert_no_key_folder() {
  if compgen -G "$TMPDIR/kargain-svm-deploy-*" > /dev/null; then
    echo "ERROR: deployer key folder left under $TMPDIR:" >&2
    ls -ld "$TMPDIR"/kargain-svm-deploy-* >&2
    exit 1
  fi
}

assert_no_solana_deploy() {
  if pgrep -f "solana program deploy" >/dev/null; then
    echo "ERROR: solana program deploy still running" >&2
    pgrep -lf "solana program deploy" >&2
    exit 1
  fi
}

wait_upgrade_children_gone() {
  local i
  for i in $(seq 1 50); do
    if ! kill -0 "$UPGRADE_NODE_PID" 2>/dev/null \
      && ! pgrep -f "solana program deploy" >/dev/null; then
      return 0
    fi
    sleep 0.1
  done
  echo "ERROR: upgrade command or its Solana child did not stop" >&2
  ps -p "$UPGRADE_NODE_PID" -o pid=,comm=,args= >&2 || true
  pgrep -lf "solana program deploy" >&2 || true
  exit 1
}

require_upgrade_node() {
  local pid="$1"
  local comm args
  if [[ -z "$pid" ]] || ! kill -0 "$pid" 2>/dev/null; then
    echo "ERROR: upgrade node process missing" >&2
    exit 1
  fi
  comm="$(ps -p "$pid" -o comm= | tr -d '[:space:]')"
  args="$(ps -p "$pid" -o args=)"
  case "$comm" in
    node|*/node) ;;
    *)
      echo "ERROR: target $pid is not the upgrade node process: comm=$comm args=$args" >&2
      exit 1
      ;;
  esac
  case "$args" in
    *"scripts/svm-upgrade-in-place.ts"*) ;;
    *)
      echo "ERROR: target $pid is not the upgrade node process: $args" >&2
      exit 1
      ;;
  esac
}

stop_upgrade_node() {
  require_upgrade_node "$UPGRADE_NODE_PID"
  kill -9 "$UPGRADE_NODE_PID"
  wait "$UPGRADE_NODE_PID" 2>/dev/null || true
  wait_upgrade_children_gone
}

begin_upgrade_node() {
  local logfile="$1"
  local dir="$2"
  shift 2
  node --import tsx scripts/svm-upgrade-in-place.ts \
    --rpc "$RPC" --previous-dir "$dir" --evidence "$EVIDENCE" "$@" \
    >"$logfile" 2>&1 &
  UPGRADE_NODE_PID=$!
  require_upgrade_node "$UPGRADE_NODE_PID"
}

seed_evidence() {
  rm -f "$EVIDENCE"
  local head
  head="$(git rev-parse HEAD)"
  pnpm exec tsx svm/stand/upgrade-proof-record.ts seed \
    --evidence "$EVIDENCE" \
    --previous-dir "$PREV_GENESIS" \
    --authority "$AUTH" \
    --git-head "$head"
}

run_upgrade() {
  pnpm svm:upgrade -- --rpc "$RPC" --previous-dir "$1" --evidence "$EVIDENCE" "${@:2}"
}

echo "==> RED: no default CLI key (isolated HOME)"
HOME_ISO="$(mktemp -d "${TMPDIR:-/tmp}/kargain-cli-iso.XXXXXX")"
start_validator
set +e
SHOW_NO_KEY="$(HOME="$HOME_ISO" solana program show "$(id_of kar_pro_pass)" -u "$RPC" 2>&1)"
SHOW_NO_KEY_RC=$?
set -e
rm -rf "$HOME_ISO"
if [[ "$SHOW_NO_KEY_RC" -eq 0 ]]; then
  echo "ERROR: program show succeeded without a default CLI key" >&2
  exit 1
fi
echo "$SHOW_NO_KEY" | grep -qi "No default signer" || {
  echo "ERROR: expected No default signer, got:" >&2
  echo "$SHOW_NO_KEY" >&2
  exit 1
}
echo "    red ok: No default signer"

echo "==> RED: dry-run with too little SOL"
seed_evidence
set +e
RED_SOL="$(run_upgrade "$WORK/prev-sol" --dry-run 2>&1)"
RED_SOL_RC=$?
set -e
if [[ "$RED_SOL_RC" -eq 0 ]]; then
  echo "ERROR: dry-run succeeded with too little SOL" >&2
  exit 1
fi
echo "$RED_SOL" | grep -q "payer balance insufficient" || {
  echo "ERROR: dry-run did not refuse too little SOL:" >&2
  echo "$RED_SOL" >&2
  exit 1
}
echo "    red ok: payer balance insufficient"

echo "==> airdrop throwaway deployer"
solana airdrop 100 "$AUTH" -u "$RPC" --keypair "$WORK/deployer.json" >/dev/null

echo "==> GREEN: dry-run without a default CLI key"
HOME_ISO="$(mktemp -d "${TMPDIR:-/tmp}/kargain-cli-iso.XXXXXX")"
HOME="$HOME_ISO" run_upgrade "$WORK/prev-dry" --dry-run | filter_cli
rm -rf "$HOME_ISO"
echo "    green ok: dry-run without a default CLI key"

echo "==> subset kar_pro_pass,kar_passport"
seed_evidence
run_upgrade "$WORK/prev-subset" --programs kar_pro_pass,kar_passport | filter_cli
assert_record
echo "    subset ok"

echo "==> all six"
start_validator
solana airdrop 100 "$AUTH" -u "$RPC" --keypair "$WORK/deployer.json" >/dev/null
seed_evidence
run_upgrade "$WORK/prev-six" | filter_cli
assert_record
if buffers_text | grep -qE '^[1-9A-HJ-NP-Za-km-z]{32,}'; then
  echo "ERROR: finished run left buffers:" >&2
  buffers_text >&2
  exit 1
fi
echo "    all six ok"

echo "==> killed run, leftover buffer, rerun"
start_validator
solana airdrop 100 "$AUTH" -u "$RPC" --keypair "$WORK/deployer.json" >/dev/null
seed_evidence
begin_upgrade_node "$WORK/kill.log" "$WORK/prev-kill"
saw_buffer=0
for i in $(seq 1 120); do
  if buffers_text | grep -qE '^[1-9A-HJ-NP-Za-km-z]{32,}'; then
    saw_buffer=1
    break
  fi
  if ! kill -0 "$UPGRADE_NODE_PID" 2>/dev/null; then
    break
  fi
  sleep 0.2
done
if [[ "$saw_buffer" -eq 1 ]]; then
  echo "    red ok: buffer left by in-flight run"
  stop_upgrade_node
else
  wait "$UPGRADE_NODE_PID" 2>/dev/null || true
  echo "ERROR: killed-run proof never observed an upload buffer" >&2
  cat "$WORK/kill.log" >&2
  exit 1
fi
if ! buffers_text | grep -qE '^[1-9A-HJ-NP-Za-km-z]{32,}'; then
  echo "ERROR: kill did not leave a buffer" >&2
  buffers_text >&2
  exit 1
fi
run_upgrade "$WORK/prev-kill" | filter_cli
assert_record
if buffers_text | grep -qE '^[1-9A-HJ-NP-Za-km-z]{32,}'; then
  echo "ERROR: rerun left a buffer" >&2
  buffers_text >&2
  exit 1
fi
assert_no_solana_deploy
# SIGKILL cannot run the shred handler. Later signal proofs own the key-folder check.
rm -rf "$TMPDIR"/kargain-svm-deploy-*
echo "    green ok: rerun closed buffers and record equals chain"

echo "==> failure with automatic rollback"
start_validator
solana airdrop 100 "$AUTH" -u "$RPC" --keypair "$WORK/deployer.json" >/dev/null
seed_evidence
run_upgrade "$WORK/prev-fail" >"$WORK/fail.log" 2>&1 &
UP_PID=$!
saw_first=0
for i in $(seq 1 180); do
  digest="$(pnpm exec tsx svm/stand/upgrade-proof-record.ts sha256 --file "$SHIP_BAK/kar_pro_pass.so")"
  solana program dump "$(id_of kar_pro_pass)" "$DUMP/kar_pro_pass.so" -u "$RPC" --keypair "$WORK/deployer.json" >/dev/null || true
  if [[ -f "$DUMP/kar_pro_pass.so" ]]; then
    measured="$(python3 - <<'PY' "$DUMP/kar_pro_pass.so" "$SHIP_BAK/kar_pro_pass.so"
import hashlib,sys
dump=open(sys.argv[1],'rb').read(); ship=open(sys.argv[2],'rb').read()
print(hashlib.sha256(dump[:len(ship)]).hexdigest())
PY
)"
    if [[ "$measured" == "$digest" ]]; then
      saw_first=1
      break
    fi
  fi
  if ! kill -0 "$UP_PID" 2>/dev/null; then
    break
  fi
  sleep 0.2
done
if [[ "$saw_first" -ne 1 ]]; then
  echo "ERROR: first program never upgraded before planted failure" >&2
  cat "$WORK/fail.log" >&2
  exit 1
fi
printf 'x' > svm/target/deploy-v3/kar_ascending.so
set +e
wait "$UP_PID"
FAIL_RC=$?
set -e
cp "$SHIP_BAK/kar_ascending.so" svm/target/deploy-v3/kar_ascending.so
if [[ "$FAIL_RC" -eq 0 ]]; then
  echo "ERROR: planted failure did not fail the upgrade" >&2
  cat "$WORK/fail.log" >&2
  exit 1
fi
if grep -q "rollback failed" "$WORK/fail.log"; then
  echo "ERROR: automatic rollback reported rollback failed" >&2
  cat "$WORK/fail.log" >&2
  exit 1
fi
assert_previous_binaries
assert_record
echo "    automatic rollback ok"

echo "==> rollback command"
start_validator
solana airdrop 100 "$AUTH" -u "$RPC" --keypair "$WORK/deployer.json" >/dev/null
seed_evidence
run_upgrade "$WORK/prev-rb" | filter_cli
dump_chain
cp "$EVIDENCE" "$WORK/evidence-before-rollback-dry.json"
for stem in kar_pro_pass kar_pro_staking kar_passport kar_gateway kar_fixed_price kar_ascending; do
  cp "$DUMP/${stem}.so" "$DUMP/${stem}.before-rollback-dry.so"
done
RB_DRY="$(run_upgrade "$WORK/prev-rb" --rollback --dry-run)"
echo "$RB_DRY" | filter_cli
echo "$RB_DRY" | grep -q "would restore" || {
  echo "ERROR: rollback dry-run did not name a program and digest to restore:" >&2
  echo "$RB_DRY" >&2
  exit 1
}
if ! cmp -s "$EVIDENCE" "$WORK/evidence-before-rollback-dry.json"; then
  echo "ERROR: rollback dry-run changed the record" >&2
  exit 1
fi
dump_chain
for stem in kar_pro_pass kar_pro_staking kar_passport kar_gateway kar_fixed_price kar_ascending; do
  if ! cmp -s "$DUMP/${stem}.so" "$DUMP/${stem}.before-rollback-dry.so"; then
    echo "ERROR: rollback dry-run changed $stem on chain" >&2
    exit 1
  fi
done
echo "    rollback dry-run left chain and record unchanged"
mkdir -p "$WORK/prev-empty"
set +e
EMPTY_RB="$(run_upgrade "$WORK/prev-empty" --rollback --dry-run 2>&1)"
EMPTY_RB_RC=$?
set -e
if [[ "$EMPTY_RB_RC" -eq 0 ]]; then
  echo "ERROR: rollback dry-run accepted an empty previous-dir" >&2
  echo "$EMPTY_RB" >&2
  exit 1
fi
echo "$EMPTY_RB" | grep -q "no saved previous binaries to roll back" || {
  echo "ERROR: empty previous-dir did not refuse by name:" >&2
  echo "$EMPTY_RB" >&2
  exit 1
}
echo "    rollback dry-run refused an empty previous-dir"
run_upgrade "$WORK/prev-rb" --rollback | filter_cli
assert_previous_binaries
assert_record
echo "    rollback command ok"

echo "==> rollback after a later artifact of another size"
start_validator
solana airdrop 100 "$AUTH" -u "$RPC" --keypair "$WORK/deployer.json" >/dev/null
seed_evidence
run_upgrade "$WORK/prev-size" | filter_cli
python3 - <<'PY' svm/target/deploy-v3/kar_ascending.so svm/target/deploy-v3/deploy-artifact.manifest.json
import hashlib, json, pathlib, sys
so, man = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])
b = so.read_bytes()[:-1]
so.write_bytes(b)
doc = json.loads(man.read_text())
for row in doc["programs"]:
    if row["stem"] == "kar_ascending":
        row["sha256"] = hashlib.sha256(b).hexdigest()
        row["bytes"] = len(b)
man.write_text(json.dumps(doc, indent=2) + "\n")
PY
run_upgrade "$WORK/prev-size" --rollback | filter_cli
cp "$SHIP_BAK/kar_ascending.so" svm/target/deploy-v3/kar_ascending.so
cp "$SHIP_BAK/deploy-artifact.manifest.json" svm/target/deploy-v3/deploy-artifact.manifest.json
assert_previous_binaries
echo "    later-size rollback ok"

echo "==> only kar_passport changed, new previous-dir"
if [[ -n "${VAL_PID}" ]]; then
  kill "$VAL_PID" 2>/dev/null || true
  wait "$VAL_PID" 2>/dev/null || true
  VAL_PID=""
fi
rm -rf "$LEDGER"
mkdir -p "$LEDGER"
args=(--ledger "$LEDGER" --reset --quiet)
for stem in kar_pro_pass kar_pro_staking kar_gateway kar_fixed_price kar_ascending; do
  args+=(--upgradeable-program "$(id_of "$stem")" "$SHIP_BAK/${stem}.so" "$AUTH")
done
args+=(--upgradeable-program "$(id_of kar_passport)" "$PREV_GENESIS/kar_passport.so" "$AUTH")
solana-test-validator "${args[@]}" >"$WORK/validator.log" 2>&1 &
VAL_PID=$!
for i in $(seq 1 90); do
  solana cluster-version -u "$RPC" >/dev/null 2>&1 && break
  sleep 1
done
solana airdrop 100 "$AUTH" -u "$RPC" --keypair "$WORK/deployer.json" >/dev/null
python3 - "$EVIDENCE" "$SHIP_BAK" "$PREV_GENESIS" "$AUTH" <<'PY'
import hashlib, json, pathlib, subprocess, sys
evidence, ship, prev, auth = sys.argv[1:]
ids = json.loads(subprocess.check_output(["pnpm","exec","tsx","svm/stand/upgrade-proof-record.ts","ids"], text=True))
head = subprocess.check_output(["git","rev-parse","HEAD"], text=True).strip()
programs = {}
for key, pid in ids.items():
    src = pathlib.Path(prev if key == "kar_passport" else ship) / f"{key}.so"
    b = src.read_bytes()
    programs[key] = {
        "programId": pid,
        "soSha256": hashlib.sha256(b).hexdigest(),
        "soBytes": len(b),
        "sourceGitHead": head,
        "upgradeAuthority": auth,
        "deploySlot": 0,
    }
pathlib.Path(evidence).write_text(json.dumps({"cluster":"local-stand","eid":40168,"programs":programs}, indent=2) + "\n")
PY
run_upgrade "$WORK/prev-partial" --dry-run | filter_cli
run_upgrade "$WORK/prev-partial" | filter_cli
assert_record
echo "    partial change ok"

echo "==> previous-dir from another operation"
start_validator
solana airdrop 100 "$AUTH" -u "$RPC" --keypair "$WORK/deployer.json" >/dev/null
seed_evidence
run_upgrade "$WORK/prev-reuse" | filter_cli
python3 - <<'PY' svm/target/deploy-v3/kar_ascending.so svm/target/deploy-v3/deploy-artifact.manifest.json
import hashlib, json, pathlib, sys
so, man = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])
b = bytearray(so.read_bytes())
b[-1] ^= 0xFF
so.write_bytes(b)
doc = json.loads(man.read_text())
for row in doc["programs"]:
    if row["stem"] == "kar_ascending":
        row["sha256"] = hashlib.sha256(b).hexdigest()
        row["bytes"] = len(b)
man.write_text(json.dumps(doc, indent=2) + "\n")
PY
set +e
REUSE="$(run_upgrade "$WORK/prev-reuse" 2>&1)"
REUSE_RC=$?
set -e
cp "$SHIP_BAK/kar_ascending.so" svm/target/deploy-v3/kar_ascending.so
cp "$SHIP_BAK/deploy-artifact.manifest.json" svm/target/deploy-v3/deploy-artifact.manifest.json
if [[ "$REUSE_RC" -eq 0 ]]; then
  echo "ERROR: reused previous-dir accepted a later operation" >&2
  echo "$REUSE" >&2
  exit 1
fi
echo "$REUSE" | grep -q "neither the saved previous nor the new binary" || {
  echo "ERROR: reused previous-dir did not refuse by name:" >&2
  echo "$REUSE" >&2
  exit 1
}
echo "    previous-dir reuse refused"

for sig in INT TERM HUP; do
  echo "==> ${sig} during live upgrade"
  start_validator
  solana airdrop 100 "$AUTH" -u "$RPC" --keypair "$WORK/deployer.json" >/dev/null
  seed_evidence
  begin_upgrade_node "$WORK/${sig}.log" "$WORK/prev-${sig}"
  saw_buffer=0
  for i in $(seq 1 120); do
    if buffers_text | grep -qE '^[1-9A-HJ-NP-Za-km-z]{32,}'; then
      saw_buffer=1
      break
    fi
    if ! kill -0 "$UPGRADE_NODE_PID" 2>/dev/null; then
      break
    fi
    sleep 0.2
  done
  if [[ "$saw_buffer" -ne 1 ]]; then
    echo "ERROR: ${sig} proof never observed an upload buffer" >&2
    cat "$WORK/${sig}.log" >&2
    exit 1
  fi
  require_upgrade_node "$UPGRADE_NODE_PID"
  kill -s "$sig" "$UPGRADE_NODE_PID"
  set +e
  wait "$UPGRADE_NODE_PID"
  SIG_RC=$?
  set -e
  if grep -q "upgrade complete" "$WORK/${sig}.log"; then
    echo "ERROR: ${sig} did not stop the upgrade command" >&2
    cat "$WORK/${sig}.log" >&2
    exit 1
  fi
  if [[ "$SIG_RC" -eq 0 ]]; then
    echo "ERROR: ${sig} left the upgrade command with exit 0" >&2
    exit 1
  fi
  wait_upgrade_children_gone
  assert_no_solana_deploy
  assert_no_key_folder
  run_upgrade "$WORK/prev-${sig}" | filter_cli
  assert_record
  assert_no_solana_deploy
  assert_no_key_folder
  echo "    ${sig} stopped, key folder gone, rerun resumed"
done

echo "==> stand upgrade proof complete"
