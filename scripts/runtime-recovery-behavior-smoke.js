'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const root = path.resolve(__dirname, '..');
const bash = process.env.BASH_PATH || (process.platform === 'win32'
  ? 'C:/Program Files/Git/bin/bash.exe' : 'bash');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'captainfin-recovery-test-'));
const shell = value => `'${String(value).replace(/'/g, "'\\''")}'`;
const unix = value => value.replace(/\\/g, '/');

const services = ['app','postgres','automation-worker','activity-worker','backup-worker'];
const serviceIds = Object.fromEntries(services.map(service => [service, `mock-${service}`]));
const mock = `
set -Eeuo pipefail
docker() {
  printf 'docker %s\\n' "$*" >> "$TRACE"
  if [[ "$*" == 'compose exec -T automation-worker node scripts/watchdog-alert.js' ]]; then
    [[ "$SCENARIO" != *unreachable* ]] || return 1
    cat >> "$ALERTS"
    return 0
  fi
  if [[ "$1" == compose && "$2" == ps ]]; then
    local service="\${@: -1}"
    case "$service" in
      app) printf mock-app ;;
      postgres) printf mock-postgres ;;
      automation-worker) printf mock-automation-worker ;;
      activity-worker) printf mock-activity-worker ;;
      backup-worker) printf mock-backup-worker ;;
      *) return 1 ;;
    esac
    return 0
  fi
  if [[ "$1" == inspect ]]; then
    local name="\${@: -1}"
    case " $FLEET " in *" $name "*) ;; *) return 1 ;; esac
    if [[ "$SCENARIO" == *backup* && "$name" == mock-backup-worker ]]; then
      if [[ "$3" == *Health* ]]; then printf unhealthy; else printf exited; fi
    elif [[ "$3" == *Health* ]]; then printf healthy; else printf running; fi
  fi
  return 0
}
curl() {
  printf 'http %s\\n' "$*" >> "$TRACE"
  if [[ "$SCENARIO" == *unready* && "$*" == */health/ready* ]]; then return 1; fi
  [[ "$SCENARIO" != *wedged* ]]
}
sleep() { :; }
flock() { return 0; }
export -f docker curl sleep flock
`;

