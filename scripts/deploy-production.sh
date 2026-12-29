#!/usr/bin/env bash
set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
source "$ROOT/scripts/lib/compose-runtime.sh"

log() { printf '\n==> %s\n' "$*"; }
# A failed check must end like any other failure. Plain `exit` does not run the ERR trap, so once the live services have been
# touched the rollback is started from here.
fail() {
  printf '\nERROR: %s\n' "$*" >&2
  if [[ "${workers_stopped:-0}${workers_recreated:-0}${app_recreated:-0}" == *1* ]]; then on_error 1; fi
  exit 1
}

# Start the real deployment as a nohup child. The interactive wrapper only
# follows its log, so an SSH/session disconnect cannot terminate the deployment.
if [[ "${CAPTAINFIN_DEPLOY_DETACHED:-0}" != "1" ]]; then
  mkdir -p logs
  deploy_log="${CAPTAINFIN_DEPLOY_LOG:-$ROOT/logs/deploy-$(date -u +%Y%m%dT%H%M%SZ).log}"
  printf 'Starting SSH-safe CAPTAiNFiN deployment.\n'
  printf 'Persistent log: %s\n' "$deploy_log"
  nohup env CAPTAINFIN_DEPLOY_DETACHED=1 CAPTAINFIN_DEPLOY_LOG="$deploy_log" \
    bash "$0" "$@" >"$deploy_log" 2>&1 < /dev/null &
  deploy_pid=$!
  printf 'Deployment PID: %s\n' "$deploy_pid"
  printf 'If SSH disconnects, reconnect and run: tail -n 200 -f %q\n\n' "$deploy_log"
  if command -v tail >/dev/null 2>&1; then
    tail --pid="$deploy_pid" -n +1 -f "$deploy_log" || true
  fi
  wait "$deploy_pid"
  exit $?
fi

# Keep only one production deployment active at a time. This is particularly
# important after reconnecting to a host where a detached deployment may still run.
if command -v flock >/dev/null 2>&1; then
  exec 9>"$ROOT/.deploy-production.lock"
  flock -n 9 || fail 'another CAPTAiNFiN production deployment is already running'
fi

workers_stopped=0
workers_recreated=0
app_recreated=0
migration_started=0
rollback_safe=0
rollback_override=''
previous_deploy_sha=''
previous_app_image=''
previous_automation_image=''
previous_activity_image=''
previous_backup_image=''
previous_app_container=''
previous_app_networks=''
runtime_labels_override=''
candidate_container='captainfin-candidate'
candidate_started=0
candidate_attached=0

cleanup() {
  if [[ -n "$rollback_override" && -f "$rollback_override" ]]; then
    rm -f "$rollback_override" || true
  fi
  if [[ -n "$runtime_labels_override" && -f "$runtime_labels_override" ]]; then
    rm -f "$runtime_labels_override" || true
  fi
}

