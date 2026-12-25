'use strict';

require('dotenv').config();
const assert = require('assert');
const { query } = require('../src/db');
const { runDbSmoke, unique: fixtureUnique, fixtureCustomer, fixturePlan } = require('./test-fixture');
const intents = require('../src/payments/checkout-intents');
const recovery = require('../src/payments/provider-checkout-recovery');

const suffix = fixtureUnique('checkout-recovery');
const createdCustomers = [];
const createdPlans = [];
const createdIntents = [];
const createdServers = [];

function unique(label) { return `${label}-${suffix}-${fixtureUnique('case')}`; }

async function ensurePremiumCapacity() {
    const row = (await query(`
        INSERT INTO jellyfin_servers(
            name,slug,server_class,base_url,public_url,location,api_key_encrypted,
            enabled,allow_new_users,paid_enabled,priority,max_users,
            health_status,last_health_check
        )
        VALUES($1,$2,'premium','https://checkout-recovery.example.invalid',
               'https://checkout-recovery.example.invalid','Checkout Recovery','key',
               TRUE,TRUE,TRUE,10,1000,'healthy',NOW())
        RETURNING id,location
    `, [`Checkout recovery ${suffix}`, unique('checkout-recovery-server')])).rows[0];
    createdServers.push(row.id);
    return row;
}

async function customer(label) {
    const row = await fixtureCustomer({ query }, {
        displayName: label,
        email: `${unique(label)}@example.invalid`
    });
    createdCustomers.push(row.id);
    return row;
}

async function plan(label, server) {
    const row = await fixturePlan({ query }, {
        code: unique(label),
        name: label,
        serviceType: 'jellyfin',
        audience: 'direct',
        billingInterval: 'month',
        durationDays: 30,
        priceMinor: 1000,
        currency: 'GBP',
        capacityLimit: 100,
        streams: 1,
        serverClass: 'premium'
    });
    createdPlans.push(row.id);
    await query(
        'INSERT INTO plan_server_eligibility(plan_id,server_id,weight) VALUES($1,$2,100)',
        [row.id, server.id]
    );
    return { ...row, test_media_location: server.location };
}

function snapshotFor(p, provider, providerMappingId, checkoutMode = 'subscription') {
    return {
        kind: 'direct_plan',
        planId: p.id,
        planPriceId: null,
        planCode: p.code,
        planName: p.name,
        priceMinor: Number(p.price_minor),
        discountedMinor: Number(p.price_minor),
        currency: 'GBP',
        billingInterval: 'month',
        durationDays: 30,
        streams: 1,
        stremioHouseholdNetworkLimit: 1,
        provider,
        checkoutMode,
        providerMappingId,
        providerMappingRecordId: null,
        mediaLocation: p.test_media_location
    };
}

async function attachedIntent(label, provider, providerCheckoutId, providerMappingId, checkoutMode = 'subscription', server) {
    const owner = await customer(`${label} customer`);
    const p = await plan(`${label} plan`, server);
    const created = await intents.createIntent({
        scope: 'customer',
        customerId: owner.id,
        planId: p.id,
        provider,
        checkoutMode,
        commercialSnapshot: snapshotFor(p, provider, providerMappingId, checkoutMode)
    });
    await intents.attachProviderCheckout(created.id, providerCheckoutId);
    createdIntents.push(created.id);
    return { ...created, owner, plan: p, providerCheckoutId };
}

async function stateOf(id) {
    return (await query(`SELECT state,provider_terminal_at FROM billing_checkout_intents WHERE id=$1`, [id])).rows[0];
}

async function cleanup() {
    if (createdIntents.length) await query(`DELETE FROM billing_checkout_intents WHERE id=ANY($1::uuid[])`, [createdIntents]).catch(() => {});
    if (createdPlans.length) await query(`DELETE FROM plans WHERE id=ANY($1::uuid[])`, [createdPlans]).catch(() => {});
    if (createdCustomers.length) await query(`DELETE FROM customers WHERE id=ANY($1::uuid[])`, [createdCustomers]).catch(() => {});
    if (createdServers.length) await query(`DELETE FROM jellyfin_servers WHERE id=ANY($1::uuid[])`, [createdServers]).catch(() => {});
}

function missingPayPalError(status = 404, message = 'The specified resource does not exist.') {
    const error = new Error(message);
    error.provider = 'paypal';
    error.code = 'http_error';
    error.status = status;
    error.retryable = false;
    return error;
}