// Running the same name again keeps its state, as the watchdog's next pass would find it.
function run(name, command, scenario = 'healthy', extra = {}) {
  const dir = path.join(temp, name);
  fs.mkdirSync(path.join(dir, 'scripts', 'lib'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'backups'), { recursive: true });
  fs.rmSync(path.join(dir, 'alerts.log'), { force: true });
  fs.rmSync(path.join(dir, 'trace.log'), { force: true });
  fs.writeFileSync(path.join(dir, '.env'), '# isolated test, no credentials\n');
  fs.writeFileSync(path.join(dir, 'backups', 'fixture.pgdump.enc'), 'mock only');
  for (const file of ['recovery.sh', 'scripts/availability-watchdog.sh', 'scripts/lib/compose-runtime.sh']) {
    fs.writeFileSync(path.join(dir, file), fs.readFileSync(path.join(root, file), 'utf8').replace(/\r\n/g, '\n'));
  }
  const harness = path.join(dir, 'harness.sh');
  fs.writeFileSync(harness, `${mock}\ncd ${shell(unix(dir))}\n${command}\n`);
  const trace = path.join(dir, 'trace.log');
  const result = spawnSync(bash, [unix(harness)], {
    encoding: 'utf8', timeout: 15000,
    env: { ...process.env, TRACE: unix(trace), FLEET: Object.values(serviceIds).join(' '), SCENARIO: scenario,
      WATCHDOG_FAILURE_THRESHOLD: '1', WATCHDOG_POST_RESTART_WAIT_SECONDS: '0',
      CAPTAINFIN_WATCHDOG_STATE_DIR: unix(path.join(dir, 'state')),
      CAPTAINFIN_WATCHDOG_LOG_DIR: unix(path.join(dir, 'logs')),
      ALERTS: unix(path.join(dir, 'alerts.log')), ...extra,
      RESTORE_CONFIRM: 'RESTORE_CAPTAINFIN_DATABASE', CAPTAINFIN_RECOVERY_SKIP_SAFETY_BACKUP: '0' }
  });
  assert.strictEqual(result.status, 0, `${name}: ${result.error || result.stderr || result.stdout}`);
  return fs.readFileSync(trace, 'utf8');
}
function alerts(name) {
  const file = path.join(temp, name, 'alerts.log');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

try {
  const healthy = run('healthy', 'bash scripts/availability-watchdog.sh');
  assert(healthy.includes('/health/live') && healthy.includes('/health/ready'), 'healthy fleet must reach both HTTP probes');
  assert(!/docker compose (?:restart|up|stop)\b/.test(healthy), 'healthy fleet must not be recreated, restarted or stopped');
  const wedged = run('wedged', 'bash scripts/availability-watchdog.sh', 'wedged');
  assert(wedged.includes('docker compose restart app'), 'wedged running app must reach recovery');
  // The owner is messaged: once per problem, again when it is over, and later if nothing could be sent at the time.
  const watch = 'bash scripts/availability-watchdog.sh';
  assert.strictEqual(alerts('healthy'), '', 'a healthy site must not message anyone');
  assert.match(alerts('wedged'), /The website is down .* still not responding/, 'the owner must be told the site is down');
  run('wedged', watch, 'wedged');
  assert.strictEqual(alerts('wedged'), '', 'the same incident must not be reported on every pass');
  run('wedged', watch);
  assert.match(alerts('wedged'), /working normally again/, 'the owner must be told when the site is back');
  run('wedged', watch);
  assert.strictEqual(alerts('wedged'), '', 'recovery is reported once');
  run('offline', watch, 'wedged-unreachable');
  assert.strictEqual(alerts('offline'), '');
  run('offline', watch);
  assert.match(alerts('offline'), /The website is down[\s\S]*working normally again/, 'an alert that could not be sent must be kept and sent later');

  // Backups paused to let the site recover start again once it has stayed healthy.
  const paused = run('backup', watch, 'unready-backup');
  assert(paused.includes('docker compose stop backup-worker') && /Backups were paused/.test(alerts('backup')), 'pausing backups must be reported');
  assert(!run('backup', watch, 'backup').includes('docker compose start backup-worker'), 'backups must wait for a healthy period');
  const resumed = run('backup', watch, 'backup', { WATCHDOG_BACKUP_RESUME_SECONDS: '0' });
  assert(resumed.includes('docker compose start backup-worker') && /Backups .* are running again/.test(alerts('backup')), 'backups must start again and say so');
  assert(!run('backup', watch, 'backup', { WATCHDOG_BACKUP_RESUME_SECONDS: '0' }).includes('docker compose start backup-worker'), 'a backup worker the watchdog did not stop must be left alone');

  // Old release images: only full-length CAPTAiNFiN release tags beyond the newest few go, never the running or previous release.
  const deploy = fs.readFileSync(path.join(root, 'scripts', 'deploy-production.sh'), 'utf8').replace(/\r\n/g, '\n');
  const prune = deploy.slice(deploy.indexOf('prune_old_release_images() {'), deploy.indexOf("log 'Removing old release images'"));
  assert(prune.length > 100 && deploy.indexOf('docker image tag "$CAPTAINFIN_IMAGE" captainfin:current') < deploy.indexOf('prune_old_release_images || true'), 'images are pruned only after a verified release');
  const tag = letter => letter.repeat(40);
  const removed = spawnSync(bash, ['-c', `set -Eeuo pipefail
docker() { if [[ "$2" == ls ]]; then printf '%s\\n' current ${['a', 'b', 'c', 'd', 'e', 'f'].map(tag).join(' ')} custom; else [[ "$3" != *${tag('f')} ]] && printf 'rm %s\\n' "$3" >&2; fi; }
CAPTAINFIN_BUILD_SHA=${tag('a')}; previous_deploy_sha=${tag('d')}
${prune}
prune_old_release_images`], { encoding: 'utf8' });
  assert.strictEqual(removed.status, 0, removed.stderr);
  // docker's own output is discarded by the script, so what it reports as removed is what counts.
  assert.deepStrictEqual(removed.stdout.trim().split('\n'), [`Removed old release image ${'e'.repeat(8)}`], 'only the unused old release goes; one Docker refuses to remove is not an error');

  const drill = run('drill', 'bash recovery.sh drill fixture.pgdump.enc');
  assert(drill.includes('node scripts/verify-backup.js'), 'healthy PostgreSQL must permit the restore drill');
  assert(!drill.includes('node scripts/restore-db.js'), 'drill must never restore production');
  const restore = run('restore', 'bash recovery.sh restore fixture.pgdump.enc');
  const safety = restore.indexOf('node scripts/backup-db.js');
  const mutation = restore.indexOf('node scripts/restore-db.js');
  assert(safety >= 0 && mutation > safety, 'restore must preserve a safety backup before replacing the database');
  assert(restore.includes('docker compose exec -T app npm run verify:deployment'), 'restore must pass service readiness and reach deployment verification');
  for (const service of ['app','automation-worker','activity-worker','backup-worker']) {
    const id=serviceIds[service];
    assert(restore.split('\n').some(line => line.startsWith('docker inspect ') && line.endsWith(` ${id}`)), `restore must resolve and verify Compose service ${service}`);
  }
  for (const branded of ['captainfin','captainfin-automation','captainfin-activity','captainfin-backup','captainfin-postgres']) {
    assert(!restore.split('\n').some(line => line.startsWith('docker inspect ') && line.endsWith(` ${branded}`)), `recovery must not depend on branded runtime name ${branded}`);
  }
  console.log('runtime recovery behavior smoke: ok (healthy/wedged watchdog, drill, restore)');
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
