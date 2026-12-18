#!/usr/bin/env bash
# Local Docker rehearsal of the current Ponder deploy (ADR 0016 / #138).
# Acceptance through scripts/ponder-deploy.sh against production
# docker-compose.yml only — no second eRPC Compose definition.
#
#   scripts/ponder-deploy-rehearsal.sh [<implementation ref>]
#
# Default: HEAD of this checkout (must be committed). Proves:
#   1) erpc absent → started;
#   2) upstream-table-only commit → erpc recreated, writer unchanged;
#   3) erpc unhealthy → named refusal.
#
# Owns only: Compose project kargain-rehearsal (containers, network, volumes),
# images of repository kargain-rehearsal-ponder, and a scratch clone outside
# the repository. All are removed on exit.
set -euo pipefail
if ((BASH_VERSINFO[0] * 100 + BASH_VERSINFO[1] < 404)); then
  printf 'rehearsal_refused: bash 4.4+ required, found %s\n' "$BASH_VERSION"
  exit 2
fi
shopt -s inherit_errexit

project=kargain-rehearsal
repo=kargain-rehearsal-ponder
production_repo=kargain-ponder

root=$(git rev-parse --show-toplevel)
impl_sha=$(git -C "$root" rev-parse --verify "${1:-HEAD}^{commit}")
scratch=$(mktemp -d "${TMPDIR:-/tmp}/kargain-rehearsal.XXXXXX")
clone="$scratch/repo"
compose=(docker compose -p "$project")
export PONDER_IMAGE_REPOSITORY="$repo"
SECONDS=0

host_evidence() {
  printf 'rehearsal_host %s volumes=%s\n' "$1" "$(docker volume ls -q | wc -l | tr -d ' ')"
  printf 'rehearsal_host %s %s_tags=%s\n' "$1" "$production_repo" \
    "$(docker images "$production_repo" --format '{{.Tag}}' | sort | tr '\n' ',')"
}

cleaned=0
cleanup() {
  local status=$?
  trap - EXIT INT TERM
  if [ "$cleaned" = 0 ]; then
    cleaned=1
    if [ -d "$clone/.ponder-deploy" ] && docker image inspect "$repo:deploy" >/dev/null 2>&1; then
      docker run --rm -v "$clone/.ponder-deploy:/d" --entrypoint sh "$repo:deploy" \
        -c 'rm -rf /d/* /d/.[!.]*' || true
    fi
    if [ -f "$clone/docker-compose.yml" ]; then
      (cd "$clone" && "${compose[@]}" --profile deploy down -v --remove-orphans --timeout 5) || true
    fi
    local ref id
    while IFS= read -r ref; do
      docker rmi -f "$ref" >/dev/null || true
    done < <(docker images "$repo" --format '{{.Repository}}:{{.Tag}}' | grep -v ':<none>$' || true)
    while IFS= read -r id; do
      docker rmi -f "$id" >/dev/null || true
    done < <(docker images -q --filter "label=com.kargain.ponder.repository=$repo" | sort -u)
    rm -rf "$scratch"
    host_evidence after
    printf 'rehearsal_wall_seconds=%s\n' "$SECONDS"
  fi
  exit "$status"
}
trap cleanup EXIT INT TERM

fail() {
  printf 'rehearsal_failed: %s\n' "$*"
  exit 1
}

host_evidence before

git init -q "$clone"
git -C "$clone" fetch -q "$root" '+refs/*:refs/source/*' '+HEAD:refs/source/HEAD'
git -C "$clone" -c advice.detachedHead=false checkout -q "$impl_sha"

{
  printf 'POSTGRES_PASSWORD=rehearsal\n'
} >"$clone/.env"
printf 'services:\n  ponder:\n    ports: !reset []\n' >"$scratch/no-ports.yml"
export COMPOSE_FILE="docker-compose.yml:$scratch/no-ports.yml"

in_clone() { (cd "$clone" && "$@"); }

commit_edit() {
  local file=$1 message=$2 line=$3
  printf '%s\n' "$line" >>"$clone/$file"
  git -C "$clone" -c user.name=rehearsal -c user.email=rehearsal@localhost \
    commit -q -m "$message" -- "$file"
  git -C "$clone" rev-parse HEAD
}

log_dir="$scratch/logs"
mkdir -p "$log_dir"
run=0

deploy_run() {
  local expected=$1 operation=$2 status=0
  run=$((run + 1))
  printf '\n=== run %s: %s at %s\n' "$run" "$operation" "$(git -C "$clone" rev-parse --short HEAD)"
  in_clone scripts/ponder-deploy.sh "$operation" "$project" "$repo" >"$log_dir/$run.log" 2>&1 ||
    status=$?
  grep -E '^(deploy_evidence|deploy_preflight|deploy_state_invalid|deploy_rollback_failed|deploy_return_failed|ponder_)' \
    "$log_dir/$run.log" || true
  if [ "$status" != "$expected" ]; then
    tail -n 80 "$log_dir/$run.log"
    fail "run $run exited $status, expected $expected"
  fi
}

expect_line() {
  grep -qxF "$1" "$log_dir/$run.log" || fail "run $run: missing line: $1"
}

expect_prefix() {
  grep -qF "$1" "$log_dir/$run.log" || fail "run $run: missing line containing: $1"
}

evidence_value() {
  sed -n "s/^deploy_evidence $1=//p" "$log_dir/$run.log" | tail -n 1
}

writer_answers() {
  in_clone "${compose[@]}" exec -T ponder node -e \
    "fetch('http://127.0.0.1:42069/ready').then(()=>process.exit(0),()=>process.exit(1))" \
    >/dev/null 2>&1
}

