'use strict';

const assert = require('assert');
const crypto = require('crypto');
const { query, getPool } = require('../src/db');
const policy = require('../src/payments/past-due-review-policy');
const billing = require('../src/payments/billing-control');
const adminBilling = require('../src/platform/admin-billing');
const adminOrders = require('../src/platform/admin-orders');
const adminCommerce = require('../src/platform/admin-commerce');
const adminEvents = require('../src/platform/admin-events');
const controlCenter = require('../src/platform/admin-dashboard-control-center');

const suffix = crypto.randomBytes(8).toString('hex');
const created = [];
const plans = [];
// Sorts seeded rows to the front of the bounded Orders queue even when earlier smokes left rows behind.
const OLD_SORT_KEY = '1990-01-01T00:00:00Z';

// Each case starts as a recent Stripe retry (deferred) and changes one fact.
const CASES = [
    { name: 'recent retry', deferred: true },
    { name: 'two recent incidents', incidents: [5, 2], deferred: true },
    { name: 'unmapped incident', unmapped: true, deferred: true },
    { name: 'incident older than the window', incidents: [22] },
    { name: 'no incident', incidents: [] },
    { name: 'resolved incident only', incidentStatus: 'resolved' },
    { name: 'sync error', lastError: 'provider sync failed' },
    { name: 'invalid reference', providerId: id => ` ${id}`, legacyIdentity: true },
    { name: 'renewal stopped', cancelAtPeriodEnd: true, flagged: false },
    { name: 'no hold', holdDays: null },
    { name: 'released hold', released: true },
    { name: 'hold for another subscription', sourceKey: () => 'stripe:sub_other' },
    { name: 'hold older than the window', holdDays: 30 },
    { name: 'retries exhausted', remoteStatus: 'unpaid' },
    { name: 'incomplete first invoice', remoteStatus: 'incomplete' },
    { name: 'never synced status', remoteStatus: null },
    { name: 'no sync row', noSync: true },
    { name: 'two open incidents', incidents: [25, 2] },
    { name: 'permanent access', permanent: true },
    { name: 'paypal active', source: 'paypal', remoteStatus: 'ACTIVE' },
    { name: 'paypal past due', source: 'paypal' }
];

const INSERT_SUBSCRIPTION = `
    INSERT INTO subscriptions(customer_id,plan_id,status,source,billing_mode,starts_at,current_period_end,provider_subscription_id,cancel_at_period_end,updated_at)
    VALUES($1,$2,'past_due',$3,'subscription',NOW()-INTERVAL '40 days',NOW()+INTERVAL '21 days',$4,$5,
        CASE WHEN $6::boolean THEN $7::timestamptz ELSE NOW()+INTERVAL '1 day' END)
    RETURNING id
`;