rollback_runtime() {
  local reason="${1:-deployment failure}"
  local allowed=0

  # Before migrations begin the previous runtime is always safe to resume.
  # After migrations begin, rollback is allowed only after either source
  # comparison proved no schema change or the still-running previous web
  # application proved the migrated schema remains N-1 compatible in production.
  if [[ "$migration_started" == 0 || "$rollback_safe" == 1 ]]; then
    allowed=1
  fi
  if [[ "$allowed" != 1 ]]; then
    printf '\nAutomatic runtime rollback suppressed: migrated schema compatibility with the previous runtime was not proven.\n' >&2
    printf 'The existing web container was never intentionally stopped; use the encrypted pre-deploy backup and recovery tooling if database recovery is required.\n' >&2
    return 0
  fi

  if [[ -z "$previous_app_image" || -z "$previous_automation_image" || -z "$previous_activity_image" || -z "$previous_backup_image" ]]; then
    printf '\nAutomatic runtime rollback unavailable: previous service image IDs were not captured.\n' >&2
    return 0
  fi

  rollback_override="$(mktemp /tmp/captainfin-rollback.XXXXXX.yml)"
  chmod 600 "$rollback_override"
  cat >"$rollback_override" <<YAML
services:
  app:
    image: "$previous_app_image"
  automation-worker:
    image: "$previous_automation_image"
  activity-worker:
    image: "$previous_activity_image"
  backup-worker:
    image: "$previous_backup_image"
YAML

  printf '\nAttempting runtime rollback after %s...\n' "$reason" >&2
  rollback_services=(automation-worker activity-worker backup-worker)
  if [[ "$app_recreated" == 1 ]]; then
    rollback_services=(app "${rollback_services[@]}")
  fi

  compose_files=(-f docker-compose.yml)
  if [[ -n "$runtime_labels_override" && -s "$runtime_labels_override" ]]; then
    compose_files+=(-f "$runtime_labels_override")
  fi
  compose_files+=(-f "$rollback_override")

  local recreated=1 ready=1 restored_app
  docker compose "${compose_files[@]}" up -d --no-deps --no-build --force-recreate \
    "${rollback_services[@]}" || recreated=0

  if [[ "$app_recreated" == 1 ]]; then
    restored_app="$(compose_service_container app)" || return 1
    [[ -n "$restored_app" ]] || return 1
    if [[ "$recreated" == 1 ]]; then wait_container_http_ready "$restored_app" 90 2 || ready=0; fi
    # Compose only knows the networks in its own file. The proxy network comes from the container that was live before, and it is
    # attached even when the container is not ready yet, so the store is reachable as soon as it recovers.
    connect_container_networks "$restored_app" "$previous_app_networks" || return 1
    [[ "$recreated" == 1 && "$ready" == 1 ]] || return 1
    sleep 2
    verify_portal_routes_in_container "$restored_app" || return 1
    printf 'Previous web and worker images restored. Database contents were not rolled back.\n' >&2
  else
    [[ "$recreated" == 1 ]] || return 1
    printf 'Previous worker images restored; the previous web application remained serving throughout. Database contents were not rolled back.\n' >&2
  fi

  # Only the candidate this deployment started: an older one was left behind for inspection.
  if [[ "$candidate_started" == 1 ]] && docker inspect "$candidate_container" >/dev/null 2>&1; then
    docker rm -f "$candidate_container" >/dev/null
  fi
}

on_error() {
  local rc="${1:-$?}"
  trap - ERR
  # A failure inside $(...) reaches this handler in the subshell and again in the main script. Only the main script may roll back.
  [[ "$BASHPID" == "$$" ]] || exit "$rc"
  if [[ "$workers_stopped" == 1 || "$workers_recreated" == 1 || "$app_recreated" == 1 ]]; then
    rollback_runtime "deployment exit $rc" || printf 'Automatic runtime rollback attempt failed; manual recovery is required.\n' >&2
  fi
  printf '\nDeployment failed (exit %s). Current service state:\n' "$rc" >&2
  docker compose ps 2>/dev/null || true
  printf '\nRecent service logs:\n' >&2
  docker compose logs --tail=120 app automation-worker activity-worker backup-worker migrate 2>/dev/null || true
  printf '\nPersistent deployment log: %s\n' "${CAPTAINFIN_DEPLOY_LOG:-unknown}" >&2
  exit "$rc"
}
trap on_error ERR
trap cleanup EXIT
trap '' HUP

command -v docker >/dev/null 2>&1 || fail 'docker is required'
docker compose version >/dev/null 2>&1 || fail 'Docker Compose v2 is required'
[[ -f .env ]] || fail '.env is missing; copy .env.example to .env and configure the installation first'

CAPTAINFIN_BUILD_SHA=unknown
CAPTAINFIN_BUILD_TIME="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
if command -v git >/dev/null 2>&1 && [[ -d .git ]]; then
  if ! git diff --quiet || ! git diff --cached --quiet; then
    fail 'tracked files have local changes; deploy from a clean checkout so rollback remains predictable'
  fi
  CAPTAINFIN_BUILD_SHA="$(git rev-parse HEAD)"
  log "Deploying commit $(git rev-parse --short HEAD)"
fi

# Every application/worker/operator service in this deployment uses one
# immutable image tag. The stable captainfin:current alias is advanced only
# after live verification succeeds.
export CAPTAINFIN_IMAGE="captainfin:${CAPTAINFIN_BUILD_SHA}"

log 'Preparing isolated runtime database credentials'
if command -v node >/dev/null 2>&1; then
  node scripts/prepare-production-env.js --write
