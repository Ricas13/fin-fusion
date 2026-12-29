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
      *' ps --all --quiet '*)
        if [[ "$SCENARIO" == first-listing-broken && "$last" == app ]]; then return 255; fi
        [[ -f "$STATE/$last" || "$last" == postgres ]] || return 0
        printf 'c-%s\\n' "$last"
        # The overlap copy is listed as well. A reader that has already gone away makes the listing fail, as it does in real Docker.
        if [[ "$last" == app && -f "$STATE/captainfin-candidate" ]]; then command sleep 0.1; printf 'c-captainfin-candidate\\n' || return 255; fi
        if [[ "$SCENARIO" == listing-broken && "$last" == app && "$(cat "$STATE/app")" == new && ! -f "$NETWORKS/listing-failed" ]]; then touch "$NETWORKS/listing-failed"; return 255; fi
        return 0 ;;
      *' up -d '*)
        image=new
        if [[ "$all" == *captainfin-rollback* ]]; then [[ "$SCENARIO" != *rollback-broken ]] || return 1; image=old; fi
        for service in ${SERVICES.join(' ')}; do [[ " $all " != *" $service "* ]] || { printf '%s' "$image" > "$STATE/$service"; printf 'shop\\n' > "$NETWORKS/$service"; }; done
        if [[ "$image" == old && "$SCENARIO" == *start-reports-failure ]]; then return 1; fi ;;
      *' --name captainfin-candidate '*) printf new > "$STATE/captainfin-candidate"; printf 'shop\\n' > "$NETWORKS/captainfin-candidate" ;;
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
        *Networks*) cat "$NETWORKS/$name" ;;
        *) printf '[{"Config":{"Labels":{}}}]' ;;
      esac ;;
    exec) name="\${2#c-}"; 
      [[ "$SCENARIO" != "$name-unhealthy"* || "$(cat "$STATE/$name")" != new ]] || return 1
      # The old release answers until it has been replaced once, then stays down.
      [[ "$SCENARIO" != app-unhealthy+old-too || "$name" != app || "$(cat "$NETWORKS/app")" == *edge* ]] || return 1 ;;
    network) if grep -Fxq "$3" "$NETWORKS/$name"; then return 1; fi; printf '%s\\n' "$3" >> "$NETWORKS/$name" ;;
    rm) rm -f "$STATE/$name" ;;
  esac
  return 0
}
sleep() { :; }
flock() { return 0; }
export -f docker sleep flock
`;

function deploy(scenario, { leftover = false, firstInstall = false } = {}) {
    const dir = path.join(temp, scenario), state = path.join(dir, 'state'), networks = path.join(dir, 'networks');
    fs.mkdirSync(path.join(dir, 'scripts', 'lib'), { recursive: true });
    fs.mkdirSync(state);
    fs.mkdirSync(networks);
    fs.writeFileSync(path.join(dir, '.env'), '# isolated test, no credentials\n');
    fs.writeFileSync(path.join(dir, 'scripts', 'prepare-production-env.js'), '');
    for (const file of ['scripts/deploy-production.sh', 'scripts/lib/compose-runtime.sh']) fs.copyFileSync(path.join(root, file), path.join(dir, file));
    for (const service of firstInstall ? [] : SERVICES) {
        fs.writeFileSync(path.join(state, service), 'old');
        fs.writeFileSync(path.join(networks, service), service === 'app' ? 'shop\nedge\n' : 'shop\n');
    }
    if (leftover) fs.writeFileSync(path.join(state, 'captainfin-candidate'), 'left behind');
    fs.writeFileSync(path.join(dir, 'run.sh'), `${docker}\nbash scripts/deploy-production.sh\n`);
    const result = spawnSync('bash', ['run.sh'], { cwd: dir, encoding: 'utf8', timeout: 60000, env: { ...process.env, CAPTAINFIN_DEPLOY_DETACHED: '1', STATE: state, NETWORKS: networks, SCENARIO: scenario } });
    const running = Object.fromEntries(fs.readdirSync(state).map(name => [name, fs.readFileSync(path.join(state, name), 'utf8')]));
    const appNetworks = fs.readFileSync(path.join(networks, 'app'), 'utf8').trim().split('\n');
    return { ok: result.status === 0, running, appNetworks, output: `${result.stdout}\n${result.stderr}` };
}
const fleet = release => Object.fromEntries(SERVICES.map(service => [service, release]));

try {
    const healthy = deploy('healthy');
    assert(healthy.ok, healthy.output);
    assert.deepStrictEqual(healthy.running, fleet('new'), 'a healthy release goes live and its temporary copy is removed');
    assert.deepStrictEqual(healthy.appNetworks, ['shop', 'edge'], 'the new release stays reachable through the proxy network');

    for (const [scenario, message] of [
        ['app-unhealthy', /replacement app did not become ready[\s\S]*Previous web and worker images restored/],
        ['listing-broken', /deployment exit 255[\s\S]*Previous web and worker images restored/],
        ['captainfin-candidate-unhealthy', /candidate portal did not become ready[\s\S]*Previous worker images restored/],
        ['activity-worker-unhealthy', /activity-worker did not become healthy[\s\S]*Previous worker images restored/]
    ]) {
        const failed = deploy(scenario);
        assert(!failed.ok, `${scenario} must be reported as a failed deployment`);
        assert.match(failed.output, message, scenario);
        assert.deepStrictEqual(failed.running, fleet('old'), `${scenario}: every service must be back on the previous release`);
        assert.deepStrictEqual(failed.appNetworks, ['shop', 'edge'], `${scenario}: visitors must still reach the store through the proxy network`);
        assert.strictEqual(failed.output.match(/Attempting runtime rollback/g).length, 1, `${scenario}: the rollback runs once`);
    }

    for (const scenario of ['app-unhealthy+old-too', 'app-unhealthy+start-reports-failure']) {
        const down = deploy(scenario);
        assert(!down.ok);
        assert.match(down.output, /Automatic runtime rollback attempt failed; manual recovery is required/, scenario);
        assert.deepStrictEqual(down.appNetworks, ['shop', 'edge'], `${scenario}: the restored store is reachable as soon as it recovers`);
    }

    const unlisted = deploy('first-listing-broken');
    assert(!unlisted.ok, 'an unreadable container list must not be mistaken for a first installation');
    assert.deepStrictEqual(unlisted.running, fleet('old'));
    assert.deepStrictEqual(unlisted.appNetworks, ['shop', 'edge']);

    const first = deploy('first-install', { firstInstall: true });
    assert(first.ok, first.output);
    assert.deepStrictEqual(first.running, fleet('new'));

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