# --- Seed a post-adoption ADR 0016 shape (legacy adoption already done on servers).
printf '=== seed: build deploy image and writer from %s\n' "${impl_sha:0:7}"
in_clone git archive "$impl_sha" | docker build -f Dockerfile.ponder \
  --label "com.kargain.ponder.repository=$repo" -t "$repo:deploy" -

# Use the image filesystem (built from this commit). Do not bind-mount the
# clone over /app — that hides the image's node_modules / tsx.
ids_json=$(
  docker run --rm --entrypoint node "$repo:deploy" \
    --import tsx -e 'import { computePonderIdentities } from "./scripts/lib/ponder-executable-fingerprint.ts";
const i = computePonderIdentities(process.cwd());
process.stdout.write(JSON.stringify({
  indexing: i.indexing.digest,
  executable: i.executable.digest,
}));'
)
indexing=$(node -e "const j=JSON.parse(process.argv[1]); process.stdout.write(j.indexing)" "$ids_json")
executable=$(node -e "const j=JSON.parse(process.argv[1]); process.stdout.write(j.executable)" "$ids_json")
schema="k_${indexing:0:40}"
commit="$impl_sha"
image_ref="$repo:$commit"

docker tag "$repo:deploy" "$repo:derive"
printf 'FROM %s\nENV DATABASE_SCHEMA=%s\n' "$repo:derive" "$schema" |
  docker build -q \
    --label "com.kargain.ponder.repository=$repo" \
    --label "com.kargain.ponder.commit=$commit" \
    --label "com.kargain.ponder.indexing=$indexing" \
    --label "com.kargain.ponder.executable=$executable" \
    -t "$image_ref" - >/dev/null
docker rmi "$repo:derive" >/dev/null
docker tag "$image_ref" "$repo:writer"

mkdir -p "$clone/.ponder-deploy"
node -e '
const fs = require("fs");
const state = {
  current: {
    commit: process.argv[1],
    image: process.argv[2],
    indexing: process.argv[3],
    executable: process.argv[4],
  },
  previous: null,
  switching: null,
};
fs.writeFileSync(process.argv[5], JSON.stringify(state) + "\n");
' "$commit" "$image_ref" "$indexing" "$executable" "$clone/.ponder-deploy/state.json"

printf '=== seed: postgres + writer (erpc may start via depends_on)\n'
in_clone "${compose[@]}" up -d postgres
deadline=$((SECONDS + 90))
until in_clone "${compose[@]}" exec -T postgres pg_isready -U ponder -d kargain_ponder >/dev/null 2>&1; do
  [ "$SECONDS" -lt "$deadline" ] || fail "postgres not ready"
  sleep 1
done
in_clone "${compose[@]}" up -d ponder
deadline=$((SECONDS + 600))
until writer_answers; do
  [ "$SECONDS" -lt "$deadline" ] || fail "seed writer did not answer /ready"
  sleep 3
done

printf '\n=== settle: deploy once so eRPC identity is applied\n'
deploy_run 0 deploy
expect_line "deploy_evidence outcome=unchanged"
expect_prefix "deploy_evidence erpc="

printf '\n=== Acceptance 1: erpc absent → started\n'
in_clone "${compose[@]}" rm -f -s erpc >/dev/null 2>&1 || true
cid=$(in_clone "${compose[@]}" ps --status running -q erpc 2>/dev/null || true)
[ -z "$cid" ] || fail "erpc still running after rm"
deploy_run 0 deploy
expect_prefix "deploy_evidence erpc="
grep -E 'deploy_evidence erpc=[0-9a-f]{64} action=started' "$log_dir/$run.log" \
  || fail "Acceptance 1: expected action=started"
expect_line "deploy_evidence outcome=unchanged"

printf '\n=== Acceptance 2: upstream-table-only → erpc recreated, writer unchanged\n'
commit_edit lib/architecture/erpc-upstream-config.ts \
  "rehearsal: erpc upstream table only" \
  "// rehearsal erpc identity bump" >/dev/null
deploy_run 0 deploy
grep -E 'deploy_evidence erpc=[0-9a-f]{64} action=recreated' "$log_dir/$run.log" \
  || fail "Acceptance 2: expected action=recreated"
expect_line "deploy_evidence outcome=unchanged"

printf '\n=== Acceptance 3: erpc unhealthy → named refuse\n'
# Compose `up` heals a disconnected network, so plant a running erpc whose
# upstreams never initialize: point every production endpoint at a black hole,
# write the matching applied identity, force-recreate once outside deploy, then
# the next deploy must `up` (identity match) and refuse on /healthcheck.
perl -i -pe 's#endpoint: "https?://[^"]+"#endpoint: "http://127.0.0.1:1"#g' \
  "$clone/lib/architecture/erpc-upstream-config.ts"
git -C "$clone" -c user.name=rehearsal -c user.email=rehearsal@localhost \
  commit -q -m "rehearsal: plant unhealthy erpc endpoints" -- \
  lib/architecture/erpc-upstream-config.ts
desired=$(
  node --import tsx -e 'import { computeErpcConfigIdentity } from "./lib/architecture/erpc-config-identity.ts";
process.stdout.write(computeErpcConfigIdentity(process.argv[1]));' "$clone"
)
printf '%s\n' "$desired" >"$clone/.ponder-deploy/erpc-identity"
in_clone "${compose[@]}" up -d --no-build --force-recreate erpc
# Bound wait: health must not become OK on black-hole upstreams.
sleep 5
deploy_run 1 deploy
expect_prefix "deploy_preflight service=erpc verdict=refused reason="

printf '\nrehearsal_ok acceptance=erpc runs=%s\n' "$run"