// One-time PayPal orders the customer approved but nobody collected (tab closed, PayPal's notification missed).
async function uncollectedPayPalPayments(server) {
    const order = async (label, { ageMinutes = 10, holdOver = false } = {}) => {
        const intent = await attachedIntent(`paypal order ${label}`, 'paypal', `ORDER${unique(label)}`, null, 'payment', server);
        await query(`UPDATE billing_checkout_intents SET created_at=NOW()-make_interval(mins=>$2),
            capacity_hold_until=CASE WHEN $3 THEN NOW()-INTERVAL '1 minute' ELSE capacity_hold_until END WHERE id=$1`, [intent.id, ageMinutes, holdOver]);
        return intent;
    };
    const check = async (intent, status, extra = {}) => {
        const calls = { captured: 0, activated: 0 };
        const summary = await recovery.run({
            limit: 5, checkoutIntentIds: [intent.id],
            handlers: {
                paypalPaymentOrder: async () => ({ id: intent.providerCheckoutId, status }),
                paypalCapturePayment: async row => { calls.captured += 1; await intents.completeVerifiedProvider('paypal', row.provider_checkout_id, 'completed'); },
                paypalActivatePayment: async row => { calls.activated += 1; await intents.completeVerifiedProvider('paypal', row.provider_checkout_id, 'completed'); },
                markTerminal: async row => intents.completeVerifiedProvider(row.provider, row.provider_checkout_id, 'cancelled'),
                ...extra
            }
        });
        return { summary, calls, state: (await stateOf(intent.id)).state };
    };

    let r = await check(await order('approved'), 'APPROVED');
    assert.strictEqual(r.calls.captured, 1, 'an approved payment nobody collected must be collected');
    assert.strictEqual(r.summary.recovered, 1); assert.strictEqual(r.state, 'completed');

    r = await check(await order('completed'), 'COMPLETED');
    assert.strictEqual(r.calls.captured, 0); assert.strictEqual(r.calls.activated, 1, 'a payment already collected must give access');

    r = await check(await order('fresh', { ageMinutes: 0 }), 'APPROVED');
    assert.strictEqual(r.calls.captured, 0, 'the return page is given time to collect first');

    r = await check(await order('unpaid'), 'PAYER_ACTION_REQUIRED');
    assert.strictEqual(r.summary.waiting, 1, 'an unpaid order inside its hold may still be paid'); assert.strictEqual(r.state, 'open');

    r = await check(await order('unpaid-old', { ageMinutes: 600, holdOver: true }), 'PAYER_ACTION_REQUIRED');
    assert.strictEqual(r.summary.terminal, 1, 'an abandoned order must close by itself'); assert.strictEqual(r.state, 'cancelled');

    r = await check(await order('approved-old', { ageMinutes: 5 * 24 * 60, holdOver: true }), 'APPROVED');
    assert.strictEqual(r.calls.captured, 0, 'an approval from days ago must never be charged'); assert.strictEqual(r.state, 'cancelled');

    const cancelled = await order('cancelled');
    await query(`UPDATE billing_checkout_intents SET state='cancelled' WHERE id=$1`, [cancelled.id]);
    r = await check(cancelled, 'APPROVED');
    assert.strictEqual(r.summary.total, 0); assert.strictEqual(r.calls.captured, 0, 'a checkout the customer cancelled must never be charged');

    r = await check(await order('declined'), 'APPROVED', { paypalCapturePayment: async () => { throw missingPayPalError(422, 'INSTRUMENT_DECLINED'); } });
    assert.strictEqual(r.summary.terminal, 1); assert.strictEqual(r.state, 'cancelled', 'a declined payment must free the customer to pay another way');

    r = await check(await order('outage'), 'APPROVED', { paypalCapturePayment: async () => { throw Object.assign(new Error('PayPal unavailable'), { status: 503, retryable: true }); } });
    assert.strictEqual(r.summary.failed, 1); assert.strictEqual(r.state, 'open', 'an unknown outcome must be retried');
}

