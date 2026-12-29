'use strict';

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'security-history-login-smoke-0123456789abcdef';
process.env.AUTH_ENCRYPTION_KEY = process.env.AUTH_ENCRYPTION_KEY || '3'.repeat(64);
process.env.JELLYFIN_ENCRYPTION_KEY = process.env.JELLYFIN_ENCRYPTION_KEY || '1'.repeat(64);

const assert = require('assert');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { Client } = require('pg');
const { query, getPool } = require('../src/db');
const auth = require('../src/auth/service');
const knownDevice = require('../src/auth/known-device');
const attackAlert = require('../src/auth/login-attack-alert');
const totp = require('../src/auth/totp');
const outbox = require('../src/integrations/notification-outbox');
const routeRateLimit = require('../src/security/route-rate-limit');
const mediaReconciliation = require('../src/jellyfin/media-service-reconciliation');
const { collapseRoutineSuccess, recordLaneOutcome } = require('../src/jellyfin/provisioning-run-history');
const { ROLE_SPECS } = require('./configure-runtime-db-roles');

const suffix = crypto.randomBytes(5).toString('hex');
const request = (cookie = '') => ({ ip: '127.0.0.1', sessionID: `smoke-${crypto.randomBytes(8).toString('hex')}`, headers: { cookie }, get: () => '' });
const lockState = async id => (await query('SELECT failed_login_count,locked_until,session_version FROM app_users WHERE id=$1', [id])).rows[0];

async function createAdmin(name, password) {
  return (await query(`INSERT INTO app_users(username,email,password_hash,role,active) VALUES($1,$2,$3,'admin',TRUE) RETURNING id,session_version`,
    [name, `${name}@example.invalid`, await bcrypt.hash(password, 4)])).rows[0];
}

async function adminDiscord() {
  const admin = await createAdmin(`discord-${suffix}`, 'unused'), destination = String(Date.now()) + '00000';
  assert.equal(await outbox.isAdminDestination({ destination }), false);
  await query('INSERT INTO admin_communication_preferences(admin_user_id,discord_user_id) VALUES($1,$2)', [admin.id, destination]);
  assert.equal(await outbox.isAdminDestination({ destination }), true, 'admins must still see a broken alert channel');
}

async function knownDevices() {
  const password = `Aa1!${suffix}known`, name = `known-${suffix}`, user = await createAdmin(name, password);
  const cookie = `${knownDevice.COOKIE}=${knownDevice.create(user)}`;
  const lock = () => query(`UPDATE app_users SET failed_login_count=5,locked_until=NOW()+INTERVAL '15 minutes' WHERE id=$1`, [user.id]);

  await lock();
  assert.equal(await auth.authenticateStaff(name, password, request()), null, 'an unknown browser stays locked out');
  assert.equal(await auth.authenticateStaff(name, password, request(cookie.slice(0, -2) + 'xx')), null, 'a forged marker is ignored');
  assert.equal(knownDevice.read(request(cookie), { ...user, id: crypto.randomUUID() }), null, 'a marker belongs to one account');
  assert.equal(knownDevice.read(request(cookie), { ...user, session_version: Number(user.session_version) + 1 }), null, 'a marker ends with its session version');
  assert.equal(knownDevice.read(request(cookie), user, Date.now() + 91 * 86400000), null, 'a marker expires');
  assert(await auth.authenticateStaff(name, password, request(cookie)), 'the known browser can still sign in');
  assert(new Date((await lockState(user.id)).locked_until) > new Date(), 'the lock stays in force for everybody else');

  const enrollment = await auth.beginTotpEnrollment(user.id);
  await auth.confirmTotpEnrollment(user.id, totp.totp(enrollment.secret), request());
  const current = await lockState(user.id);
  const second = `${knownDevice.COOKIE}=${knownDevice.create({ id: user.id, session_version: current.session_version })}`;
  await lock();
  assert.equal(await auth.verifySecondFactor(user.id, totp.totp(enrollment.secret), request()), false);
  assert.equal(await auth.verifySecondFactor(user.id, totp.totp(enrollment.secret), request(second)), true, 'the known browser can finish the second step');
  assert(new Date((await lockState(user.id)).locked_until) > new Date());
  for (let i = 0; i < knownDevice.FAILURE_LIMIT; i += 1) {
    assert.equal(await auth.verifySecondFactor(user.id, 'wrong-code', request(second)), false);
  }
  assert.equal(await auth.verifySecondFactor(user.id, totp.totp(enrollment.secret), request(second)), false, 'a known browser has its own failure allowance');
  assert.equal(await auth.authenticateStaff(name, password, request(second)), null);

  const third = `${knownDevice.COOKIE}=${knownDevice.create({ id: user.id, session_version: current.session_version })}`;
  const burst = await Promise.all(Array.from({ length: knownDevice.FAILURE_LIMIT * 3 }, () => knownDevice.reserve(request(third), { id: user.id, session_version: current.session_version })));
  assert.equal(burst.filter(Boolean).length, knownDevice.FAILURE_LIMIT, 'attempts sent in parallel must not exceed the allowance');

  let sent = null;
  assert.equal(knownDevice.remember({ res: { cookie: (...args) => { sent = args; } } }, user), true);
  assert.equal(sent[0], knownDevice.COOKIE);
  assert.equal(sent[2].httpOnly, true);
}

