'use strict';

// Stripe no longer sends `charge.invoice`. A refund or lost dispute on a renewal must still end the right plan, the payment
// history must still be recorded, and an operator must be able to check an incident with the provider.
require('dotenv').config();
const assert = require('assert');
const { runDbSmoke, unique, fixtureCustomer, fixturePlan, fixtureSubscription } = require('./test-fixture');
const { query } = require('../src/db');
const stripeApi = require('../src/payments/stripe-api');
const providerSettings = require('../src/payments/provider-settings');
const stripe = require('../src/payments/stripe');
const lifecycle = require('../src/payments/lifecycle');
const incidentReconciliation = require('../src/payments/incident-reconciliation');
const paymentReconciliation = require('../src/payments/provider-payment-reconciliation');

const now = Math.floor(Date.now() / 1000);

async function renewingPlan(label) {
    const customer = await fixtureCustomer({ query }, { displayName: unique(label) }), plan = await fixturePlan({ query }, { serverClass: 'premium' });
    const subscription = unique('sub_').replace(/-/g, '');
    const { id } = await fixtureSubscription({ query }, {
        customerId: customer.id, planId: plan.id, source: 'stripe', billingMode: 'subscription', providerSubscriptionId: subscription,
        startsAt: new Date(Date.now() - 2 * 86400000), currentPeriodEnd: new Date(Date.now() + 28 * 86400000)
    });
    return { customer, subscription, id, intent: `pi_${subscription}`, charge: `ch_${subscription}`, invoice: `in_${subscription}` };
}

// Answers the way Stripe does today: no invoice on the charge, no shop details on a renewal, and no way to expand what is gone.
function currentStripe(renewals) {
    const refuseInvoiceExpand = expand => { if ((expand || []).some(value => /invoice/.test(value))) throw new Error('This property cannot be expanded (invoice).'); };
    const invoiceOf = item => ({ id: item.invoice, object: 'invoice', parent: { subscription_details: { subscription: item.subscription } } });
    const chargeOf = item => ({
        id: item.charge, object: 'charge', paid: true, status: 'succeeded', amount: 999, currency: 'gbp', created: now - 3600, metadata: {},
        customer: `cus_${item.subscription}`, payment_intent: { id: item.intent, metadata: {} },
        balance_transaction: { id: `txn_${item.subscription}`, amount: 999, fee: 35, net: 964, currency: 'gbp', status: 'available', created: now - 3600 }
    });
    const calls = { invoicePayments: 0 };
    return {
        calls,
        paymentIntents: { retrieve: async id => ({ id, metadata: {} }) },
        charges: {
            retrieve: async id => ({ ...chargeOf(renewals.find(item => item.charge === id)), payment_intent: renewals.find(item => item.charge === id).intent }),
            list: async ({ expand }) => { refuseInvoiceExpand(expand); return { data: renewals.map(chargeOf), has_more: false }; }
        },
        refunds: { list: async ({ expand }) => { refuseInvoiceExpand(expand); return { data: [], has_more: false }; } },
        invoices: { retrieve: async id => invoiceOf(renewals.find(item => item.invoice === id)) },
        invoicePayments: {
            list: async ({ payment }) => {
                calls.invoicePayments += 1;
                const rows = payment ? renewals.filter(item => item.intent === payment.payment_intent) : renewals;
                return { data: rows.map(item => ({ id: `inpay_${item.subscription}`, invoice: invoiceOf(item), payment: { type: 'payment_intent', payment_intent: item.intent } })), has_more: false };
            }
        }
    };
}

// The webhook stores Stripe's message before acting on it: the payment date in it tells which billing period was refunded.
async function webhook(type, object) {
    const event = { id: unique('evt'), type, data: { object } };
    await lifecycle.beginPaymentEvent({ provider: 'stripe', eventId: event.id, eventType: type, payload: event });
    return event;
}
const statusOf = async id => (await query('SELECT status FROM subscriptions WHERE id=$1', [id])).rows[0].status;
const incidentOf = async event => (await query('SELECT * FROM payment_incidents WHERE provider_event_id=$1', [event])).rows[0];

