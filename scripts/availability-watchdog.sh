#!/usr/bin/env bash
set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
source "$ROOT/scripts/lib/compose-runtime.sh"

STATE_DIR="${CAPTAINFIN_WATCHDOG_STATE_DIR:-$ROOT/.runtime/availability-watchdog}"
LOG_DIR="${CAPTAINFIN_WATCHDOG_LOG_DIR:-$ROOT/logs}"
PORT="${PORT:-3030}"
BASE_URL="${CAPTAINFIN_WATCHDOG_URL:-http://127.0.0.1:${PORT}}"
FAILURE_THRESHOLD="${WATCHDOG_FAILURE_THRESHOLD:-3}"
CURL_TIMEOUT="${WATCHDOG_CURL_TIMEOUT_SECONDS:-4}"
RESTART_COOLDOWN="${WATCHDOG_RESTART_COOLDOWN_SECONDS:-300}"
POST_RESTART_WAIT="${WATCHDOG_POST_RESTART_WAIT_SECONDS:-12}"
DEPLOY_LOCK="$ROOT/.deploy-production.lock"
BACKUP_RESUME_AFTER="${WATCHDOG_BACKUP_RESUME_SECONDS:-1800}"

mkdir -p "$STATE_DIR" "$LOG_DIR"
chmod 700 "$STATE_DIR" 2>/dev/null || true
LOG_FILE="$LOG_DIR/availability-watchdog.log"

log() {
  printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" | tee -a "$LOG_FILE"
}

number_or_default() {
  local value="$1" fallback="$2"
  [[ "$value" =~ ^[0-9]+$ ]] && printf '%s' "$value" || printf '%s' "$fallback"
}
FAILURE_THRESHOLD="$(number_or_default "$FAILURE_THRESHOLD" 3)"
CURL_TIMEOUT="$(number_or_default "$CURL_TIMEOUT" 4)"
RESTART_COOLDOWN="$(number_or_default "$RESTART_COOLDOWN" 300)"
POST_RESTART_WAIT="$(number_or_default "$POST_RESTART_WAIT" 12)"
(( FAILURE_THRESHOLD >= 1 )) || FAILURE_THRESHOLD=1
(( CURL_TIMEOUT >= 1 )) || CURL_TIMEOUT=1
(( RESTART_COOLDOWN >= 30 )) || RESTART_COOLDOWN=30
BACKUP_RESUME_AFTER="$(number_or_default "$BACKUP_RESUME_AFTER" 1800)"

if command -v flock >/dev/null 2>&1; then
  exec 9>"$STATE_DIR/watchdog.lock"
  flock -n 9 || exit 0
fi

# Tell the owner, not only the log. Each problem is reported once per incident, and what cannot be delivered while the site or its
# database is down is kept and sent as soon as it can be.
PENDING_ALERTS="$STATE_DIR/pending-alerts"
INCIDENT="$STATE_DIR/incident"

alert_once() {
  local key="$1" text="$2"
  grep -Fxq "$key" "$INCIDENT" 2>/dev/null && return 0
  printf '%s\n' "$key" >>"$INCIDENT"
  printf '%s UTC: %s\n' "$(date -u +%Y-%m-%dT%H:%M)" "$text" >>"$PENDING_ALERTS"
}

incident_over() {
  [[ -s "$INCIDENT" ]] || return 0
  rm -f "$INCIDENT"
  printf '%s UTC: %s\n' "$(date -u +%Y-%m-%dT%H:%M)" 'The website is working normally again.' >>"$PENDING_ALERTS"
}

send_alerts() {
  [[ -s "$PENDING_ALERTS" ]] || return 0
  if docker compose exec -T automation-worker node scripts/watchdog-alert.js <"$PENDING_ALERTS" >>"$LOG_FILE" 2>&1; then
    rm -f "$PENDING_ALERTS"
  else
    log 'The owner could not be messaged yet; the alert is kept and will be sent on a later pass.'
  fi
}
trap 'send_alerts || true' EXIT