async function alerts() {
  for (const probe of [`admin' OR 1=1`, `x" onload="`, '<script>', 'a UNION ALL SELECT b', 'x--', '../../etc']) assert(attackAlert.looksLikeProbe(probe), probe);
  for (const name of ['admin', 'jo.smith+shop@example.com', "o'andrews@example.com", 'Zoë-Ann_9']) assert(!attackAlert.looksLikeProbe(name), name);
  const preference = await query(`SELECT event_scope,email_enabled FROM notification_preferences WHERE event_type=$1`, [attackAlert.EVENT_TYPE]);
  assert.deepEqual(preference.rows[0], { event_scope: 'admin', email_enabled: true });
  assert.equal((await attackAlert.detect(`admin' OR 1=1`)).kind, 'probe');
  for (let i = 0; i < attackAlert.BURST_LIMIT; i += 1) await query(`INSERT INTO auth_events(event_type,success) VALUES('login.password_failed',FALSE)`);
  const burst = await attackAlert.detect('admin');
  assert.equal(burst.kind, 'burst');
  assert(burst.count >= attackAlert.BURST_LIMIT);
  const result = await attackAlert.observe('admin');
  assert.equal(result.eventType, attackAlert.EVENT_TYPE);
  assert.deepEqual(result.errors, []);
}

async function runHistory() {
  const customer = (await query(`INSERT INTO customers(display_name,email,registration_source) VALUES('History smoke',$1,'public') RETURNING id`, [`history-${suffix}@example.invalid`])).rows[0].id;
  const noon = new Date(); noon.setUTCHours(12, 0, 0, 0);
  let minute = 0;
  const run = async status => {
    const id = (await query(`INSERT INTO provisioning_runs(customer_id,action,status,started_at,completed_at) VALUES($1,'reconcile',$2,$3,$3) RETURNING id`,
      [customer, status, new Date(noon.getTime() + (minute += 1) * 60000)])).rows[0].id;
    if (status === 'succeeded') await collapseRoutineSuccess(id);
    return id;
  };
  const first = await run('succeeded'); await run('succeeded'); const last = await run('succeeded');
  const failed = await run('failed'); const recovered = await run('succeeded'); await run('succeeded'); const latest = await run('succeeded');
  const kept = (await query('SELECT id FROM provisioning_runs WHERE customer_id=$1 ORDER BY started_at', [customer])).rows.map(row => row.id);
  assert.deepEqual(kept, [first, last, failed, recovered, latest]);

  const lane = (name, server) => recordLaneOutcome(customer, { lane: name, serverId: server });
  const written = [];
  for (const [name, server] of [['free', 'a'], ['free', 'a'], ['primary', 'a'], ['free', 'b'], ['free', 'a'], ['primary', 'a']]) written.push((await lane(name, server)).rowCount);
  assert.deepEqual(written, [1, 0, 1, 1, 1, 0], 'only a changed outcome is recorded, separately for each lane');

  assert.deepEqual(await mediaReconciliation.reconcileCustomer(customer, 'emby'), { active: false, blocked: false, disabled: 0, serviceType: 'emby', entitlement: null });
  assert.equal((await query(`SELECT 1 FROM provisioning_runs WHERE customer_id=$1 AND action='emby_disable'`, [customer])).rowCount, 0, 'nothing to switch off means nothing to record');
}