// The identity guard rejects new malformed recurring references. Reproduce a historical one the same way
// provider-operation-recovery-db-smoke does: disable only that trigger inside one transaction.
async function insertLegacyIdentity(values) {
    const client = await getPool().connect();
    try {
        await client.query('BEGIN');
        await client.query('ALTER TABLE subscriptions DISABLE TRIGGER subscriptions_provider_identity_guard');
        const inserted = await client.query(INSERT_SUBSCRIPTION, values);
        await client.query('ALTER TABLE subscriptions ENABLE TRIGGER subscriptions_provider_identity_guard');
        await client.query('COMMIT');
        return inserted;
    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally {
        client.release();
    }
}

async function seed(planId, definition, index) {
    const source = definition.source || 'stripe';
    const baseId = source === 'stripe' ? `sub_review_${index}_${suffix}` : `I-REVIEW-${index}-${suffix}`;
    const providerId = definition.providerId ? definition.providerId(baseId) : baseId;
    const customerId = (await query(`INSERT INTO customers(display_name,email) VALUES($1,$2) RETURNING id`, [`Review ${definition.name}`, `review-${index}-${suffix}@example.test`])).rows[0].id;
    const record = { customerId, providerId, subscriptionId: null };
    created.push(record);
    const values = [customerId, planId, source, providerId, Boolean(definition.cancelAtPeriodEnd), Boolean(definition.noSync), OLD_SORT_KEY];
    const inserted = definition.legacyIdentity ? await insertLegacyIdentity(values) : await query(INSERT_SUBSCRIPTION, values);
    const subscriptionId = record.subscriptionId = inserted.rows[0].id;
    if (!definition.noSync) {
        await query(`
            INSERT INTO subscription_provider_sync(subscription_id,provider,remote_status,last_success_at,last_error,next_attempt_at)
            VALUES($1,$2,$3,NOW(),$4,$5::timestamptz)
        `, [subscriptionId, source, definition.remoteStatus === undefined ? 'past_due' : definition.remoteStatus, definition.lastError || null, OLD_SORT_KEY]);
    }
    const holdDays = definition.holdDays === undefined ? 5 : definition.holdDays;
    if (holdDays !== null) {
        await query(`
            INSERT INTO customer_access_holds(customer_id,hold_type,source_key,reason,created_at,released_at)
            VALUES($1,'payment_delinquency',$2,'review policy smoke',NOW()-($3::int*INTERVAL '1 day'),CASE WHEN $4::boolean THEN NOW() ELSE NULL END)
        `, [customerId, definition.sourceKey ? definition.sourceKey() : `${source}:${providerId}`, holdDays, Boolean(definition.released)]);
    }
    const incidentIds = [];
    for (const [position, days] of (definition.incidents || [5]).entries()) {
        const caseId = `in_review_${index}_${position}_${suffix}`;
        incidentIds.push((await query(`
            INSERT INTO payment_incidents(provider,provider_event_id,provider_case_id,incident_type,incident_status,scope,customer_id,provider_subscription_id,created_at)
            VALUES($1,$2,$3,'failed_renewal',$4,$5,$6,$7,NOW()-($8::int*INTERVAL '1 day'))
            RETURNING id
        `, [source, `evt_${caseId}`, caseId, definition.incidentStatus || 'open', definition.unmapped ? 'unresolved' : 'direct', definition.unmapped ? null : customerId, providerId, days])).rows[0].id);
    }
    if (definition.permanent) {
        await query(`INSERT INTO customer_entitlement_overrides(customer_id,subscription_id,permanent_access,reason) VALUES($1,$2,TRUE,'review policy smoke')`, [customerId, subscriptionId]);
    }
    const deferred = Boolean(definition.deferred);
    return { ...definition, subscriptionId, incidentIds, deferred, retrying: deferred && !definition.unmapped, flagged: definition.flagged === undefined ? !deferred : definition.flagged };
}

// Every step is attempted even if an earlier one fails, so a failed run leaves as little behind as possible.
async function cleanup() {
    const step = async (text, params) => {
        try { await query(text, params); }
        catch (error) { process.exitCode = 1; console.error('past-due review policy cleanup failed:', error.message); }
    };
    for (const { customerId, providerId, subscriptionId } of created) {
        await step(`DELETE FROM customer_entitlement_overrides WHERE customer_id=$1`, [customerId]);
        await step(`DELETE FROM payment_incidents WHERE provider_subscription_id=$1`, [providerId]);
        await step(`DELETE FROM customer_access_holds WHERE customer_id=$1`, [customerId]);
        if (subscriptionId) {
            await step(`DELETE FROM subscription_provider_sync WHERE subscription_id=$1`, [subscriptionId]);
            await step(`UPDATE subscriptions SET status='cancelled',updated_at=NOW() WHERE id=$1`, [subscriptionId]);
        }
        await step(`DELETE FROM customer_provisioning_state WHERE customer_id=$1`, [customerId]);
    }
    for (const planId of plans) await step(`UPDATE plans SET active=FALSE,visible=FALSE WHERE id=$1`, [planId]);
}

async function run() {
    const planId = (await query(`
        INSERT INTO plans(code,name,audience,billing_interval,duration_days,price_minor,currency,streams,server_class,active,visible)
        VALUES($1,'Past Due Review Test','direct','month',30,600,'USD',3,'premium',TRUE,TRUE) RETURNING id
    `, [`past-due-review-${suffix}`])).rows[0].id;
    plans.push(planId);
    const before = await controlCenter.billingSnapshot();
    const cases = [];
    for (const [index, definition] of CASES.entries()) cases.push(await seed(planId, definition, index));
    const subscriptionIds = cases.map(item => item.subscriptionId);

    const after = await controlCenter.billingSnapshot();
    assert.strictEqual(after.pastDue - before.pastDue, cases.filter(item => item.flagged).length, 'dashboard must count each flagged subscription once');
    assert.strictEqual(after.needsReview, true);

    // The shared predicates, evaluated for exactly the seeded rows (no list limits involved).
    const decisions = new Map((await query(`
        SELECT s.id,${policy.reviewDeferredSql()} AS deferred,${policy.pastDueNeedsReviewSql()} AS needs_review
          FROM subscriptions s LEFT JOIN subscription_provider_sync ps ON ps.subscription_id=s.id
         WHERE s.id=ANY($1::uuid[])
    `, [subscriptionIds])).rows.map(row => [String(row.id), row]));
    const retrying = new Map((await query(`
        SELECT inc.id,${policy.retryingIncidentSql({ incident: 'inc' })} AS retrying
          FROM payment_incidents inc WHERE inc.id=ANY($1::uuid[])
    `, [cases.flatMap(item => item.incidentIds)])).rows.map(row => [String(row.id), row.retrying]));
    assert.strictEqual(decisions.size, cases.length);

    const data = await billing.dashboardData();
    const problemIds = adminBilling.recurringProblems(data).map(row => String(row.id));
    assert(cases.filter(item => item.flagged).length <= 25, 'the Orders queue is bounded to 25 rows; split the flagged cases if more are added');
    const orderIds = (await adminOrders.paymentIssues()).map(row => String(row.subscription_id));
    for (const item of cases) {
        const id = String(item.subscriptionId);
        assert.strictEqual(decisions.get(id).deferred, item.deferred, `${item.name}: deferred`);
        assert.strictEqual(decisions.get(id).needs_review, !item.deferred && !item.cancelAtPeriodEnd, `${item.name}: past-due predicate`);
        for (const incidentId of item.incidentIds) {
            assert.strictEqual(retrying.get(String(incidentId)), item.retrying, `${item.name}: retrying incident`);
        }
        assert.strictEqual(orderIds.filter(value => value === id).length, item.flagged ? 1 : 0, `${item.name}: orders queue`);
        const listed = data.subscriptions.filter(row => String(row.id) === id);
        // The Billing list is bounded to 500 rows; a row may only be missing when that bound is actually hit.
        if (!listed.length) {
            assert(data.subscriptions.length >= 500, `${item.name}: billing list must contain the subscription`);
            continue;
        }
        assert.strictEqual(listed.length, 1, `${item.name}: billing list must contain the subscription once`);
        assert.strictEqual(listed[0].past_due_review_deferred, item.deferred, `${item.name}: billing list flag`);
        assert.strictEqual(problemIds.filter(value => value === id).length, item.flagged ? 1 : 0, `${item.name}: billing problems`);
        if (item.deferred) {
            const ageDays = (Date.now() - new Date(listed[0].past_due_since).getTime()) / 86400000;
            assert(ageDays > 4.9 && ageDays < 5.1, `${item.name}: past due since`);
        }
    }

    // Run the real Commerce and audit queries; both lists are bounded, so only check rows that are returned.
    const expected = new Map(cases.flatMap(item => item.incidentIds.map(id => [String(id), item.retrying])));
    for (const row of (await adminCommerce.commerceData()).paymentIncidents) {
        if (expected.has(String(row.id))) assert.strictEqual(row.provider_retrying, expected.get(String(row.id)), 'commerce retrying flag');
    }
    assert((await adminEvents.timeline({ limit: 500 })).length > 0);
}

(async () => {
    try { await run(); }
    finally { await cleanup(); }
    if (!process.exitCode) console.log('past-due review policy database smoke: ok');
})().catch(error => {
    console.error(error);
    process.exitCode = 1;
}).finally(() => getPool().end());
