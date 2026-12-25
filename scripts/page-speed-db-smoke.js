'use strict';

// The busiest admin and customer pages must ask the database for each thing once and find rows without reading whole tables,
// and the quicker questions must still give the right answers.
require('dotenv').config();
// What the web service runs with.
process.env.DB_POOL_SIZE = '20';
process.env.DB_POOL_MAX_WAITING = '5';
const assert = require('assert');
const { runDbSmoke, unique, fixtureCustomer, fixturePlan, fixtureSubscription } = require('./test-fixture');
const db = require('../src/db');
const { query } = db;
const variantCapacity = require('../src/payments/access-variant-capacity');
const { customerOverview } = require('../src/platform/admin-customers-list');
const { growthMovement } = require('../src/platform/admin-dashboard-growth-data');
const { customer360 } = require('../src/platform/customer-360');

const DAY = 86400000, ago = days => new Date(Date.now() - days * DAY);

async function capacityIsCountedOnce() {
    const asked = [];
    const usage = async (id, _db, options) => { asked.push(options || null); return { soldOut: false, remaining: 5, label: 'Available', kind: 'available' }; };
    const variants = kind => [1, 2, 3].map(n => ({ variant_kind: kind, access_quantity: n, quantity: n }));
    const streams = await variantCapacity.decoratePlan({ id: 'plan', service_type: 'jellyfin', streams: 2, access_variants: variants('streams') }, { usage });
    assert.deepStrictEqual(asked, [null], 'every choice of streams takes one place, so the plan is counted once');
    assert(streams.access_variants.every(variant => variant.capacity === streams.base_capacity));
    asked.length = 0;
    await variantCapacity.decoratePlan({ id: 'plan', service_type: 'stremio', stremio_household_network_limit: 1, access_variants: variants('households') }, { usage });
    assert.deepStrictEqual(asked, [null, { households: 1 }, { households: 2 }, { households: 3 }], 'a choice of households is counted for its own size');
}

async function usersOverviewIsRight() {
    const before = (await customerOverview()).summary;
    const paid = await fixturePlan({ query }, { serverClass: 'premium' });
    const free = (await query('SELECT id FROM plans WHERE is_free_tier=TRUE')).rows[0] || await fixturePlan({ query }, { serverClass: 'free', priceMinor: 0 });
    const server = (await query(`INSERT INTO jellyfin_servers(name,slug,server_class,base_url,public_url,api_key_encrypted,enabled) VALUES($1,$1,'premium','https://speed.invalid','https://speed.invalid','x',TRUE) RETURNING id`, [unique('speed')])).rows[0].id;
    const person = async ({ plan = null, status = 'active', account = true, provisioning = plan ? 'healthy' : null, policy = null, active = null } = {}) => {
        const { id } = await fixtureCustomer({ query });
        if (plan) await fixtureSubscription({ query }, { customerId: id, planId: plan.id, status });
        const media = account ? (await query(`INSERT INTO jellyfin_accounts(customer_id,server_id,jellyfin_user_id,jellyfin_username,is_primary) VALUES($1,$2,$3,$3,TRUE) RETURNING id`, [id, server, unique('user')])).rows[0].id : null;
        if (provisioning) await query('INSERT INTO customer_provisioning_state(customer_id,status) VALUES($1,$2) ON CONFLICT(customer_id) DO UPDATE SET status=EXCLUDED.status', [id, provisioning]);
        if (policy) await query('INSERT INTO jellyfin_policy_reconciliation(jellyfin_account_id,customer_id,status) VALUES($1,$2,$3) ON CONFLICT(jellyfin_account_id) DO UPDATE SET status=EXCLUDED.status', [media, id, policy]);
        if (active !== null) {
            const user = (await query(`INSERT INTO app_users(username,password_hash,role,active) VALUES($1,'test-hash','customer',$2) RETURNING id`, [unique('login'), active])).rows[0].id;
            await query('UPDATE customers SET user_id=$2 WHERE id=$1', [id, user]);
        }
        return id;
    };
    await person({ plan: paid });                                              // fine
    await person({ plan: paid, status: 'past_due' });                          // attention: payment late
    await person({ plan: paid, account: false });                              // attention: paid without an account
    await person({ plan: paid, account: false, provisioning: 'pending' });     // being set up
    await person({ plan: free, account: false });                              // a free place without an account is not a problem
    await person({ plan: paid, policy: 'failed' });                            // attention: settings could not be applied
    await person({ plan: paid, policy: 'successful' });                           // fine
    await person();                                                            // attention: account left without access
    await person({ account: false });                                          // no plan at all
    await person({ plan: paid, status: 'past_due', active: false });           // sign-in turned off, so nothing to do
    const after = (await customerOverview()).summary;
    const added = Object.fromEntries(Object.keys(after).map(key => [key, after[key] - before[key]]));
    assert.deepStrictEqual(added, { total: 10, new_30d: 10, active_30d: 0, active_access: 8, ready_access: 5, missing_jellyfin: 3,
        provisioning_pending: 1, attention: 4, trials: 0, free: 1, paid: 7, no_plan: 2 });
}