# Backups are only ever paused to let the website recover. Once it has stayed healthy for a while they are started again.
resume_backups() {
  local marker="$STATE_DIR/backup-stopped-epoch" stopped
  [[ -f "$marker" ]] || return 0
  if [[ "$(compose_service_state backup-worker)" == 'running' ]]; then rm -f "$marker"; return 0; fi
  stopped="$(read_int "$marker")"
  (( $(date +%s) - stopped >= BACKUP_RESUME_AFTER )) || return 0
  if docker compose start backup-worker >>"$LOG_FILE" 2>&1; then
    rm -f "$marker"
    log 'Storefront has stayed healthy; backup-worker was started again.'
    printf '%s UTC: %s\n' "$(date -u +%Y-%m-%dT%H:%M)" 'Backups were paused to let the website recover and are running again.' >>"$PENDING_ALERTS"
  else
    alert_once backup-resume-failed 'Backups were paused to let the website recover and could not be started again. Please check the backup worker.'
  fi
}

deployment_active() {
  command -v flock >/dev/null 2>&1 || return 1
  # The deployer holds this lock for the entire production rollout. Probe it
  # without retaining the lock: recovery automation must never bring the old
  # web process back while migrations intentionally have the runtime stopped.
  ! flock -n "$DEPLOY_LOCK" -c true >/dev/null 2>&1
}

if deployment_active; then
  log 'Production deployment is active; automatic recovery is suspended for this watchdog pass.'
  exit 0
fi

read_int() {
  local file="$1"
  local value=0
  [[ -f "$file" ]] && value="$(cat "$file" 2>/dev/null || printf 0)"
  [[ "$value" =~ ^[0-9]+$ ]] || value=0
  printf '%s' "$value"
}

write_int() {
  printf '%s\n' "$2" >"$1"
}

increment() {
  local file="$1" value
  value="$(read_int "$file")"
  value=$((value + 1))
  write_int "$file" "$value"
  printf '%s' "$value"
}

reset_counter() {
  write_int "$1" 0
}

cooldown_allows_restart() {
  local file="$STATE_DIR/last-restart-epoch" now last
  now="$(date +%s)"
  last="$(read_int "$file")"
  (( now - last >= RESTART_COOLDOWN ))
}

mark_restart() {
  write_int "$STATE_DIR/last-restart-epoch" "$(date +%s)"
}

http_ok() {
  curl -fsS --max-time "$CURL_TIMEOUT" "$1" >/dev/null 2>&1
}

wait_for_postgres() {
  local health
  for _ in $(seq 1 30); do
    health="$(compose_service_health postgres)"
    [[ "$health" == 'healthy' ]] && return 0
    sleep 2
  done
  return 1
}

recover_app() {
  local reason="$1"
  if deployment_active; then
    log "Web recovery suppressed because a production deployment started (${reason})."
    return 1
  fi
  if ! cooldown_allows_restart; then
    log "Web recovery suppressed by restart cooldown (${reason})."
    return 1
  fi

  mark_restart
  log "Recovering customer web app: ${reason}."
  if ! docker compose restart app >>"$LOG_FILE" 2>&1; then
    if deployment_active; then
      log 'Deployment became active while web recovery was running; refusing forced app recreation.'
      return 1
    fi
    alert_once "restart-failed" "The website is down (${reason}) and could not be restarted normally."
    log 'docker compose restart app failed; forcing the current app service definition back up.'
    docker compose up -d --no-deps --force-recreate app >>"$LOG_FILE" 2>&1 || return 1
  fi
  sleep "$POST_RESTART_WAIT"
  if http_ok "$BASE_URL/health/ready"; then
    reset_counter "$STATE_DIR/live-failures"
    reset_counter "$STATE_DIR/ready-failures"
    log 'Customer web app recovered and is ready.'
    alert_once "restarted" "The website stopped responding (${reason}) and was restarted."
    incident_over
    return 0
  fi
  log 'Customer web app is still not ready after recovery attempt.'
  alert_once "still-down" "The website is down (${reason}). It was restarted but is still not responding."
  return 1
}

# If the web container is absent/exited/dead, do not wait for an HTTP failure
# threshold: Compose/Docker restart policy should normally recover it, but the
# watchdog provides a second independent path.
app_state="$(compose_service_state app)"
if [[ "$app_state" != 'running' ]]; then
  failures="$(increment "$STATE_DIR/live-failures")"
  log "Web container state=${app_state}; recovery count=${failures}."
  if deployment_active; then
    log 'Production deployment is active; leaving the intentionally stopped web container alone.'
    exit 0
  fi
  alert_once app-stopped "The website container was not running (${app_state}). It is being started again."
  if cooldown_allows_restart; then
    mark_restart
    docker compose up -d --no-deps app >>"$LOG_FILE" 2>&1 || true
    sleep "$POST_RESTART_WAIT"
  fi
  exit 0
