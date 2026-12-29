'use strict';

// Real database: the operator page never looks clear when it could not look, media servers are asked together, watch history is
// kept, old backups are cleared in both folders, and what the server's watchdog reports reaches the owner.
require('dotenv').config();
process.env.DATA_ENCRYPTION_KEY ||= '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
process.env.JELLYFIN_ENCRYPTION_KEY ||= '1123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
process.env.SESSION_SECRET ||= 'reliability-db-smoke-0123456789';
process.env.NODE_ENV ||= 'test';
// Fewer connections than the live worker has, so asking the servers together can never depend on having plenty.
process.env.DB_POOL_SIZE = '2';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const db = require('../src/db');
const { query } = db;
const { runDbSmoke, unique } = require('./test-fixture');

async function attentionPage() {
    // attention.js keeps its own reference to query, so load it against a database that fails one of its checks.
    const real = db.query;
    const file = require.resolve('../src/platform/attention');
    delete require.cache[file];
    db.query = (sql, args) => /backup_worker_state|backup_runs/.test(sql) ? Promise.reject(new Error('backup table unreadable')) : real(sql, args);
    try {
        const attention = require('../src/platform/attention');
        const items = await attention.sourceItems();
        const finding = items.find(row => row.key === `check:backups:${new Date().toISOString().slice(0, 10)}`);
        assert(finding, 'a check that fails must itself need attention');
        assert.strictEqual(finding.title, 'Backups could not be checked');
        assert(finding.detail.includes('backup table unreadable'));
        assert.strictEqual(items.filter(row => row.key.startsWith('check:')).length, 1, 'the checks that worked must not be reported');
        assert((await attention.openSummary()).count >= 1, 'the dashboard count must not say all clear');
        db.query = real;
    } finally { db.query = real; delete require.cache[file]; }
}

async function mediaServers() {
    const { mapServers, SERVERS_AT_ONCE } = require('../src/jellyfin/server-concurrency');
    let running = 0, most = 0;
    const order = await mapServers(Array.from({ length: 8 }, (_, i) => i), async i => {
        most = Math.max(most, ++running);
        await new Promise(resolve => setTimeout(resolve, 10 - i));
        running--;
        return i;
    });
    assert.deepStrictEqual(order, [0, 1, 2, 3, 4, 5, 6, 7], 'results keep the order of the servers');
    assert.strictEqual(most, SERVERS_AT_ONCE);
    assert.deepStrictEqual(await mapServers([], () => assert.fail()), []);

    // Two working servers and one that fails. The first to be asked only answers once the others have been asked too.
    const registry = require('../src/jellyfin/registry');
    const activity = require('../src/jellyfin/activity');
    const real = registry.request;
    const servers = [], viewers = {}, customer = (await query(`INSERT INTO customers(display_name) VALUES($1) RETURNING id`, [unique('reliability')])).rows[0].id;
    try {
        for (let i = 0; i < 3; i++) {
            const id = (await query(`INSERT INTO jellyfin_servers(name,slug,server_class,base_url,public_url,api_key_encrypted,enabled) VALUES($1,$1,'premium',$2,$2,$3,TRUE) RETURNING id`, [unique('server'), `https://${unique('s')}.example.invalid`, 'x'])).rows[0].id;
            servers.push(id);
            viewers[id] = unique('user');
            await query(`INSERT INTO jellyfin_accounts(customer_id,server_id,jellyfin_user_id,jellyfin_username) VALUES($1,$2,$3,$3)`, [customer, id, viewers[id]]);
        }
        const asked = new Set();
        let allAsked; const together = new Promise(resolve => { allAsked = resolve; });
        registry.request = async serverId => {
            if (!servers.includes(serverId)) return []; // left by an earlier test sharing this database
            asked.add(serverId);
            if (servers.every(id => asked.has(id))) allAsked();
            await Promise.race([together, new Promise((_, reject) => { setTimeout(() => reject(new Error('servers were asked one after another')), 3000).unref(); })]);
            if (serverId === servers[1]) throw new Error('server is down');
            return [1, 2, 3, 4].map(n => ({ Id: `${serverId}-${n}`, UserId: viewers[serverId], DeviceId: `d${n}`, LastActivityDate: new Date().toISOString(), NowPlayingItem: { Id: `item${n}`, Name: 'Film', Type: 'Movie' }, PlayState: { PositionTicks: 1000 } }));
        };
        const result = await activity.runActivityPolicyCycle();
        assert.deepStrictEqual(result.serverFailures, [{ serverId: servers[1], error: 'server is down' }], 'only the server that failed is reported');
        assert.strictEqual(result.observedStreams, 8, 'everything playing on the working servers is seen');
    } finally {
        registry.request = real;
        await query('DELETE FROM playback_history WHERE server_id=ANY($1::uuid[])', [servers]);
        await query('DELETE FROM jellyfin_accounts WHERE server_id=ANY($1::uuid[])', [servers]);
        await query('DELETE FROM jellyfin_servers WHERE id=ANY($1::uuid[])', [servers]);
        await query('DELETE FROM customers WHERE id=$1', [customer]);
    }
}