else
  docker run --rm --user "$(id -u):$(id -g)" -v "$ROOT:/work" -w /work node:22.23.4-alpine@sha256:fe4f6d74e20370acb04ad889077d14d0f64a9c8ea6a42bc60cddf1e844699914 node scripts/prepare-production-env.js --write
fi

log 'Validating Compose configuration'
docker compose config >/dev/null

# Runtime container names were historically steam-fusion*. Adopt those
# containers in place before deployment so upgrades keep the same volumes,
# networks and running state while exposing the CAPTAiNFiN runtime identity.
adopt_legacy_container() {
  local canonical="$1"
  local legacy="$2"
  local canonical_exists=0
  local legacy_exists=0
  docker inspect "$canonical" >/dev/null 2>&1 && canonical_exists=1 || true
  docker inspect "$legacy" >/dev/null 2>&1 && legacy_exists=1 || true
  if [[ "$canonical_exists" == 1 && "$legacy_exists" == 1 ]]; then
    fail "both canonical container $canonical and legacy container $legacy exist; resolve the duplicate before deployment"
  fi
  if [[ "$canonical_exists" == 0 && "$legacy_exists" == 1 ]]; then
    log "Adopting legacy runtime container $legacy as $canonical"
    docker rename "$legacy" "$canonical"
  fi
}

adopt_legacy_container captainfin steam-fusion
adopt_legacy_container captainfin-automation steam-fusion-automation
adopt_legacy_container captainfin-activity steam-fusion-activity
adopt_legacy_container captainfin-backup steam-fusion-backup
adopt_legacy_container captainfin-postgres steam-fusion-postgres

existing_database=0
postgres_container="$(compose_service_container postgres)"
if [[ -n "$postgres_container" ]]; then
  existing_database=1
  if [[ "$(compose_service_state postgres)" != 'running' ]]; then
    log 'Starting existing PostgreSQL service container'
    docker start "$postgres_container" >/dev/null
  fi
else
  log 'No existing PostgreSQL service container found; treating this as a fresh installation'
  docker compose up -d postgres
fi

log 'Waiting for PostgreSQL readiness'
for _ in $(seq 1 60); do
  status="$(compose_service_health postgres)"
  [[ "$status" == 'healthy' ]] && break
  sleep 2
done
[[ "$(compose_service_health postgres)" == 'healthy' ]] || fail 'PostgreSQL did not become healthy'

# Capture the currently running release before builds retag Compose images. These
# immutable image IDs make application-only rollback possible without touching
# the database when a release has no migration changes.
# Looked up on its own line: a failed lookup must stop the deployment, not look like a first installation.
if [[ "$existing_database" == 1 ]]; then previous_app_container="$(compose_service_container app)"; fi
if [[ -n "$previous_app_container" ]]; then
  previous_app_networks="$(container_network_names "$previous_app_container")"
  previous_app_image="$(compose_service_image_id app)"
  previous_automation_image="$(compose_service_image_id automation-worker)"
  previous_activity_image="$(compose_service_image_id activity-worker)"
  previous_backup_image="$(compose_service_image_id backup-worker)"
  previous_deploy_sha="$(compose_service_env_value app CAPTAINFIN_BUILD_SHA)"

  if command -v git >/dev/null 2>&1 \
     && [[ "$previous_deploy_sha" =~ ^[0-9a-fA-F]{40}$ ]] \
     && git cat-file -e "${previous_deploy_sha}^{commit}" 2>/dev/null \
     && git diff --quiet "$previous_deploy_sha"..HEAD -- db/migrations; then
    rollback_safe=1
    log "Application-only rollback is available to deployed commit ${previous_deploy_sha:0:8} if verification fails"
  elif [[ -n "$previous_deploy_sha" ]]; then
    log 'Automatic application rollback disabled because migration changes are present or the previous deployed commit is unavailable locally'
  fi
fi

# Compose/BuildKit may otherwise build identical service images concurrently.
# Serialising those builds substantially lowers peak RAM/CPU on small VPS hosts.
export COMPOSE_PARALLEL_LIMIT="${COMPOSE_PARALLEL_LIMIT:-1}"
log "Building one immutable release image (COMPOSE_PARALLEL_LIMIT=$COMPOSE_PARALLEL_LIMIT)"
docker compose build \
  --build-arg CAPTAINFIN_BUILD_SHA="$CAPTAINFIN_BUILD_SHA" \
  --build-arg CAPTAINFIN_BUILD_TIME="$CAPTAINFIN_BUILD_TIME" \
  app