async function discord() {
  const refusal = code => Object.assign(new Error('HTTP 403'), { status: 403, responseBody: JSON.stringify({ code }) });
  assert(outbox.undeliverableDirectMessage({ channel: 'discord', destination: '1' }, refusal(50278)));
  assert(!outbox.undeliverableDirectMessage({ channel: 'discord' }, refusal(50278)));
  assert(!outbox.undeliverableDirectMessage({ channel: 'discord', destination: '1' }, refusal(50001)));
  assert(!outbox.undeliverableDirectMessage({ channel: 'telegram', destination: '1' }, refusal(50278)));
  assert(!outbox.undeliverableDirectMessage({ channel: 'discord', destination: '1' }, Object.assign(new Error('HTTP 403'), { status: 403, responseBody: '<html>' })));
}

function visitorIdentity() {
  const visitor = (ip, sessionID) => routeRateLimit.requestIdentity({ ip, sessionID, headers: {} });
  assert.equal(visitor('8.8.8.8', 'a'), visitor('8.8.8.8', 'b'), 'clearing cookies must not reset a limit');
  assert.notEqual(visitor('8.8.8.8', 'a'), visitor('8.8.4.4', 'a'));
  assert.equal(visitor('2a00:1450:4001:1::1', 'a'), visitor('2a00:1450:4001:1::2', 'b'), 'one IPv6 network is one visitor');
}

async function history() {
  const old = (await query(`INSERT INTO audit_log(action,entity_type,entity_id,created_at) VALUES('smoke.old','smoke',$1,NOW()-INTERVAL '40 days') RETURNING id`, [suffix])).rows[0].id;
  const recent = (await query(`INSERT INTO audit_log(action,entity_type,entity_id) VALUES('smoke.recent','smoke',$1) RETURNING id`, [suffix])).rows[0].id;
  await query(`SELECT run_data_retention_batch('audit_log',NOW()+INTERVAL '1 day',1000)`);
  await query(`SELECT run_data_retention_batch('auth_events',NOW()+INTERVAL '1 day',1000)`);
  assert.deepEqual((await query('SELECT id FROM audit_log WHERE id=ANY($1::bigint[])', [[old, recent]])).rows.map(row => row.id), [recent]);
  assert((await query('SELECT COUNT(*)::int n FROM auth_events')).rows[0].n > 0, 'recent sign-in history must survive');

  for (const [key, tables] of [['app', ['audit_log', 'auth_events']], ['automation', ['audit_log']]]) {
    const url = process.env[ROLE_SPECS[key].urlEnv];
    const configured = (await query('SELECT 1 FROM pg_roles WHERE rolname=$1 AND rolcanlogin', [ROLE_SPECS[key].role])).rowCount;
    if (!url || !configured) { console.log(`- ${key} login not configured here; its permissions are checked when roles are configured`); continue; }
    const client = new Client({ connectionString: url });
    await client.connect();
    const denied = async sql => assert.rejects(client.query(sql), error => error.code === '42501', `${key}: ${sql}`);
    try {
      for (const table of tables) {
        await client.query(`SELECT 1 FROM ${table} LIMIT 1`);
        for (const sql of [`DELETE FROM ${table}`, `TRUNCATE ${table}`]) await denied(sql);
      }
      await denied(`UPDATE audit_log SET action='x'`);
      await client.query(`INSERT INTO audit_log(action,entity_type) VALUES('smoke.insert','smoke')`);
      if (key === 'app') await denied(`SELECT run_data_retention_batch('audit_log',NOW(),1)`);
      else await client.query(`SELECT run_data_retention_batch('audit_log',NOW()-INTERVAL '730 days',1)`);
    } finally { await client.end(); }
  }
}

(async () => {
  visitorIdentity();
  await discord();
  await adminDiscord();
  await knownDevices();
  await alerts();
  await runHistory();
  await history();
  // Other checks share this database and count its customers and admins.
  await query('DELETE FROM customers WHERE email=$1', [`history-${suffix}@example.invalid`]);
  await query('DELETE FROM app_users WHERE username=ANY($1)', [[`known-${suffix}`, `discord-${suffix}`]]);
  console.log('Security history, known browser, alert and run-history checks passed.');
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => getPool().end());