async function watchHistory() {
    const retention = require('../src/automation/data-retention');
    const migration = fs.readFileSync(path.join(__dirname, '..', 'db/migrations/20261225123000_keep_watch_history.sql'), 'utf8');
    const read = async () => (await query(`SELECT setting_value FROM platform_settings WHERE setting_key='data_retention_v1'`)).rows[0]?.setting_value;
    const save = value => query(`INSERT INTO platform_settings(setting_key,setting_value) VALUES('data_retention_v1',$1) ON CONFLICT(setting_key) DO UPDATE SET setting_value=EXCLUDED.setting_value`, [value]);
    const original = await read();
    assert.strictEqual((await retention.policy()).classes.playbackHistoryDays, 3650, 'an updated site keeps ten years of watch history');
    try {
        await save({ enabled: true, classes: { playbackHistoryDays: 180, auditLogDays: 730 } });
        await query(migration);
        assert.deepStrictEqual((await read()).classes, { playbackHistoryDays: 3650, auditLogDays: 730 }, 'only the old default is changed');
        await save({ ...await read(), classes: { playbackHistoryDays: 180 } });
        await query(migration);
        assert.strictEqual((await read()).classes.playbackHistoryDays, 180, 'a period chosen afterwards is left alone');
        await save({ enabled: true, classes: { playbackHistoryDays: 90 } });
        await query(migration);
        assert.strictEqual((await read()).classes.playbackHistoryDays, 90, 'a period chosen earlier is left alone');
    } finally {
        if (original) await save(original);
        else await query(`DELETE FROM platform_settings WHERE setting_key='data_retention_v1'`);
    }
}