fi

# /health/live is intentionally database-independent. Failure here means the
# Node process/event loop or the local HTTP path is unhealthy.
if ! http_ok "$BASE_URL/health/live"; then
  failures="$(increment "$STATE_DIR/live-failures")"
  log "Liveness probe failed (${failures}/${FAILURE_THRESHOLD})."
  if (( failures >= FAILURE_THRESHOLD )); then
    recover_app 'liveness failed repeatedly' || true
  fi
  exit 0
fi
reset_counter "$STATE_DIR/live-failures"

# Readiness includes the application database path. A readiness failure with a
# dead PostgreSQL container gets a safe container restart. A *running* but
# unhealthy PostgreSQL instance is deliberately NOT restarted automatically:
# repeated DB restarts during storage/corruption/recovery problems can make a
# recoverable incident worse.
if http_ok "$BASE_URL/health/ready"; then
  reset_counter "$STATE_DIR/ready-failures"
  incident_over
  resume_backups
  exit 0
fi

ready_failures="$(increment "$STATE_DIR/ready-failures")"
postgres_state="$(compose_service_state postgres)"
postgres_health="$(compose_service_health postgres)"
log "Readiness probe failed (${ready_failures}/${FAILURE_THRESHOLD}); postgres=${postgres_state}/${postgres_health}."

if [[ "$postgres_state" != 'running' ]]; then
  if deployment_active; then
    log 'Production deployment became active; refusing watchdog PostgreSQL/app recovery.'
    exit 0
  fi
  alert_once database-stopped 'The database was not running. It is being started again.'
  log 'PostgreSQL container is not running; asking Compose to start the existing database container/volume.'
  docker compose up -d postgres >>"$LOG_FILE" 2>&1 || exit 0
  if wait_for_postgres; then
    log 'PostgreSQL recovered; recycling web app so its pool reconnects cleanly.'
    recover_app 'PostgreSQL recovered after being stopped' || true
  else
    alert_once database-down 'The database was started but is not healthy. It needs you to look at it.'
    log 'PostgreSQL did not become healthy; preserving state for operator diagnosis.'
  fi
  exit 0
fi

if [[ "$postgres_health" != 'healthy' ]]; then
  if (( ready_failures >= FAILURE_THRESHOLD )); then
    alert_once database-unhealthy 'The website is down because the database is unhealthy. It is not restarted automatically, to protect your data. It needs you to look at it.'
  fi
  log 'PostgreSQL is running but unhealthy; refusing automatic DB restart to avoid a destructive restart loop.'
  exit 0
fi

# Non-critical maintenance is allowed to lose before storefront availability.
# If backup itself is unhealthy while the web app cannot become ready, stop it
# first and give PostgreSQL/storage pressure a chance to clear.
backup_health="$(compose_service_health backup-worker)"
if [[ "$backup_health" == 'unhealthy' ]]; then
  if deployment_active; then
    log 'Production deployment became active; watchdog will not mutate worker state.'
    exit 0
  fi
  log 'Backup worker is unhealthy during a storefront readiness incident; stopping backup-worker as an availability circuit breaker.'
  docker compose stop backup-worker >>"$LOG_FILE" 2>&1 || true
  write_int "$STATE_DIR/backup-stopped-epoch" "$(date +%s)"
  alert_once backup-stopped "The website was not responding while backups were also failing. Backups were paused and start again after the website has been healthy for $((BACKUP_RESUME_AFTER / 60)) minutes."
  sleep 8
  if http_ok "$BASE_URL/health/ready"; then
    reset_counter "$STATE_DIR/ready-failures"
    log 'Storefront recovered after isolating backup-worker. Backups resume after a healthy period.'
    incident_over
    exit 0
  fi
fi

if (( ready_failures >= FAILURE_THRESHOLD )); then
  recover_app 'readiness failed repeatedly while PostgreSQL remained healthy' || true
fi