docker image inspect "$CAPTAINFIN_IMAGE" >/dev/null 2>&1 || fail "release image was not created: $CAPTAINFIN_IMAGE"

if [[ "$existing_database" == 1 ]]; then
  mkdir -p backups/predeploy
  [[ -w backups/predeploy ]] || fail 'backups/predeploy is not writable by the deployment user'
  log 'Creating encrypted pre-deploy PostgreSQL backup'
  docker compose --profile recovery run --rm --no-deps -e BACKUP_DIR=/backups/predeploy recovery-tools npm run db:backup

  # Keep the customer-facing web application serving while the release is
  # prepared. Mutation-capable background workers are drained before migration,
  # but the portal itself is not stopped merely because a deployment is running.
  log 'Draining background workers before database migration; keeping the current portal live'
  docker compose stop --timeout 45 automation-worker activity-worker backup-worker
  workers_stopped=1
fi

log 'Applying migrations, runtime DB roles and administrator bootstrap'
migration_started=1
docker compose run --rm --no-deps migrate

if [[ -n "$previous_app_container" ]]; then
  log 'Proving the currently serving portal remains healthy on the migrated schema'
  previous_app_ready=0
  for _ in $(seq 1 30); do
    if docker compose exec -T app node -e "fetch('http://127.0.0.1:3030/health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1; then
      previous_app_ready=1
      break
    fi
    state="$(compose_service_state app)"
    [[ "$state" == 'exited' || "$state" == 'dead' ]] && break
    sleep 2
  done
  [[ "$previous_app_ready" == 1 ]] || fail 'previous portal readiness probe failed after migration'
  rollback_safe=1
  log 'Previous web runtime is compatible with the migrated schema; rollback remains available'
fi

log 'Starting candidate background workers while the previous portal remains live'
docker compose up -d --no-deps automation-worker activity-worker backup-worker
workers_recreated=1

log 'Waiting for candidate worker health checks'
for service in automation-worker activity-worker backup-worker; do
  ready=0
  for _ in $(seq 1 90); do
    health="$(compose_service_health "$service")"
    if [[ "$health" == 'healthy' || "$health" == 'running' ]]; then
      ready=1
      break
    fi
    [[ "$health" == 'unhealthy' || "$health" == 'exited' || "$health" == 'dead' ]] && break
    sleep 2
  done
  [[ "$ready" == 1 ]] || fail "$service did not become healthy"
  runtime_sha="$(compose_service_env_value "$service" CAPTAINFIN_BUILD_SHA)"
  [[ "$runtime_sha" == "$CAPTAINFIN_BUILD_SHA" ]] || fail "$service is running build ${runtime_sha:-unknown}, expected $CAPTAINFIN_BUILD_SHA"
done

log 'Running candidate deployment verification before touching the live web application'
docker compose run --rm --no-deps app npm run verify:deployment

if [[ -n "$previous_app_container" ]]; then
  runtime_labels_override="$(mktemp /tmp/captainfin-runtime-labels.XXXXXX.yml)"
  chmod 600 "$runtime_labels_override"
  compose_capture_runtime_labels "$previous_app_container" "$runtime_labels_override"

  if docker inspect "$candidate_container" >/dev/null 2>&1; then
    fail "candidate container $candidate_container already exists; preserve it for inspection or remove it explicitly before deploying"
  fi

  log 'Starting isolated candidate portal while the current portal continues serving'
  candidate_started=1
  docker compose -f docker-compose.yml -f "$runtime_labels_override" run -d --no-deps \
    --name "$candidate_container" app >/dev/null

  wait_container_http_ready "$candidate_container" 90 2 || fail 'candidate portal did not become ready'
  verify_portal_routes_in_container "$candidate_container" || fail 'candidate portal failed storefront/login route verification'

  log 'Attaching verified candidate alongside the current portal for zero-downtime handoff'
  connect_missing_container_networks "$previous_app_container" "$candidate_container"
  candidate_attached=1
  sleep 2
  wait_container_http_ready "$candidate_container" 10 1 || fail 'candidate portal lost readiness after production attachment'
  verify_portal_routes_in_container "$candidate_container" || fail 'candidate portal failed after production attachment'
