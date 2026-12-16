#!/usr/bin/env bash
# Docker smoke procedure (design 17.7). Runs the README quick-start commands as written under the
# separate Compose project "anson-smoke", runs the setup-wizard smoke spec, rehearses backup and
# restore (design 17.5), and always tears down only that project's containers and volumes.
#
# Needs Docker with Compose v2, Node and npm dependencies (npm ci). CI runs it in docker-smoke.yml.
# It leaves the anson-local:ci and busybox images behind. Set ANSON_SMOKE_PREBUILT=1 to skip the local image build (the image anson-local:ci must exist).
set -euo pipefail

cd "$(dirname "$0")/.."

PROJECT=anson-smoke
PORT=3123
BASE_URL="http://127.0.0.1:${PORT}"

export COMPOSE_PROJECT_NAME="$PROJECT"
export ANSON_IMAGE=anson-local
export ANSON_VERSION=ci
export ANSON_PORT="$PORT"
# A distinct subnet so the smoke stack cannot clash with a running anson stack.
export ANSON_SUBNET=172.31.200.0/24
export ANSON_CADDY_IP=172.31.200.10
# Git Bash on Windows would rewrite /data and /backup in docker arguments.
export MSYS_NO_PATHCONV=1

backup_dir=""
created_env=0

log() { printf '\n== %s\n' "$*"; }

cleanup() {
  status=$?
  set +e
  log "teardown (project ${PROJECT} only)"
  # -p pins the project so no other Compose project is touched.
  docker compose -p "$PROJECT" down -v --remove-orphans
  if [ "$created_env" -eq 1 ]; then rm -f .env; fi
  if [ -n "$backup_dir" ]; then rm -rf "$backup_dir"; fi
  exit "$status"
}
trap cleanup EXIT

# The quick start copies .env.example to .env. Never overwrite a user's own .env.
if [ -e .env ]; then
  echo "docker-smoke: .env already exists; refusing to overwrite it. Move it away and retry." >&2
  trap - EXIT
  exit 2
fi
created_env=1

wait_healthy() {
  local deadline=$((SECONDS + 180))
  until curl -fsS "${BASE_URL}/api/health" >/dev/null 2>&1; do
    if [ "$SECONDS" -ge "$deadline" ]; then
      echo "docker-smoke: anson did not become healthy within 180 s" >&2
      docker compose logs --tail=100 anson >&2 || true
      return 1
    fi
    sleep 3
  done
}

if [ "${ANSON_SMOKE_PREBUILT:-0}" != "1" ]; then
  log "build image"
  docker build -t "${ANSON_IMAGE}:${ANSON_VERSION}" .
fi

log "README quick-start commands, as written"
quickstart="$(npx --no-install tsx scripts/check-quickstart.ts --print)"
if [ -z "$quickstart" ]; then
  echo "docker-smoke: no quick-start commands extracted from README.md" >&2
  exit 1
fi
while IFS= read -r command; do
  printf '+ %s\n' "$command"
  eval "$command" </dev/null
done <<<"$quickstart"

log "wait for healthy"
wait_healthy

log "setup code in the anson log"
ANSON_SETUP_CODE="$(docker compose logs anson | sed -n 's/.*Anson setup code: \([A-Z0-9-]*\).*/\1/p' | tail -1)"
if [ -z "$ANSON_SETUP_CODE" ]; then
  echo "docker-smoke: no setup code found in 'docker compose logs anson'" >&2
  exit 1
fi
export ANSON_SETUP_CODE
export ANSON_BASE_URL="$BASE_URL"

log "setup wizard smoke spec"
npm run test:e2e:smoke

log "backup (design 17.5)"
table_count() {
  docker compose exec -T postgres psql -U anson_owner -d anson -At \
    -c "select count(*) from pg_tables where schemaname = 'public'" | tr -d '[:space:]'
}
tables_before="$(table_count)"
if [ -z "$tables_before" ] || [ "$tables_before" = "0" ]; then
  echo "docker-smoke: the database has no tables to back up" >&2
  exit 1
fi
mkdir -p .anson-dev
backup_dir="$(mktemp -d "$PWD/.anson-dev/smoke-backup.XXXXXX")"
docker compose exec -T postgres pg_dump -U anson_owner -Fc anson >"${backup_dir}/anson.dump"
docker run --rm -v "${PROJECT}_anson-data:/data" -v "${backup_dir}:/backup" busybox \
  tar czf /backup/anson-data.tgz -C /data .

log "restore into a fresh stack"
docker compose down -v --remove-orphans
docker compose up -d postgres --wait
docker compose run --rm migrate
docker compose exec -T postgres pg_restore -U anson_owner -d anson --clean --if-exists --no-owner \
  <"${backup_dir}/anson.dump"
docker run --rm -v "${PROJECT}_anson-data:/data" -v "${backup_dir}:/backup" busybox \
  tar xzf /backup/anson-data.tgz -C /data
docker compose up -d
wait_healthy

tables_after="$(table_count)"
if [ "$tables_before" != "$tables_after" ]; then
  echo "docker-smoke: table count changed across restore (${tables_before} -> ${tables_after})" >&2
  exit 1
fi

log "smoke passed"
