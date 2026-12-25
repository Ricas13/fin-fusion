'use strict';

// Runs the real deployment script against a stand-in Docker: whichever check fails, customers must end up on a working release.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'captainfin-deploy-test-'));
const SERVICES = ['app', 'automation-worker', 'activity-worker', 'backup-worker'];

// Every container is a file that holds the release it runs; a check fails when the scenario names that container and release.
const docker = `
docker() {
  local all="$*" last="\${@: -1}" name release image service
  if [[ "$1" == compose ]]; then
    case "$all" in
      *' ps --all --quiet '*) [[ -f "$STATE/$last" || "$last" == postgres ]] && printf 'c-%s' "$last"; return 0 ;;
      *' up -d '*)
        image=new
        if [[ "$all" == *captainfin-rollback* ]]; then [[ "$SCENARIO" != *rollback-broken ]] || return 1; image=old; fi
        for service in ${SERVICES.join(' ')}; do [[ " $all " != *" $service "* ]] || printf '%s' "$image" > "$STATE/$service"; done ;;
      *' --name captainfin-candidate '*) printf new > "$STATE/captainfin-candidate" ;;
      *verify:production-acceptance*) [[ "$SCENARIO" != audit-broken ]] || return 1 ;;
    esac
    return 0
  fi
  name="\${last#c-}"
  case "$1" in
    inspect)
      [[ -f "$STATE/$name" || "$name" == postgres || "$name" == captainfin ]] || return 1
      release="$(cat "$STATE/$name" 2>/dev/null || true)"
      case "$all" in
        *Health*) if [[ "$SCENARIO" == "$name-unhealthy"* && "$release" == new ]]; then printf unhealthy; else printf healthy; fi ;;
        *State.Status*) printf running ;;
        *.Image*) printf 'image-%s' "$release" ;;
        *Config.Env*) if [[ "$release" == new ]]; then printf 'CAPTAINFIN_BUILD_SHA=unknown\\n'; else printf 'CAPTAINFIN_BUILD_SHA=%040d\\n' 7; fi ;;
        *Networks*) printf 'shop\\n' ;;
        *) printf '[{"Config":{"Labels":{}}}]' ;;
      esac ;;
    exec) name="\${2#c-}"; [[ "$SCENARIO" != "$name-unhealthy"* || "$(cat "$STATE/$name")" != new ]] || return 1 ;;
    rm) rm -f "$STATE/$name" ;;
  esac
  return 0
}
sleep() { :; }
flock() { return 0; }
export -f docker sleep flock
`;

function deploy(scenario, { leftover = false } = {}) {
    const dir = path.join(temp, scenario), state = path.join(dir, 'state');
    fs.mkdirSync(path.join(dir, 'scripts', 'lib'), { recursive: true });
    fs.mkdirSync(state);
    fs.writeFileSync(path.join(dir, '.env'), '# isolated test, no credentials\n');
    fs.writeFileSync(path.join(dir, 'scripts', 'prepare-production-env.js'), '');
    for (const file of ['scripts/deploy-production.sh', 'scripts/lib/compose-runtime.sh']) fs.copyFileSync(path.join(root, file), path.join(dir, file));
    for (const service of SERVICES) fs.writeFileSync(path.join(state, service), 'old');
    if (leftover) fs.writeFileSync(path.join(state, 'captainfin-candidate'), 'left behind');
    fs.writeFileSync(path.join(dir, 'run.sh'), `${docker}\nbash scripts/deploy-production.sh\n`);
    const result = spawnSync('bash', ['run.sh'], { cwd: dir, encoding: 'utf8', timeout: 60000, env: { ...process.env, CAPTAINFIN_DEPLOY_DETACHED: '1', STATE: state, SCENARIO: scenario } });
    const running = Object.fromEntries(fs.readdirSync(state).map(name => [name, fs.readFileSync(path.join(state, name), 'utf8')]));
    return { ok: result.status === 0, running, output: `${result.stdout}\n${result.stderr}` };
}
const fleet = release => Object.fromEntries(SERVICES.map(service => [service, release]));

try {
    const healthy = deploy('healthy');
    assert(healthy.ok, healthy.output);
    assert.deepStrictEqual(healthy.running, fleet('new'), 'a healthy release goes live and its temporary copy is removed');

    for (const [scenario, message] of [
        ['app-unhealthy', /replacement app did not become ready[\s\S]*Previous web and worker images restored/],
        ['captainfin-candidate-unhealthy', /candidate portal did not become ready[\s\S]*Previous worker images restored/],
        ['activity-worker-unhealthy', /activity-worker did not become healthy[\s\S]*Previous worker images restored/]
    ]) {
        const failed = deploy(scenario);
        assert(!failed.ok, `${scenario} must be reported as a failed deployment`);
        assert.match(failed.output, message, scenario);
        assert.deepStrictEqual(failed.running, fleet('old'), `${scenario}: every service must be back on the previous release`);
    }

    const blocked = deploy('leftover', { leftover: true });
    assert(!blocked.ok);
    assert.deepStrictEqual(blocked.running, { ...fleet('old'), 'captainfin-candidate': 'left behind' }, 'a container kept for inspection must survive');

    const audit = deploy('audit-broken');
    assert(!audit.ok, 'an audit that could not run is still reported');
    assert.deepStrictEqual(audit.running, fleet('new'), 'a release that passed every live check is not undone by a broken report');

    const stuck = deploy('activity-worker-unhealthy+rollback-broken');
    assert(!stuck.ok);
    assert.match(stuck.output, /Automatic runtime rollback attempt failed; manual recovery is required/);
    assert.doesNotMatch(stuck.output, /images restored/, 'a rollback that failed must never be reported as done');

    console.log('deploy rollback behavior smoke: ok');
} finally {
    fs.rmSync(temp, { recursive: true, force: true });
}