async function growthIsRight() {
    const range = { start: ago(30), end: new Date(), grain: 'day', bucket: 'day' };
    const sums = async () => {
        const { rows, current } = await growthMovement(range), sum = key => rows.reduce((total, row) => total + Number(row[key]), 0);
        return { joined: sum('new_customers'), returned: sum('reactivations'), left: sum('churned'), openingLeft: sum('opening_churned'), current };
    };
    const before = await sums(), plan = await fixturePlan({ query }, { serverClass: 'premium', priceMinor: 900 });
    const person = async (...periods) => {
        const { id } = await fixtureCustomer({ query });
        for (const [from, to] of periods) await query(`INSERT INTO subscriptions(customer_id,plan_id,status,source,starts_at,current_period_end,service_type_snapshot,billing_mode) VALUES($1,$2,'expired','manual',$3,$4,'jellyfin','manual')`, [id, plan.id, ago(from), ago(to)]);
    };
    await person([10.5, 5.5]);                 // joined and left again
    await person([60, 20.5], [12.5, 3.5]);     // left, came back, left
    await person([50, 15.5], [16.5, 8.5]);     // renewed before the first period ended: one departure, not two
    await person([90, 40]);                    // over before this period began
    const after = await sums();
    assert.deepStrictEqual(Object.fromEntries(Object.keys(after).map(key => [key, after[key] - before[key]])),
        { joined: 1, returned: 1, left: 4, openingLeft: 4, current: 0 });
}

// Runs the page, takes the question it really asked, and has PostgreSQL say how it would find the rows.
async function planFor(run, pattern) {
    const { Client } = require('pg'), original = Client.prototype.query;
    let found = null;
    Client.prototype.query = function capture(config, values, ...rest) {
        const text = typeof config === 'string' ? config : config?.text;
        if (pattern.test(String(text))) found = { text, values: Array.isArray(values) ? values : config?.values };
        return original.call(this, config, values, ...rest);
    };
    try { await run(); } finally { Client.prototype.query = original; }
    assert(found, 'the page no longer asks the question this test is about');
    return explain(found.text, found.values);
}
async function explain(text, values) {
    const client = await db.getPool().connect();
    try {
        await client.query('BEGIN');
        // Leaves only the way of searching that shows which columns an index is really used for.
        await client.query('SET LOCAL enable_seqscan=off');
        await client.query('SET LOCAL enable_indexscan=off');
        await client.query('SET LOCAL enable_indexonlyscan=off');
        return (await client.query('EXPLAIN ' + text, values)).rows.map(row => row['QUERY PLAN']).join('\n');
    } finally { await client.query('ROLLBACK'); client.release(); }
}