fi

log 'Candidate verified; switching the customer-facing web application'
log 'Verified overlap candidate keeps customer traffic live during canonical replacement'
# Mark replacement as rollback-owned before Compose can mutate the canonical
# container. A non-zero Compose exit may occur after partial replacement.
app_recreated=1
if [[ -n "$runtime_labels_override" ]]; then
  docker compose -f docker-compose.yml -f "$runtime_labels_override" up -d --no-deps app
else
  docker compose up -d --no-deps app
fi

new_app_container="$(compose_service_container app)"
[[ -n "$new_app_container" ]] || fail 'replacement app container was not created'
wait_container_http_ready "$new_app_container" 90 2 || fail 'replacement app did not become ready'
verify_portal_routes_in_container "$new_app_container" || fail 'replacement app failed storefront/login route verification'

runtime_sha="$(compose_service_env_value app CAPTAINFIN_BUILD_SHA)"
[[ "$runtime_sha" == "$CAPTAINFIN_BUILD_SHA" ]] || fail "app is running build ${runtime_sha:-unknown}, expected $CAPTAINFIN_BUILD_SHA"

if [[ "$candidate_attached" == 1 ]]; then
  log 'Attaching replacement portal before retiring overlap candidate'
  connect_missing_container_networks "$candidate_container" "$new_app_container"
  sleep 2
  wait_container_http_ready "$new_app_container" 10 1 || fail 'replacement app lost readiness after production attachment'
  verify_portal_routes_in_container "$new_app_container" || fail 'replacement app failed after production attachment'
fi

log 'Running live post-cutover deployment verification'
docker compose exec -T app npm run verify:deployment
# The new release is live and proven from here on. Trouble with the remaining housekeeping is reported, never a reason to undo it.
workers_stopped=0
workers_recreated=0
app_recreated=0

if [[ "$candidate_attached" == 1 ]]; then
  log 'Replacement verified; retiring overlap candidate'
  docker rm -f "$candidate_container" >/dev/null
  candidate_started=0
  candidate_attached=0
fi

log 'Publishing verified runtime alias'
docker image tag "$CAPTAINFIN_IMAGE" captainfin:current

log 'Auditing post-cutover production acceptance'
acceptance_rc=0
docker compose exec -T app npm run verify:production-acceptance || acceptance_rc=$?
if [[ "$acceptance_rc" == 2 ]]; then
  printf '\nProduction acceptance requires operator review. The deployment remains healthy and was not rolled back.\n' >&2
elif [[ "$acceptance_rc" != 0 ]]; then
  fail 'production acceptance audit could not be completed'
fi

# Each release leaves a full image behind. Keep the running one, the one before it and the newest few for a quick step back, and
# remove older CAPTAiNFiN releases only. Docker refuses to remove an image a container still uses, and nothing here may fail the
# deployment that has just succeeded.
prune_old_release_images() {
  local keep="${CAPTAINFIN_KEEP_RELEASE_IMAGES:-3}" position=0 tag
  [[ "$keep" =~ ^[0-9]+$ ]] || keep=3
  while IFS= read -r tag; do
    [[ "$tag" =~ ^[0-9a-f]{40}$ ]] || continue
    position=$((position + 1))
    (( position > keep )) || continue
    [[ "$tag" != "$CAPTAINFIN_BUILD_SHA" && "$tag" != "$previous_deploy_sha" ]] || continue
    if docker image rm "captainfin:$tag" >/dev/null 2>&1; then printf 'Removed old release image %s\n' "${tag:0:8}"; fi
  done < <(docker image ls captainfin --format '{{.Tag}}' 2>/dev/null)
}
log 'Removing old release images'
prune_old_release_images || true

workers_stopped=0
workers_recreated=0
app_recreated=0
log 'Deployment complete'
docker compose ps
printf '\nCAPTAiNFiN is running from commit %s.\n' "${CAPTAINFIN_BUILD_SHA:0:8}"
printf 'Deployment log: %s\n' "${CAPTAINFIN_DEPLOY_LOG:-unknown}"
