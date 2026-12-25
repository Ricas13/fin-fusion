'use strict';

// A renewing subscription must not lose its account in the minutes/hours between the old term ending and the provider's renewal
// payment being recorded, and a customer who pays term by term must not lose it for paying a few hours late.
// Grace applies only to active Stripe/PayPal terms.
require('dotenv').config();
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { runDbSmoke, withRollback, fixtureCustomer, fixturePlan, fixtureSubscription, unique } = require('./test-fixture');
const subscriptionState = require('../src/entitlements/subscription-state');

const ago = hours => new Date(Date.now() - hours * 3600 * 1000).toISOString();
const ahead = hours => new Date(Date.now() + hours * 3600 * 1000).toISOString();

runDbSmoke('renewal grace DB smoke', async () => {
  // The application rule and the database view must agree on the same window.
  const migration = fs.readFileSync(path.join(__dirname, '..', 'db', 'migrations', '20261225120000_one_time_payment_grace.sql'), 'utf8');
  assert.strictEqual(subscriptionState.RENEWAL_GRACE_HOURS, 24);
  assert.strictEqual((migration.match(new RegExp(`make_interval\\(hours=>${subscriptionState.RENEWAL_GRACE_HOURS}\\)`, 'g')) || []).length, 2, 'the view uses the same grace as the application');
  assert(require('../src/db-compatibility-migrations').isRepeatableCompatibilityMigration('20261225120000_one_time_payment_grace.sql'));

  await withRollback(async client => {
    const plan = await fixturePlan(client, { serverClass: 'premium' });
    const check = async (label, sub, expected) => {
      const customer = await fixtureCustomer(client, { displayName: `Grace ${label}` });
      const providerSubscriptionId = sub.providerSubscriptionId ? `${sub.providerSubscriptionId}-${unique('g')}` : undefined;
      const row = await fixtureSubscription(client, { customerId: customer.id, planId: plan.id, startsAt: ago(24 * 60), ...sub, providerSubscriptionId });
      if (sub.cancelAtPeriodEnd) await client.query('UPDATE subscriptions SET cancel_at_period_end=TRUE WHERE id=$1', [row.id]);
      const inApp = await subscriptionState.effectiveSubscription(customer.id, { client });
      const inView = (await client.query('SELECT subscription_id,access_expires_at FROM effective_customer_entitlements WHERE customer_id=$1', [customer.id])).rows[0];
      assert.strictEqual(Boolean(inApp), expected, `${label}: application entitlement`);
      assert.strictEqual(Boolean(inView), expected, `${label}: database view entitlement`);
      return { row, inApp, inView };
    };
    const recurring = { source: 'paypal', billingMode: 'subscription', providerSubscriptionId: 'I-GRACE' };

    await check('paypal 2h past period end', { ...recurring, currentPeriodEnd: ago(2) }, true);
    await check('stripe 2h past period end', { source: 'stripe', billingMode: 'subscription', providerSubscriptionId: 'sub_grace', currentPeriodEnd: ago(2) }, true);
    const inside = await check('inside the paid term', { ...recurring, currentPeriodEnd: ahead(240) }, true);
    assert(new Date(inside.inView.access_expires_at) > new Date(ahead(240)), 'grace extends the reported access end');

    await check('paypal 30h past period end (grace used up)', { ...recurring, currentPeriodEnd: ago(30) }, false);
    await check('cancelled at period end', { ...recurring, currentPeriodEnd: ago(2), cancelAtPeriodEnd: true }, false);
    await check('expired status', { ...recurring, status: 'expired', currentPeriodEnd: ago(2) }, false);
    await check('past_due status', { ...recurring, status: 'past_due', currentPeriodEnd: ago(2) }, false);
    const oneTime = { source: 'stripe', billingMode: 'payment', providerSubscriptionId: 'pi_grace' };
    const late = await check('one-time payment 2h past its term', { ...oneTime, currentPeriodEnd: ago(2) }, true);
    const over = await check('one-time payment 30h past its term (grace used up)', { ...oneTime, currentPeriodEnd: ago(30) }, false);
    await check('cancelled one-time payment', { ...oneTime, status: 'cancelled', currentPeriodEnd: ago(2) }, false);
    const refunded = await check('one-time payment before its refund', { ...oneTime, currentPeriodEnd: ago(2) }, true);
    await client.query('UPDATE subscriptions SET refund_terminated_at=NOW() WHERE id=$1', [refunded.row.id]);
    assert.strictEqual(await subscriptionState.effectiveSubscription(refunded.row.customer_id, { client }), null, 'a refunded term gets no grace');
    // The expiry job uses the same window.
    const due = await client.query(`SELECT id FROM subscriptions s WHERE id=ANY($1::uuid[])
      AND s.current_period_end+${subscriptionState.renewalGraceSql('s')}<=NOW()`, [[late.row.id, over.row.id]]);
    assert.deepStrictEqual(due.rows.map(row => row.id), [over.row.id], 'only the term past its grace expires');
    await check('manual grant', { source: 'admin_grant', billingMode: 'manual', currentPeriodEnd: ago(2) }, false);
  });
});