async function savedMediaPasswords() {
    const retention = require('../src/automation/data-retention');
    const recovery = require('../src/jellyfin/media-access-recovery');
    assert.strictEqual((await retention.policy()).classes.savedMediaPasswordDays, 90);
    const server = (await query(`INSERT INTO jellyfin_servers(name,slug,server_class,base_url,public_url,api_key_encrypted) VALUES($1,$1,'premium','http://media.invalid','http://media.invalid','test') RETURNING id`, [unique('saved-password')])).rows[0].id;
    const customers = [];
    const person = async (name, { removedDays = null, savedDays = 400, lane = 'primary' }) => {
        const customer = (await query(`INSERT INTO customers(display_name,email) VALUES($1,$2) RETURNING id`, [name, `${unique(name)}@example.invalid`])).rows[0].id;
        customers.push(customer);
        await query(`INSERT INTO customer_media_access_recovery(customer_id,service_type,access_lane,preferred_username,encrypted_password,password_saved_at,last_server_id,selected_library_names,removed_at,updated_at)
            VALUES($1,'jellyfin',$2,$3,$4,NOW(),$5,ARRAY['Films'],NOW()-make_interval(days=>$6),NOW()-make_interval(days=>$7))`, [customer, lane, name, recovery.encryptManagedPassword('old-secret'), server, removedDays, savedDays]);
        return customer;
    };
    const account = async (customer, lane, purpose = 'jellyfin') => {
        const row = (await query(`INSERT INTO jellyfin_accounts(customer_id,server_id,jellyfin_user_id,jellyfin_username,access_lane,account_purpose) VALUES($1,$2,$3,$3,$4,$5) RETURNING *`, [customer, server, unique('remote'), lane, purpose])).rows[0];
        if (purpose === 'jellyfin') await query(`UPDATE customer_media_access_recovery SET last_account_id=COALESCE(last_account_id,$2) WHERE customer_id=$1`, [customer, row.id]);
        return row;
    };
    const password = async (customer, lane = 'primary') => (await recovery.recoveryForCreation(customer, { id: server }, lane)).password;
    try {
        const longGone = await person('long-gone', { removedDays: 91 });
        const recent = await person('recent', { removedDays: 89 });
        const current = await person('current', {});
        await account(current, 'primary');
        const restored = await person('restored-without-bookkeeping', { removedDays: 200 });
        await account(restored, 'primary');
        const otherLane = await person('other-lane', { removedDays: 200, lane: 'free' });
        await query(`UPDATE customer_media_access_recovery SET last_account_id=gen_random_uuid() WHERE customer_id=$1`, [otherLane]);
        await account(otherLane, 'primary');
        const moved = await person('moved-to-another-lane', { removedDays: 200 });
        await account(moved, 'free');
        const hidden = await person('only-a-hidden-account', { removedDays: 200 });
        await account(hidden, 'primary', 'stremio_internal');
        const returning = await person('returning-now', { removedDays: 200 });
        await query(`INSERT INTO jellyfin_account_creation_intents(customer_id,server_id,username) VALUES($1,$2,$3)`, [returning, server, unique('returning')]);
        const unmarked = await person('gone-without-a-date', {});

        const result = await retention.run();
        assert.strictEqual(result.classes.saved_media_passwords.deleted, 4);
        const saved = await recovery.recoveryForCreation(longGone, { id: server }, 'primary');
        assert.strictEqual(saved.password, null, 'the password is forgotten after 90 days');
        assert.strictEqual(saved.credentialRecoveryFailed, false);
        assert.strictEqual(saved.preferredUsername, 'long-gone', 'a returning customer keeps the username');
        assert.deepStrictEqual(saved.selectedLibraryNames, ['Films']);
        assert.strictEqual(await password(otherLane, 'free'), null, 'an account in another lane does not keep it');
        assert.strictEqual(await password(unmarked), null, 'a removal without a date does not keep it forever');
        assert.strictEqual(await password(hidden), null, 'a hidden internal account does not keep it');
        for (const kept of [recent, current, restored, moved, returning]) assert.strictEqual(await password(kept), 'old-secret');
        const audit = await query(`SELECT metadata->>'deleted' deleted FROM audit_log WHERE action='data.retention.batch' AND entity_id='saved_media_passwords' ORDER BY created_at DESC LIMIT 1`);
        assert.strictEqual(audit.rows[0].deleted, '4');
        assert.strictEqual((await retention.run()).classes.saved_media_passwords.deleted, 0);

        // After a move the removal is recorded in the new lane; the old lane's password counts from that day.
        await query(`DELETE FROM jellyfin_accounts WHERE customer_id=$1`, [moved]);
        assert.strictEqual((await retention.run()).classes.saved_media_passwords.deleted, 0);
        assert.strictEqual(await password(moved), 'old-secret');
        const later = new Date(Date.now() + 91 * 86400000);
        const run = await recovery.forgetExpiredPasswords({ cutoff: new Date(later.getTime() - 90 * 86400000), limit: 1 });
        assert.strictEqual(run, 1, 'a batch never exceeds its limit');
        await recovery.forgetExpiredPasswords({ cutoff: new Date(later.getTime() - 90 * 86400000) });
        assert.strictEqual(await password(moved), null);

        // The password was forgotten while the account was being created with it.
        const midway = await person('midway', { removedDays: 200 });
        const read = await recovery.recoveryForCreation(midway, { id: server }, 'primary');
        assert.strictEqual((await retention.run()).classes.saved_media_passwords.deleted, 1);
        assert.strictEqual(await recovery.markRestored(midway, await account(midway, 'primary'), { ...read, passwordUsed: true }), true);
        assert.strictEqual(await password(midway), 'old-secret', 'the account and its saved password stay in step');
    } finally {
        await query('DELETE FROM jellyfin_accounts WHERE server_id=$1', [server]);
        await query('DELETE FROM customers WHERE id=ANY($1::uuid[])', [customers]);
        await query('DELETE FROM jellyfin_servers WHERE id=$1', [server]);
    }
}

