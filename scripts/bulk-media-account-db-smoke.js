'use strict';

// Two actions an administrator can run on many customers at once: deleting Jellyfin sign-ins must leave the other services alone,
// and a server move that could not start must not block every later move for that customer.
require('dotenv').config();
const assert = require('assert');
const { runDbSmoke, unique, fixtureCustomer, fixturePlan, fixtureSubscription } = require('./test-fixture');
const { query } = require('../src/db');
const { encryptWithEnv } = require('../src/security/purpose-crypto');
const registry = require('../src/jellyfin/registry');
const bulkWorker = require('../src/jellyfin/bulk-worker');
const reconciliationLock = require('../src/jellyfin/reconciliation-lock');

const handlers = {}, removed = [];
bulkWorker.registerHandler = (type, handler) => { handlers[type] = handler; };
registry.request = async (_server, path, options = {}) => {
    if (options.method === 'DELETE') { removed.push(decodeURIComponent(path.split('/').pop())); return null; }
    if (path.startsWith('/Library/')) return [{ Id: 'lib', ItemId: 'lib', Name: 'Movies' }];
    return path === '/Users' ? [] : {};
};
require('../src/customers/operator-bulk-operations');
const migration = require('../src/jellyfin/server-migration');

async function server(type) {
    return (await query(`INSERT INTO jellyfin_servers(name,slug,server_class,media_server_type,base_url,public_url,api_key_encrypted,enabled,priority,max_users,health_status,allow_new_users,trial_enabled,paid_enabled)
        VALUES($1,$1,'premium',$2,'https://bulk.invalid','https://bulk.invalid',$3,TRUE,100,100,'healthy',TRUE,TRUE,TRUE) RETURNING id`,
    [unique('bulk'), type, encryptWithEnv('test-key', 'JELLYFIN_ENCRYPTION_KEY', 'jf1')])).rows[0].id;
}
async function account(customerId, serverId, name, purpose = 'jellyfin', primary = true) {
    return (await query(`INSERT INTO jellyfin_accounts(customer_id,server_id,jellyfin_user_id,jellyfin_username,account_purpose,is_primary) VALUES($1,$2,$3,$3,$4,$5) RETURNING id`,
        [customerId, serverId, name, purpose, primary])).rows[0].id;
}
async function item(type, customerId, params) {
    const admin = (await query(`INSERT INTO app_users(username,password_hash,role,active) VALUES($1,'test-hash','admin',TRUE) RETURNING id`, [unique('admin')])).rows[0].id;
    const job = (await query('INSERT INTO background_jobs(job_type,created_by) VALUES($1,$2) RETURNING id', [type, admin])).rows[0].id;
    return { id: job, job_id: job, customer_id: customerId, params };
}
const moves = async customerId => (await query('SELECT status,failure_stage FROM customer_server_migrations WHERE customer_id=$1 ORDER BY requested_at', [customerId])).rows;

runDbSmoke('bulk media accounts', async () => {
    const [home, target, emby] = [await server('jellyfin'), await server('jellyfin'), await server('emby')];

    const viewer = (await fixtureCustomer({ query })).id;
    await account(viewer, home, 'jf-user');
    await account(viewer, emby, 'emby-user', 'jellyfin', false);
    await account(viewer, target, 'stremio-user', 'stremio_internal', false);
    await handlers.jellyfin_delete(await item('jellyfin_delete', viewer, { reason: 'test' }));
    assert.deepStrictEqual(removed, ['jf-user'], 'only the Jellyfin sign-in may be deleted from a media server');
    assert.deepStrictEqual((await query('SELECT jellyfin_username FROM jellyfin_accounts WHERE customer_id=$1 ORDER BY 1', [viewer])).rows.map(row => row.jellyfin_username), ['emby-user', 'stremio-user']);

    const mover = (await fixtureCustomer({ query })).id, plan = await fixturePlan({ query }, { serverClass: 'premium' });
    await fixtureSubscription({ query }, { customerId: mover, planId: plan.id });
    for (const id of [home, target]) await query('INSERT INTO plan_server_eligibility(plan_id,server_id,weight) VALUES($1,$2,100)', [plan.id, id]);
    const source = await account(mover, home, 'mover');
    const work = await item('migrate_server', mover, { serverId: target }), realLock = reconciliationLock.withCustomerReconciliationLock;
    reconciliationLock.withCustomerReconciliationLock = async () => { throw new Error('Customer is busy'); };
    try {
        for (let attempt = 1; attempt <= 2; attempt += 1) await assert.rejects(handlers.migrate_server(work), /Customer is busy/, 'a retry must meet the real reason, not a move left open by the first try');
    } finally { reconciliationLock.withCustomerReconciliationLock = realLock; }
    assert.deepStrictEqual(await moves(mover), Array(2).fill({ status: 'failed', failure_stage: 'never_started' }));

    // A move requested just before the app stopped: continued by its own retry, and released if nobody comes back for it.
    const open = (minutes, id = null) => id
        ? query('UPDATE customer_server_migrations SET updated_at=NOW()-make_interval(mins=>$2) WHERE id=$1', [id, minutes])
        : query(`INSERT INTO customer_server_migrations(customer_id,source_account_id,source_server_id,target_server_id,status,detail) VALUES($1,$2,$3,$4,'pending','{}') RETURNING id`, [mover, source, home, target]);
    const pending = (await open(0)).rows[0].id;
    await migration.recoverStaleMigrations(mover);
    assert.strictEqual((await moves(mover)).at(-1).status, 'pending', 'a move that was only just requested is left alone');
    await open(60, pending);
    await migration.recoverStaleMigrations(mover);
    assert.deepStrictEqual((await moves(mover)).at(-1), { status: 'failed', failure_stage: 'never_started' });
    const resumed = (await open(0)).rows[0].id, ran = [], realExecute = migration.executeMigration;
    migration.executeMigration = async id => { ran.push(id); return { status: 'succeeded' }; };
    try { await handlers.migrate_server(work); } finally { migration.executeMigration = realExecute; }
    assert.deepStrictEqual(ran, [resumed]);

    await query("UPDATE customer_server_migrations SET status='succeeded' WHERE id=$1", [resumed]);
    await query('UPDATE jellyfin_accounts SET server_id=$2 WHERE id=$1', [source, target]);
    assert.strictEqual((await handlers.migrate_server(work)).alreadyThere, true, 'a customer who already moved is a success, not an error');
    await query('UPDATE jellyfin_accounts SET server_id=$2 WHERE id=$1', [source, home]);
    migration.executeMigration = async () => ({ status: 'succeeded' });
    try { assert.strictEqual((await handlers.migrate_server(work)).alreadyThere, undefined, 'a customer who moved back can be moved again'); } finally { migration.executeMigration = realExecute; }
});