runDbSmoke('stripe invoice link', async () => {
    const [refunded, disputed, partial, legacy] = await Promise.all(['refund', 'dispute', 'partial', 'legacy'].map(renewingPlan));
    const provider = currentStripe([refunded, disputed, partial, legacy]);
    const refundOf = (item, amount) => ({ id: item.charge, amount: 999, amount_refunded: amount, currency: 'gbp', customer: `cus_${item.subscription}`, payment_intent: item.intent, metadata: {}, created: now - 3600, refunds: { data: [] } });

    const refundEvent = await webhook('charge.refunded', refundOf(refunded, 999));
    await stripe.recordStripeRefund(refundEvent, provider, refundEvent.data.object);
    assert.strictEqual(await statusOf(refunded.id), 'cancelled', 'a fully refunded renewal must end the plan');
    const refundIncident = await incidentOf(refundEvent.id);
    assert.strictEqual(refundIncident.customer_id, refunded.customer.id, 'the refund must be filed under its customer');
    assert.strictEqual(refundIncident.provider_subscription_id, refunded.subscription);

    const dispute = { id: `dp_${disputed.subscription}`, charge: disputed.charge, status: 'lost', amount: 999, currency: 'gbp', reason: 'fraudulent', created: now };
    const disputeEvent = await webhook('charge.dispute.closed', dispute);
    await stripe.recordStripeDispute(disputeEvent, provider, dispute);
    assert.strictEqual(await statusOf(disputed.id), 'cancelled', 'a lost chargeback on a renewal must end the plan');

    const partialEvent = await webhook('charge.refunded', refundOf(partial, 300));
    await stripe.recordStripeRefund(partialEvent, provider, partialEvent.data.object);
    assert.strictEqual(await statusOf(partial.id), 'active', 'a partial refund must not end the plan');
    assert.strictEqual((await incidentOf(partialEvent.id)).customer_id, partial.customer.id);

    const before = provider.calls.invoicePayments;
    const legacyEvent = await webhook('charge.refunded', { ...refundOf(legacy, 999), invoice: legacy.invoice });
    await stripe.recordStripeRefund(legacyEvent, provider, legacyEvent.data.object);
    assert.strictEqual(await statusOf(legacy.id), 'cancelled', 'webhooks in the older format must keep working');
    assert.strictEqual(provider.calls.invoicePayments, before, 'the older format needs no extra lookup');

    await assert.rejects(stripe.recordStripeRefund({ id: unique('evt_down') }, { ...provider, invoicePayments: { list: async () => { throw new Error('Stripe is down'); } } }, refundOf(partial, 999)),
        /Stripe is down/, 'a failed lookup must be retried, never filed as an unknown payment');

    const oneTimeEvent = unique('evt_one_time'), buyer = partial.customer.id;
    await stripe.recordStripeRefund({ id: oneTimeEvent }, { ...provider, invoicePayments: { list: async () => { throw new Error('Stripe is down'); } } },
        { ...refundOf(partial, 999), id: unique('ch'), payment_intent: { id: unique('pi'), metadata: { internal_customer_id: buyer } } });
    assert.strictEqual((await incidentOf(oneTimeEvent)).customer_id, buyer, 'a one-time purchase already names its customer, so it does not depend on the lookup');
    assert.strictEqual(await statusOf(partial.id), 'active');

    const realSettings = providerSettings.get, realRaw = providerSettings.getRaw, realClient = stripeApi.createClient, realFetch = global.fetch;
    try {
        providerSettings.get = async name => name === 'stripe' ? { restrictedKey: 'rk_test_fixture' } : {};
        providerSettings.getRaw = providerSettings.get;
        stripeApi.createClient = () => provider;

        const history = require('../src/payments/live-stripe-payment-history');
        const synced = await history.runSync({ hours: 24 });
        assert.strictEqual(synced.recorded, 4, 'every renewal must reach the payment history');
        const recorded = (await query(`SELECT customer_id,metadata->>'invoiceId' AS invoice_id FROM payment_history_transactions WHERE provider_transaction_id=$1`, [`txn_${partial.subscription}`])).rows[0];
        assert.deepStrictEqual(recorded, { customer_id: partial.customer.id, invoice_id: partial.invoice }, 'the payment must be linked to its customer and invoice');
        const blind = { ...provider, invoicePayments: { list: async () => { throw new Error('This key may not read invoice payments'); } } };
        stripeApi.createClient = () => blind;
        assert.strictEqual((await history.runSync({ hours: 24 })).recorded, 4, 'the books must not depend on the invoice lookup');
        stripeApi.createClient = () => provider;

        const page = await paymentReconciliation.recentUnmapped({ hours: 24 });
        assert.strictEqual(page.results.find(item => item.provider === 'stripe').error, null, 'the reconciliation page must be able to read Stripe payments');
        const known = new Set([refunded, disputed, partial, legacy].map(item => item.charge));
        assert.deepStrictEqual(page.rows.filter(row => known.has(row.id)), [], 'a renewal of a known plan is not an unmatched payment');

        global.fetch = async (url, options) => {
            assert.strictEqual(options.headers['Stripe-Version'], stripeApi.API_VERSION);
            const target = new URL(url), reply = body => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
            if (target.pathname.startsWith('/v1/events/')) return new Response('{}', { status: 404 });
            if (target.pathname.startsWith('/v1/disputes/')) return reply({ ...dispute, status: 'won' });
            if (target.pathname.startsWith('/v1/charges/')) return reply(await provider.charges.retrieve(target.pathname.split('/').pop()));
            if (target.pathname === '/v1/invoice_payments') return reply(await provider.invoicePayments.list({ payment: { payment_intent: target.searchParams.get('payment[payment_intent]') } }));
            throw new Error(`Unexpected Stripe request ${target.pathname}`);
        };
        const incident = await incidentOf(disputeEvent.id);
        const checked = await incidentReconciliation.reconcile(incident.id);
        assert.strictEqual(checked.reference, disputed.subscription, 'the provider check must find the plan behind the dispute');
        assert.strictEqual(checked.snapshot.restoreEligible, true);
        const saved = (await query('SELECT metadata FROM payment_incidents WHERE id=$1', [incident.id])).rows[0].metadata.providerReconciliation;
        assert.strictEqual(saved.providerObjectId, dispute.id, 'the outcome of the check must be kept on the incident');
    } finally {
        providerSettings.get = realSettings; providerSettings.getRaw = realRaw; stripeApi.createClient = realClient; global.fetch = realFetch;
    }
});