async function main() {
    const server = await ensurePremiumCapacity();
    const stripeOk = await attachedIntent('recovery stripe ok', 'stripe', `cs_test_${unique('ok')}`, `price_${unique('ok')}`, 'subscription', server);
    const stripeFail = await attachedIntent('recovery stripe fail', 'stripe', `cs_test_${unique('fail')}`, `price_${unique('fail')}`, 'subscription', server);
    const stripePayment = await attachedIntent('recovery stripe payment', 'stripe', `cs_test_${unique('payment')}`, null, 'payment', server);
    const paypalActive = await attachedIntent('recovery paypal active', 'paypal', `I-${unique('active')}`, `P-${unique('active')}`, 'subscription', server);
    const paypalPending = await attachedIntent('recovery paypal pending', 'paypal', `I-${unique('pending')}`, `P-${unique('pending')}`, 'subscription', server);

    const first = await recovery.run({
        limit: 20,
        checkoutIntentIds: createdIntents,
        handlers: {
            async stripe(row) {
                if (row.id === stripeFail.id) throw new Error('synthetic provider timeout');
                await intents.completeVerifiedProvider('stripe', row.provider_checkout_id, 'completed');
                return { completed: true, waiting: false, status: 'completed' };
            },
            async paypalStatus(row) {
                if (row.id === paypalPending.id) return { row: null, providerStatus: 'APPROVAL_PENDING' };
                return { row: null, providerStatus: 'ACTIVE' };
            },
            async paypalActivate(row) {
                await intents.completeVerifiedProvider('paypal', row.provider_checkout_id, 'completed');
                return { id: `subscription-${row.id}` };
            },
            async markTerminal(row) {
                return intents.completeVerifiedProvider(row.provider, row.provider_checkout_id, 'cancelled');
            },
            async markCompleted(row) {
                return intents.completeVerifiedProvider(row.provider, row.provider_checkout_id, 'completed');
            }
        }
    });

    assert.strictEqual(first.total, 5, 'first recovery pass must see unfinished recurring checkouts plus Stripe one-time checkouts');
    assert.strictEqual(first.processed, 5, 'one provider failure must not abort the rest of the batch');
    assert.strictEqual(first.recovered, 3, 'Stripe subscription/payment and PayPal ACTIVE checkouts must recover');
    assert.strictEqual(first.waiting, 1, 'PayPal approval-pending checkout must remain waiting');
    assert.strictEqual(first.failed, 1, 'provider failure must remain retryable and operator-visible');
    assert.strictEqual((await stateOf(stripeOk.id)).state, 'completed');
    assert.strictEqual((await stateOf(stripePayment.id)).state, 'completed', 'paid Stripe one-time Checkout must enter the same verified recovery path');
    assert.strictEqual((await stateOf(paypalActive.id)).state, 'completed');
    assert.strictEqual((await stateOf(stripeFail.id)).state, 'open');
    assert.strictEqual((await stateOf(paypalPending.id)).state, 'open', 'approval-pending PayPal must never be converted into access');

    const second = await recovery.run({
        limit: 20,
        checkoutIntentIds: createdIntents,
        handlers: {
            async stripe(row) {
                await intents.completeVerifiedProvider('stripe', row.provider_checkout_id, 'completed');
                return { completed: true, waiting: false, status: 'completed' };
            },
            async paypalStatus() {
                return { row: null, providerStatus: 'EXPIRED' };
            },
            async paypalActivate() {
                throw new Error('terminal PayPal checkout must not activate');
            },
            async markTerminal(row) {
                return intents.completeVerifiedProvider(row.provider, row.provider_checkout_id, 'cancelled');
            },
            async markCompleted(row) {
                return intents.completeVerifiedProvider(row.provider, row.provider_checkout_id, 'completed');
            }
        }
    });

    assert.strictEqual(second.total, 2, 'completed recoveries must disappear from the retry set');
    assert.strictEqual(second.recovered, 1, 'failed Stripe checkout must be retryable on the next pass');
    assert.strictEqual(second.terminal, 1, 'provider-terminal PayPal checkout must close without access');
    assert.strictEqual(second.failed, 0);
    assert.strictEqual((await stateOf(stripeFail.id)).state, 'completed');
    const pendingTerminal = await stateOf(paypalPending.id);
    assert.strictEqual(pendingTerminal.state, 'cancelled');
    assert(pendingTerminal.provider_terminal_at, 'verified provider-terminal checkout must record terminal proof');

    const third = await recovery.run({ limit: 20, checkoutIntentIds: createdIntents, handlers: {} });
    assert.strictEqual(third.total, 0, 'settled/terminal checkouts must not be polled forever');

    const paypalMissing = await attachedIntent(
        'recovery paypal missing',
        'paypal',
        `I-${unique('missing')}`,
        `P-${unique('missing')}`,
        'subscription',
        server
    );
    await query(`
        UPDATE billing_checkout_intents
        SET state='expired',expires_at=NOW()-INTERVAL '1 minute',updated_at=NOW()
        WHERE id=$1
    `, [paypalMissing.id]);

    const missingResult = await recovery.run({
        limit: 20,
        checkoutIntentIds: [paypalMissing.id],
        handlers: {
            async paypalStatus() {
                throw missingPayPalError();
            },
            async markTerminal(row) {
                return intents.completeVerifiedProvider(row.provider, row.provider_checkout_id, 'cancelled');
            }
        }
    });
    assert.strictEqual(missingResult.total, 1);
    assert.strictEqual(missingResult.terminal, 1, 'expired PayPal checkout missing at the provider must converge terminally');
    assert.strictEqual(missingResult.failed, 0);
    const missingTerminal = await stateOf(paypalMissing.id);
    assert.strictEqual(missingTerminal.state, 'expired', 'provider proof must not rewrite the historical local expiry state');
    assert(missingTerminal.provider_terminal_at, 'provider-not-found must record terminal proof');
    assert.strictEqual((await recovery.candidates({ checkoutIntentIds: [paypalMissing.id] })).length, 0,
        'provider-terminal expired PayPal checkout must leave the retry set');

    const paypalOpenMissing = await attachedIntent(
        'recovery paypal open missing',
        'paypal',
        `I-${unique('open-missing')}`,
        `P-${unique('open-missing')}`,
        'subscription',
        server
    );
    const openMissingResult = await recovery.run({
        limit: 20,
        checkoutIntentIds: [paypalOpenMissing.id],
        handlers: {
            async paypalStatus() {
                throw missingPayPalError();
            }
        }
    });
    assert.strictEqual(openMissingResult.failed, 1, 'open PayPal 404 must remain operator-visible');
    assert.strictEqual((await stateOf(paypalOpenMissing.id)).state, 'open');

    assert.strictEqual(recovery.paypalResourceNotFound(missingPayPalError(404)), true);
    assert.strictEqual(recovery.paypalResourceNotFound(missingPayPalError(422)), true);
    assert.strictEqual(recovery.paypalResourceNotFound(missingPayPalError(422, 'Validation failed.')), false,
        'generic PayPal 422 must not be mistaken for resource absence');

    await uncollectedPayPalPayments(server);

    // A checkout started before a different recurring agreement activated may settle late.
    // Preserve the existing access and create exactly one durable paid-but-unfulfilled incident.
    const duplicate = await attachedIntent('recovery duplicate recurring', 'stripe', `cs_test_${unique('duplicate')}`, `price_${unique('duplicate')}`, 'subscription', server);
    const incumbentRef = `sub_${unique('incumbent')}`;
    await query(`INSERT INTO subscriptions(customer_id,plan_id,status,source,provider_subscription_id,billing_mode,starts_at,current_period_end,service_type_snapshot)
        VALUES($1,$2,'active','stripe',$3,'subscription',NOW(),NOW()+INTERVAL '30 days','jellyfin')`, [duplicate.owner.id, duplicate.plan.id, incumbentRef]);
    const duplicateContract=(await intents.findById(duplicate.id)).commercial_snapshot;
    const duplicateRef=`sub_${unique('late_duplicate')}`;
    const activateDuplicate=(providerStatus,providerPaymentVerified=false)=>require('../src/payments/lifecycle').activatePurchase({
        customerId:duplicate.owner.id,planId:duplicate.plan.id,provider:'stripe',providerSubscriptionId:duplicateRef,providerStatus,
        commercialSnapshot:duplicateContract,checkoutIntentId:duplicate.id,providerPaymentVerified
    });
    const conflicts=async()=> (await query(`SELECT * FROM payment_incidents WHERE provider='stripe' AND provider_case_id=$1 AND incident_type='checkout_completion'`,[duplicate.id])).rows;
    await assert.rejects(()=>activateDuplicate('trialing'),error=>error.code==='RECURRING_SUBSCRIPTION_CONFLICT'&&!error.paidButUnfulfilled);
    await assert.rejects(()=>activateDuplicate('active'),error=>error.code==='RECURRING_SUBSCRIPTION_CONFLICT'&&!error.paidButUnfulfilled);
    assert.strictEqual((await conflicts()).length,0,'neither trialing nor active agreements alone prove collection');
    for(let attempt=0;attempt<2;attempt++){
        await assert.rejects(()=>activateDuplicate('active',true),error=>error.code==='RECURRING_SUBSCRIPTION_CONFLICT'&&error.paidButUnfulfilled===true);
    }
    const duplicateIncidents=await conflicts();
    assert.strictEqual(duplicateIncidents.length,1,'provider retry must not duplicate the paid incident');
    assert.strictEqual(duplicateIncidents[0].incident_status,'open');
    assert.strictEqual(duplicateIncidents[0].metadata.reason,'overlapping_recurring_subscription_after_provider_settlement');
    assert.strictEqual(duplicateIncidents[0].metadata.paidButUnfulfilled,true);
    const retained=(await query('SELECT provider_subscription_id,status FROM subscriptions WHERE customer_id=$1',[duplicate.owner.id])).rows;
    assert.deepStrictEqual(retained,[{provider_subscription_id:incumbentRef,status:'active'}]);
    assert.strictEqual((await stateOf(duplicate.id)).state,'open','paid conflict stays available for operator recovery');

    console.log('provider checkout recovery DB smoke: retry isolation, pending safety and terminal convergence ok');
}

runDbSmoke('provider checkout recovery DB smoke', async () => {
    try {
        await main();
    } finally {
        await cleanup();
    }
}).catch(error => {
    console.error(error.stack || error);
    process.exitCode = 1;
});
