'use strict';

// Decision table for releasing an unpaid PayPal checkout. No PayPal or database access: PayPal answers are injected.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const paypal = require('../src/payments/paypal');

function run(deps, id) {
    const calls = { released: 0, activatedSubscription: 0, activatedOrder: 0, captured: 0 };
    const result = paypal.abandonCheckout(id, {
        release: async () => { calls.released += 1; },
        activateSubscription: async () => { calls.activatedSubscription += 1; },
        activateCompletedOrder: async () => { calls.activatedOrder += 1; },
        captureOrder: async () => { calls.captured += 1; },
        ...deps
    });
    return result.then(value => ({ value, calls }), error => ({ error, calls }));
}
const sub = status => ({ getSubscription: async () => ({ id: 'I-TEST', status }) });
const order = status => ({ getOrder: async () => ({ id: 'ORDER1', status }) });
const http = status => async () => { const e = new Error('provider'); e.status = status; throw e; };

(async () => {
    // Subscriptions
    let r = await run(sub('APPROVAL_PENDING'), 'I-TEST');
    assert.deepStrictEqual(r.value, { terminal: true }); assert.strictEqual(r.calls.released, 1);

    r = await run(sub('CANCELLED'), 'I-TEST');
    assert.deepStrictEqual(r.value, { terminal: true }); assert.strictEqual(r.calls.released, 1);

    r = await run(sub('EXPIRED'), 'I-TEST');
    assert.deepStrictEqual(r.value, { terminal: true });

    r = await run(sub('ACTIVE'), 'I-TEST');
    assert.strictEqual(r.value.internal, true); assert.strictEqual(r.calls.activatedSubscription, 1); assert.strictEqual(r.calls.released, 0);

    r = await run(sub('SUSPENDED'), 'I-TEST');
    assert.strictEqual(r.value, null); assert.strictEqual(r.calls.released, 0);

    // One-time orders
    for (const status of ['CREATED', 'SAVED', 'PAYER_ACTION_REQUIRED', 'VOIDED']) {
        r = await run(order(status), 'ORDER1');
        assert.deepStrictEqual(r.value, { terminal: true }, status); assert.strictEqual(r.calls.released, 1, status);
    }
    r = await run(order('COMPLETED'), 'ORDER1');
    assert.strictEqual(r.value.internal, true); assert.strictEqual(r.calls.activatedOrder, 1); assert.strictEqual(r.calls.released, 0);

    // Payer approved but never collected (closed the tab before returning). Asking for the same purchase again collects it.
    r = await run({ ...order('APPROVED'), completeApproved: true }, 'ORDER1');
    assert.strictEqual(r.value.internal, true); assert.strictEqual(r.calls.captured, 1); assert.strictEqual(r.calls.released, 0);

    // Choosing something else, or cancelling, must never charge the approved order: it is released uncollected.
    r = await run(order('APPROVED'), 'ORDER1');
    assert.deepStrictEqual(r.value, { terminal: true }); assert.strictEqual(r.calls.released, 1); assert.strictEqual(r.calls.captured, 0);

    // A capture that was already in flight while the order was released is activated, not lost.
    let reads = 0;
    r = await run({ getOrder: async () => ({ id: 'ORDER1', status: reads++ ? 'COMPLETED' : 'APPROVED' }) }, 'ORDER1');
    assert.strictEqual(r.value.internal, true); assert.strictEqual(r.calls.released, 1); assert.strictEqual(r.calls.activatedOrder, 1);

    // Declined funding: nothing was charged, so the customer is freed to pay another way.
    r = await run({ ...order('APPROVED'), completeApproved: true, captureOrder: http(422) }, 'ORDER1');
    assert.deepStrictEqual(r.value, { terminal: true }); assert.strictEqual(r.calls.released, 1);

    // A capture whose outcome is unknown (outage) keeps the lock: the money may have moved.
    r = await run({ ...order('APPROVED'), completeApproved: true, captureOrder: http(503) }, 'ORDER1');
    assert.ok(r.error, 'an unknown capture outcome must propagate'); assert.strictEqual(r.calls.released, 0);

    // Unknown status keeps the lock.
    r = await run(order('SOMETHING_NEW'), 'ORDER1');
    assert.strictEqual(r.value, null); assert.strictEqual(r.calls.released, 0);

    // Provider says the resource does not exist: nothing is payable.
    r = await run({ getOrder: http(404) }, 'ORDER1');
    assert.deepStrictEqual(r.value, { terminal: true }); assert.strictEqual(r.calls.released, 1);
    r = await run({ getSubscription: http(404) }, 'I-GONE');
    assert.deepStrictEqual(r.value, { terminal: true });

    // Any other provider error must surface (the caller then keeps the lock), never release.
    r = await run({ getOrder: http(500) }, 'ORDER1');
    assert.ok(r.error, 'a 500 must propagate'); assert.strictEqual(r.calls.released, 0);

    // Empty id is a no-op.
    r = await run({}, '');
    assert.strictEqual(r.value, null); assert.strictEqual(r.calls.released, 0);

    // The customer-facing paths use it.
    const flexible = fs.readFileSync(path.join(__dirname, '../src/platform/flexible-checkout.js'), 'utf8');
    assert.ok(/paypal\.abandonCheckout\(existing\.provider_checkout_id,\{completeApproved:sameTarget\}\)/.test(flexible), 'starting a checkout must finish the same approved purchase and release any other unpaid PayPal one');
    assert.ok(/paypal\.abandonCheckout\(open\.provider_checkout_id\)/.test(flexible), 'cancel-open must release an unpaid PayPal one');

    console.log('PayPal abandon-checkout decision table passed');
    process.exit(0);
})().catch(error => { console.error(error); process.exit(1); });
