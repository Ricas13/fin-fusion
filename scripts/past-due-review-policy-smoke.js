'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

// Capture the SQL each admin surface really sends, without a database.
const statements = [];
let nextRows = () => [];
const dbPath = require.resolve('../src/db');
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: {
    query: async text => { statements.push(String(text)); return { rows: nextRows(String(text)), rowCount: 0 }; },
    transaction: async () => { throw new Error('The review policy surfaces must stay read-only.'); },
    getPool: () => ({ end: async () => {} })
} };

const policy = require('../src/payments/past-due-review-policy');
const billing = require('../src/payments/billing-control');
const adminBilling = require('../src/platform/admin-billing');
const adminOrders = require('../src/platform/admin-orders');
const controlCenter = require('../src/platform/admin-dashboard-control-center');
const adminCommerce = require('../src/platform/admin-commerce');
const adminEvents = require('../src/platform/admin-events');
const adminUi = require('../src/platform/admin-ui');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

(async () => {
    assert.strictEqual(policy.PAST_DUE_REVIEW_AFTER_DAYS, 21);
    assert(Object.isFrozen(policy) && Object.isFrozen(policy.DEFERRABLE_PROVIDER_STATUSES) && Object.isFrozen(policy.DEFERRABLE_PROVIDER_STATUSES.stripe));
    assert.deepStrictEqual(Object.keys(policy.DEFERRABLE_PROVIDER_STATUSES), ['stripe'], 'only Stripe retries may defer review; PayPal always stays flagged');

    const row = { recurring: true, billing_mode: 'subscription', source: 'stripe', provider_subscription_id: 'sub_valid', status: 'past_due', cancel_at_period_end: false, last_error: null };
    assert.strictEqual(policy.pastDueNeedsReview(row), true, 'a row without the deferred flag must stay flagged');
    for (const flag of [false, null, undefined, 'true', 't', 1]) {
        assert.strictEqual(policy.pastDueNeedsReview({ ...row, past_due_review_deferred: flag }), true, `only a boolean true may defer review (${String(flag)})`);
    }
    assert.strictEqual(policy.pastDueNeedsReview({ ...row, past_due_review_deferred: true }), false);
    assert.strictEqual(policy.pastDueNeedsReview({ ...row, cancel_at_period_end: true }), false, 'renewal already stopped is unchanged');
    assert.strictEqual(policy.pastDueNeedsReview({ ...row, status: 'active' }), false);

    const problems = changes => adminBilling.recurringProblems({ subscriptions: [{ ...row, ...changes }] }).length;
    assert.strictEqual(problems({}), 1);
    assert.strictEqual(problems({ past_due_review_deferred: true }), 0);
    assert.strictEqual(problems({ past_due_review_deferred: true, last_error: 'provider sync failed' }), 1, 'a sync error is flagged immediately');
    assert.strictEqual(problems({ past_due_review_deferred: true, provider_subscription_id: ' sub_valid' }), 1, 'an invalid provider reference is flagged immediately');
    assert.strictEqual(problems({ cancel_at_period_end: true }), 0);

    assert.strictEqual(policy.reviewFrom('2026-11-20T18:57:00Z').toISOString(), '2026-12-11T18:57:00.000Z');
    assert.strictEqual(policy.reviewFrom(null), null);
    assert.strictEqual(policy.reviewFrom('not a date'), null);

    const deferred = policy.reviewDeferredSql();
    assert(deferred.startsWith('COALESCE((') && deferred.endsWith('),FALSE)'), 'the deferred expression must never evaluate to NULL');
    for (const clause of [
        "s.status='past_due' AND COALESCE(s.cancel_at_period_end,FALSE)=FALSE",
        "NULLIF(BTRIM(ps.last_error),'') IS NULL",
        "(s.source='stripe' AND LOWER(BTRIM(COALESCE(ps.remote_status,''))) IN('past_due'))",
        "s.provider_subscription_id=BTRIM(s.provider_subscription_id)",
        "s.provider_subscription_id ~* '^sub_'",
        "h.hold_type='payment_delinquency' AND h.released_at IS NULL AND h.source_key=s.source||':'||s.provider_subscription_id AND h.created_at>NOW()-INTERVAL '21 days'",
        "AND EXISTS(SELECT 1 FROM payment_incidents pi",
        "pi.incident_type='failed_renewal' AND pi.incident_status='open' AND pi.created_at<=NOW()-INTERVAL '21 days'",
        "NOT EXISTS(SELECT 1 FROM payment_incidents pi",
        "o.permanent_access=TRUE AND o.revoked_at IS NULL"
    ]) assert(deferred.includes(clause), `deferred SQL must contain: ${clause}`);
    assert(!deferred.includes('updated_at') && !deferred.includes('current_period_end'), 'age must not come from fields that move on every sync or renewal');
    assert(!/\bJOIN\b/i.test(deferred), 'the rule must not multiply rows');
    const balanced = text => { let depth = 0; for (const char of text.replace(/'[^']*'/g, '')) { if (char === '(') depth += 1; if (char === ')') depth -= 1; assert(depth >= 0, 'unbalanced SQL'); } assert.strictEqual(depth, 0, 'unbalanced SQL'); };
    balanced(deferred);
    balanced(policy.pastDueNeedsReviewSql());
    balanced(policy.pastDueSinceSql());
    assert(policy.pastDueNeedsReviewSql({ sub: 'x', sync: 'y' }).includes('y.remote_status') && policy.pastDueNeedsReviewSql({ sub: 'x', sync: 'y' }).startsWith("(x.status='past_due'"));
    for (const bad of ['s;drop', 'S', '', '1s', "s'", null]) {
        assert.throws(() => policy.reviewDeferredSql({ sub: bad }), /alias/);
        assert.throws(() => policy.reviewDeferredSql({ sync: bad }), /alias/);
    }
    assert.throws(() => policy.pastDueSinceSql({ sub: 'bad alias' }), /alias/);
    assert(!/require\(/.test(read('src/payments/past-due-review-policy.js')), 'the policy module must stay dependency-free');

    nextRows = text => text.includes('FROM subscriptions s JOIN plans p')
        ? [{ ...row, id: '1', past_due_review_deferred: true }, { ...row, id: '2', past_due_review_deferred: false }]
        : [];
    statements.length = 0;
    const data = await billing.dashboardData();
    const listSql = statements.find(text => text.includes('AS past_due_review_deferred'));
    assert(listSql && listSql.includes(`${deferred} AS past_due_review_deferred`) && listSql.includes(`${policy.pastDueSinceSql()} AS past_due_since`));
    assert(listSql.includes(`OR ${policy.pastDueNeedsReviewSql()} OR`), 'billing list priority must use the shared rule');
    assert.strictEqual(data.stats.pastDue, 2, 'the raw past-due statistic is unchanged');
    assert.strictEqual(adminBilling.recurringProblems(data).length, 1);

    nextRows = () => [];
    statements.length = 0;
    await adminOrders.paymentIssues();
    assert.strictEqual(statements.length, 1);
    assert(statements[0].includes(`AND (ps.last_error IS NOT NULL OR ${policy.pastDueNeedsReviewSql({ sub: 's', sync: 'ps' })})`));
    balanced(statements[0]);

    nextRows = text => text.includes('WITH recurring AS') ? [{ past_due: 0 }] : [];
    statements.length = 0;
    const snapshot = await controlCenter.billingSnapshot();
    const snapshotSql = statements.find(text => text.includes('WITH recurring AS'));
    assert(snapshotSql.includes(`${deferred} AS review_deferred`));
    assert(snapshotSql.includes("WHERE status='past_due' AND COALESCE(cancel_at_period_end,FALSE)=FALSE AND NOT review_deferred) AS past_due,"));
    balanced(snapshotSql);
    assert.strictEqual(snapshot.pastDue, 0);

    assert.strictEqual(snapshot.needsReview, false, 'a provider retry on its own must not ask for review');
    assert(controlCenter.renderControlCenter({ commerce: snapshot }).includes('<span>Billing integrity</span><strong>Clear</strong>'));
    nextRows = text => text.includes('WITH recurring AS') ? [{ past_due: 1 }] : [];
    const flagged = await controlCenter.billingSnapshot();
    assert.strictEqual(flagged.needsReview, true);
    assert(controlCenter.renderControlCenter({ commerce: flagged }).includes('<span>Billing integrity</span><strong>Needs review</strong>'));

    const req = { session: {} };
    const shown = { ...row, id: '1', customer_id: 'c', plan_name: 'Plan', price_minor: 400, currency: 'USD', past_due_since: '2026-11-20T18:57:00Z' };
    const retrying = adminBilling.subscriptionRow(req, { ...shown, past_due_review_deferred: true });
    assert(retrying.includes('Provider retrying since 20 Nov 2026') && retrying.includes('review from 11 Dec 2026'));
    assert(!adminBilling.subscriptionRow(req, { ...shown, past_due_review_deferred: false }).includes('Provider retrying'));

    const retryingSql = policy.retryingIncidentSql();
    assert(retryingSql.startsWith('COALESCE((') && retryingSql.endsWith('),FALSE)'));
    for (const clause of [
        "inc.incident_type='failed_renewal' AND inc.incident_status='open' AND inc.resolved_at IS NULL AND inc.scope<>'unresolved'",
        's.source=inc.provider AND s.provider_subscription_id=inc.provider_subscription_id AND s.customer_id=inc.customer_id',
        's.superseded_by IS NULL',
        deferred
    ]) assert(retryingSql.includes(clause), `retrying incident SQL must contain: ${clause}`);
    balanced(retryingSql);
    assert.throws(() => policy.retryingIncidentSql({ incident: 'bad alias' }), /alias/);

    nextRows = text => {
        if (text.startsWith('SELECT inc.id FROM payment_incidents inc')) return [{ id: 'retry' }];
        if (text.includes('LEFT JOIN app_users au ON au.id=pi.assigned_to')) return [{ id: 'retry' }, { id: 'other' }];
        return [];
    };
    statements.length = 0;
    const commerceData = await adminCommerce.commerceData();
    const idsSql = statements.find(text => text.startsWith('SELECT inc.id FROM payment_incidents inc'));
    assert(idsSql && idsSql.includes(retryingSql));
    balanced(idsSql);
    assert.deepStrictEqual(commerceData.paymentIncidents.map(item => [item.id, item.provider_retrying]), [['retry', true], ['other', false]]);

    const incident = changes => ({ id: 'i1', provider: 'stripe', incident_type: 'failed_renewal', incident_status: 'open', created_at: '2026-11-20T18:57:00Z', resolved_at: null, acknowledged_at: null, ...changes });
    // The page-level status panel is currently retired and only its buttons render, so also check the state it is given.
    const hero = (paymentIncidents, extra = {}) => {
        const original = adminUi.operatorHero;
        let state, html;
        adminUi.operatorHero = options => { state = options; return original(options); };
        try { html = adminCommerce.commerceHero({ paymentIncidents, events: {}, upcomingExpiries: [], activations: {}, ...extra }, { data: { mrr: { amountMinor: 0, currency: 'GBP' } } }); }
        finally { adminUi.operatorHero = original; }
        const open = state.facts.find(fact => fact.label === 'Open incidents');
        return [state.tone, state.title, state.statusLabel, state.next, open.value, open.detail, state.actionsHtml, html].join(' | ');
    };
    const quiet = hero([incident({ provider_retrying: true })]);
    assert(quiet.startsWith('commerce | Commerce is clear | Money flow clear | No commercial intervention is required'), quiet);
    assert(quiet.includes('none new · 1 more being retried by the provider'), 'the retrying incident must still be mentioned');
    assert(!quiet.includes('Resolve payment incidents') && !quiet.includes('Finish open incidents') && !quiet.includes('#payment-incidents') && !quiet.includes('needs action'));
    assert.strictEqual(hero([incident({ provider_retrying: true, acknowledged_at: '2026-11-21' })]).includes('Commerce is clear'), true);
    for (const changes of [{}, { provider_retrying: false }, { provider_retrying: 'true' }, { incident_type: 'dispute' }]) {
        const loud = hero([incident(changes)]);
        assert(loud.includes('1 new payment incident needs action') && loud.includes('Action required') && loud.includes('Resolve payment incidents') && !loud.includes('being retried'), JSON.stringify(changes));
    }
    const mixed = hero([incident({ provider_retrying: true }), incident({ id: 'i2', incident_type: 'chargeback' })]);
    assert(mixed.includes('1 new payment incident needs action') && mixed.includes('1 new · 1 more being retried by the provider'));
    assert(hero([incident({ acknowledged_at: '2026-11-21' })]).includes('1 acknowledged payment incident remains open'));
    assert(!hero([]).includes('being retried'));
    assert(hero([incident({ provider_retrying: true })], { events: { failed_events: 2 } }).includes('2 provider events failed'));

    const table = changes => adminCommerce.incidentTable(req, [incident(changes)], []);
    assert(table({ provider_retrying: true }).includes('>Provider retrying</span>') && !table({ provider_retrying: true }).includes('>New</span>'));
    assert(table({}).includes('>New</span>') && !table({}).includes('Provider retrying'));
    assert(table({ provider_retrying: true, acknowledged_at: '2026-11-21' }).includes('>Acknowledged</span>'));
    assert(table({ provider_retrying: true, resolved_at: '2026-11-21' }).includes('>Resolved</span>'));
    assert(adminCommerce.incidentsSection(req, [incident({ provider_retrying: true })], []).includes('Payments being retried'));
    assert(adminCommerce.incidentsSection(req, [incident({ provider_retrying: true }), incident({ id: 'i2' })], []).includes('Payment incidents to resolve'));
    assert.strictEqual(adminCommerce.incidentsSection(req, [], []), '');

    statements.length = 0;
    nextRows = () => [];
    await adminEvents.timeline();
    const eventsSql = statements.find(text => text.includes("'incident' kind"));
    assert(eventsSql.includes(`CASE WHEN ${retryingSql} THEN '{"providerRetrying":true}'::jsonb ELSE '{}'::jsonb END detail FROM payment_incidents inc`));
    balanced(eventsSql);
    const eventRow = detail => ({ kind: 'incident', title: 'failed_renewal.open', subject: 'stripe · direct', detail });
    assert.strictEqual(adminEvents.isActionable(eventRow({ providerRetrying: true })), false);
    assert.strictEqual(adminEvents.isActionable(eventRow({})), true);
    assert.strictEqual(adminEvents.isActionable(eventRow({ resolvedAt: '2026-11-21' })), false);
    assert(adminEvents.eventDetail(eventRow({ providerRetrying: true })).includes('provider retrying'));

    for (const file of ['src/platform/admin-commerce.js', 'src/platform/admin-events.js', 'src/payments/billing-control.js', 'src/platform/admin-billing.js', 'src/platform/admin-orders.js', 'src/platform/admin-dashboard-control-center.js']) {
        const source = read(file);
        assert(source.includes('past-due-review-policy') && source.includes('reviewPolicy.'), `${file} must use the shared review policy`);
        assert(!source.includes("(s.status='past_due' AND COALESCE(s.cancel_at_period_end,FALSE)=FALSE)") && !source.includes("row.status==='past_due'&&!row.cancel_at_period_end"), `${file} must not keep its own copy of the old rule`);
    }

    console.log('past-due review policy smoke: ok');
})().catch(error => {
    console.error(error);
    process.exit(1);
});