// A page is refused nothing because of its own size, leaves connections for other visitors, and never waits for itself.
async function pagesShareConnections() {
    const page = run => new Promise((resolve, reject) => db.shareConnections(null, null, () => run().then(resolve, reject)));
    const ask = (count, text = 'SELECT pg_sleep(0.002)') => Promise.allSettled(Array.from({ length: count }, () => query(text)));
    const refused = results => results.filter(result => result.status === 'rejected').length;
    let busiest = 0;
    const watch = setInterval(() => { const { total, idle } = db.poolStats(db.getPool()); busiest = Math.max(busiest, total - idle); }, 1);
    try {
        assert.strictEqual(refused(await page(() => ask(120))), 0, 'one large page must get all of its answers');
        assert(busiest > 1 && busiest <= 6, `one page must leave connections for others, it used ${busiest}`);
        const crowd = await Promise.all(Array.from({ length: 15 }, () => page(() => ask(40))));
        assert.strictEqual(refused(crowd.flat()), 0, 'fifteen large pages opened in the same instant must all get their answers');
        const large = async () => (await Promise.all([ask(60), new Promise(resolve => setImmediate(resolve)).then(() => ask(60))])).flat();
        assert(refused(await large()) > 0, 'without its share a page this size is refused some of its answers');
        assert.strictEqual(refused(await page(large)), 0, 'with its share the same page is refused nothing');
    } finally { clearInterval(watch); }
    assert.strictEqual(refused(await page(() => ask(30, 'SELECT 1/0'))), 30, 'a failed question must not hold up the next one');
    // The transaction holds what the page's other questions need, and asks one more before it lets go.
    const LOCK = 'SELECT pg_advisory_xact_lock(774201)';
    const finished = await page(async () => {
        let locked;
        const holding = new Promise(resolve => { locked = resolve; });
        const work = db.transaction(async client => { await client.query(LOCK); locked(); await new Promise(resolve => setTimeout(resolve, 50)); await query('SELECT 1'); });
        await holding;
        const others = ask(8, LOCK);
        const inTime = await Promise.race([work.then(() => true), new Promise(resolve => setTimeout(resolve, 3000, false))]);
        return inTime && refused(await others) === 0;
    });
    assert.strictEqual(finished, true, 'a question asked during a transaction must not wait for the rest of the page');
}

runDbSmoke('page speed', async () => {
    await pagesShareConnections();
    assert.strictEqual((await query('SHOW jit')).rows[0].jit, 'off', 'PostgreSQL must not compile each page question before running it');
    await capacityIsCountedOnce();
    await usersOverviewIsRight();
    await growthIsRight();

    const { id } = await fixtureCustomer({ query }), plan = await fixturePlan({ query }, { serverClass: 'premium' });
    const subscription = await fixtureSubscription({ query }, { customerId: id, planId: plan.id });
    for (const [type, entity, action] of [['customer', id, 'speed.customer'], ['subscription', subscription.id, 'speed.subscription'], ['plan', id, 'speed.other']]) {
        await query('INSERT INTO audit_log(action,entity_type,entity_id) VALUES($1,$2,$3)', [action, type, entity]);
    }
    let page;
    const log = await planFor(async () => { page = await customer360(id); }, /FROM audit_log WHERE entity_type='customer'/);
    assert(/Index Cond: .*'subscription'.*entity_id = \(/.test(log), `a customer's page must go straight to their own entries in the admin log:\n${log}`);
    const actions = JSON.stringify(page);
    assert(actions.includes('speed.customer') && actions.includes('speed.subscription') && !actions.includes('speed.other'), 'the page shows the log of the customer and of their subscriptions');

    const missing = '00000000-0000-4000-8000-000000000000';
    assert(!/Seq Scan/.test(await explain('SELECT id FROM jellyfin_accounts WHERE customer_id=$1', [missing])), 'media accounts need a lookup by customer');
    assert(!/Seq Scan/.test(await explain('SELECT id FROM playback_history WHERE jellyfin_account_id=$1', [missing])), 'watch history needs a lookup by account');
});
