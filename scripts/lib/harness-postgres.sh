#!/usr/bin/env bash
# Sole owner: ephemeral Postgres container start + TCP readiness for local
# Docker harnesses (e2e, svm-ingest). Sourced — not run as a top-level script.
#
# The temporary init server answers on the Unix socket and can create
# POSTGRES_DB before shutting down; suites connect over TCP. Readiness must
# therefore probe TCP inside the container (`psql -h 127.0.0.1`).
#
# Callers set ROOT to the repo root before sourcing, then:
#   harness_postgres_start <name> <user> <password> <db> <hostPort>
# Teardown stays in the caller's trap as `docker rm -f -v "<name>"` so the
# local-docker harness cleanup policy sees the owner-listed removal.

harness_postgres_image() {
  local root="${ROOT:-}"
  if [[ -z "${root}" ]]; then
    echo "ERROR: ROOT must be set before harness_postgres_image" >&2
    return 1
  fi
  (
    cd "${root}"
    node --import tsx -e "import { POSTGRES_IMAGE } from './lib/architecture/postgres-pin.ts'; console.log(POSTGRES_IMAGE)"
  )
}

# Start a named Postgres container and wait until TCP accepts SELECT 1.
harness_postgres_start() {
  local name="$1"
  local user="$2"
  local password="$3"
  local db="$4"
  local host_port="$5"
  local image
  local ready=0
  local _

  if [[ -z "${name}" || -z "${user}" || -z "${password}" || -z "${db}" || -z "${host_port}" ]]; then
    echo "ERROR: harness_postgres_start <name> <user> <password> <db> <hostPort>" >&2
    return 1
  fi
  if ! command -v docker >/dev/null 2>&1; then
    echo "ERROR: docker is required for harness Postgres" >&2
    return 1
  fi

  image="$(harness_postgres_image)"
  if [[ -z "${image}" ]]; then
    echo "ERROR: could not read POSTGRES_IMAGE from lib/architecture/postgres-pin.ts" >&2
    return 1
  fi

  echo "==> Starting ephemeral Postgres (${name} on :${host_port}, ${image})…"
  docker rm -f -v "${name}" >/dev/null 2>&1 || true
  docker run -d --name "${name}" \
    -e "POSTGRES_USER=${user}" \
    -e "POSTGRES_PASSWORD=${password}" \
    -e "POSTGRES_DB=${db}" \
    -p "127.0.0.1:${host_port}:5432" \
    "${image}" >/dev/null

  # TCP inside the container — not the Unix socket (init-server race).
  # KARGAIN_HARNESS_PG_READY_ATTEMPTS overrides the bound (leak / fake-docker tests).
  local attempts="${KARGAIN_HARNESS_PG_READY_ATTEMPTS:-90}"
  for _ in $(seq 1 "${attempts}"); do
    if docker exec "${name}" \
      psql -h 127.0.0.1 -U "${user}" -d "${db}" -v ON_ERROR_STOP=1 -c 'SELECT 1' \
      >/dev/null 2>&1; then
      ready=1
      break
    fi
    sleep 1
  done
  if [[ "${ready}" != "1" ]]; then
    echo "ERROR: Postgres did not become ready (${name})" >&2
    docker logs --tail 80 "${name}" >&2 || true
    return 1
  fi
  return 0
}