async function oldBackups() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'captainfin-retention-'));
    const previous = process.env.BACKUP_DIR;
    process.env.BACKUP_DIR = dir;
    try {
        const { applyRetention } = require('./backup-worker');
        fs.mkdirSync(path.join(dir, 'predeploy'));
        const add = (folder, name, days) => {
            const file = path.join(dir, folder, name);
            fs.writeFileSync(file, 'x');
            const when = new Date(Date.now() - days * 86400000);
            fs.utimesSync(file, when, when);
        };
        for (const folder of ['', 'predeploy']) for (const days of [1, 40, 50, 60]) add(folder, `captainfin-${folder || 'daily'}-${days}.pgdump.enc`, days);
        add('predeploy', 'my-own-copy.pgdump.enc', 400);
        assert.deepStrictEqual(await applyRetention({ retentionDays: 30, minimumCopies: 2 }), { deleted: 4 });
        assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['captainfin-daily-1.pgdump.enc', 'captainfin-daily-40.pgdump.enc', 'predeploy']);
        assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'predeploy')).sort(), ['captainfin-predeploy-1.pgdump.enc', 'captainfin-predeploy-40.pgdump.enc', 'my-own-copy.pgdump.enc'], 'each folder keeps its newest copies, and files this app did not write are left alone');
    } finally {
        if (previous === undefined) delete process.env.BACKUP_DIR; else process.env.BACKUP_DIR = previous;
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

async function watchdogMessage() {
    const { report } = require('./watchdog-alert');
    const dispatcher = require('../src/integrations/notification-dispatch');
    const preference = await dispatcher.preference('operations.watchdog');
    assert.strictEqual(preference.event_scope, 'admin', 'only the owner is told, never customers');
    assert(preference.email_enabled && preference.telegram_enabled && preference.discord_enabled);
    assert(require('../src/integrations/notification-admin-policy').defaultEnabled('operations.watchdog'), 'on unless switched off');
    const sent = [];
    const dispatch = async message => { sent.push(message); return { errors: [] }; };
    assert.strictEqual(await report('\n \n', { dispatch }), null);
    await report('2026-12-25T10:00 UTC: The website is down.\n2026-12-25T10:05 UTC: The website is working normally again.\n', { dispatch });
    assert.strictEqual(sent.length, 1, 'one message for everything that was waiting');
    assert.strictEqual(sent[0].eventType, 'operations.watchdog');
    assert.strictEqual(sent[0].subject, 'The website is down. The website is working normally again.');
    assert(sent[0].text.includes('10:00 UTC') && sent[0].text.includes('10:05 UTC'));
    await assert.rejects(report('x', { dispatch: async () => ({ errors: ['email: refused'] }) }), /refused/, 'a message that was not queued must be kept for another try');
}

function hiddenErrors() {
    const { soft, report } = require('../src/platform/soft-failure');
    const warn = console.warn, lines = [];
    console.warn = line => lines.push(line);
    try {
        assert.deepStrictEqual(soft('the test list', () => [])(new Error('no such table')), []);
        assert.strictEqual(soft('the test note')(new Error('refused')), undefined);
        report('the test list', new Error('again'));
        assert.deepStrictEqual(lines, ['the test list failed, carrying on: no such table', 'the test note failed, carrying on: refused'], 'each reason is logged, repeats are not');
        report('the test list', new Error('still'), Date.now() + 61000);
        assert.strictEqual(lines[2], 'the test list failed, carrying on: still (and 1 more since)');
        report('the test key', new Error('GET https://x.invalid/a?api_key=abc123&b=1 failed'));
        assert.strictEqual(lines[3], 'the test key failed, carrying on: GET https://x.invalid/a?api_key=…&b=1 failed', 'keys never reach the log');
        report('the test lines', new Error('first\r\n forged entry'));
        assert.strictEqual(lines[4], 'the test lines failed, carrying on: first forged entry', 'one failure is one line');
    } finally { console.warn = warn; }
}

async function safetySuggestions() {
    const suggestions = require('../src/platform/setup-suggestions');
    const attention = require('../src/platform/attention');
    const runtimeSettings = require('../src/platform/runtime-settings');
    process.env.REQUIRE_ADMIN_2FA = 'false';
    const keys = async env => (await suggestions.list(env)).map(row => row.key).sort();
    const settingsBefore = (await query(`SELECT setting_value FROM platform_settings WHERE setting_key='platform'`)).rows[0]?.setting_value;
    const customer = (await query(`INSERT INTO customers(display_name) VALUES($1) RETURNING id`, [unique('suggest')])).rows[0].id;
    const oneStep = (await query(`SELECT id FROM app_users WHERE role='admin' AND totp_enabled=FALSE`)).rows.map(row => row.id);
    const admin = (await query(`INSERT INTO app_users(username,password_hash,role,active) VALUES($1,'x','admin',TRUE) RETURNING id`, [unique('admin')])).rows[0].id;
    try {
        assert.deepStrictEqual(await keys({}), ['admin-two-step', 'offsite-backups']);
        assert.deepStrictEqual(await keys({ BACKUP_OFFSITE_ENABLED: 'true' }), ['admin-two-step']);
        await query(`INSERT INTO stream_policy_events(customer_id,mode,decision,reason) VALUES($1,'observe','would_stop','test')`, [customer]);
        assert((await keys({})).includes('stream-limits'), 'limits are mentioned once customers have really gone over them');
        await query(`UPDATE app_users SET totp_enabled=TRUE WHERE role='admin'`);
        assert(!(await keys({})).includes('admin-two-step'), 'nothing to suggest once every admin uses two-step sign-in');
        await query(`UPDATE app_users SET totp_enabled=FALSE WHERE id=$1`, [admin]);
        const shown = (await attention.list()).filter(row => row.key.startsWith('suggestion:'));
        assert(shown.length >= 2 && shown.every(row => row.severity === 'info' && row.href.startsWith('/admin/')));
        const table = require('../src/platform/admin-attention').table({ session: {} }, shown, { rows: [] }, false);
        assert(table.includes('Acknowledge it to leave things as they are') && !table.includes('issue since'), 'a suggestion says how to dismiss it');
        await attention.setState('suggestion:admin-two-step', { status: 'acknowledged' });
        assert(!(await attention.list()).some(row => row.key === 'suggestion:admin-two-step'), 'acknowledging a suggestion settles it');
        await query(`INSERT INTO platform_settings(setting_key,setting_value) VALUES('platform','{"requireAdminTwoFactor":true}') ON CONFLICT(setting_key) DO UPDATE SET setting_value=platform_settings.setting_value||EXCLUDED.setting_value`);
        await runtimeSettings.reload();
        assert(!(await keys({})).includes('admin-two-step'), 'nothing to suggest once it is compulsory');
    } finally {
        if (settingsBefore) await query(`UPDATE platform_settings SET setting_value=$1 WHERE setting_key='platform'`, [settingsBefore]);
        else await query(`DELETE FROM platform_settings WHERE setting_key='platform'`);
        await runtimeSettings.reload();
        await query('DELETE FROM stream_policy_events WHERE customer_id=$1', [customer]);
        await query('DELETE FROM customers WHERE id=$1', [customer]);
        await query('DELETE FROM app_users WHERE id=$1', [admin]);
        await query('UPDATE app_users SET totp_enabled=FALSE WHERE id=ANY($1::uuid[])', [oneStep]);
    }
}

runDbSmoke('reliability DB smoke', async () => {
    hiddenErrors();
    await attentionPage();
    await mediaServers();
    await watchHistory();
    await savedMediaPasswords();
    await oldBackups();
    await watchdogMessage();
    await safetySuggestions();
});
