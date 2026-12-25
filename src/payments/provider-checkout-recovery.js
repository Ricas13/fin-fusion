'use strict';

const { query } = require('../db');
const stripe = require('./stripe');
const paypal = require('./paypal');
const checkoutIntents = require('./checkout-intents');
const providerPaymentReconciliation = require('./provider-payment-reconciliation');
const providerLifecycleState = require('./provider-lifecycle-state');

const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;
const LOOKBACK_DAYS = 90;
const PAYPAL_RECOVERABLE = new Set(['ACTIVE', 'SUSPENDED']);
const PAYPAL_TERMINAL = new Set(['CANCELLED', 'CANCELED', 'EXPIRED']);
const PAYPAL_LOCALLY_ABANDONED = new Set(['expired', 'cancelled']);
// The return page and PayPal's own notification normally collect an approved one-time payment within seconds.
const PAYPAL_ORDER_SETTLE_MINUTES = 3;
// A payment is only ever collected while the approval is recent; an older one is closed, never charged out of the blue.
const PAYPAL_CAPTURE_WINDOW_HOURS = 72;
const PAYPAL_ORDER_UNPAID = new Set(['CREATED', 'SAVED', 'PAYER_ACTION_REQUIRED', 'VOIDED']);

function paypalResourceNotFound(error) {
    if (String(error?.provider || '').toLowerCase() !== 'paypal') return false;
    if (String(error?.code || '') !== 'http_error') return false;
    if (Boolean(error?.retryable)) return false;
    const status = Number(error?.status);
    if (status === 404) return true;
    if (status !== 422) return false;
    return /specified resource does not exist|resource not found|not found/i.test(String(error?.message || ''));
}

function clampLimit(value) {
    return Math.max(1, Math.min(MAX_LIMIT, Number(value) || DEFAULT_LIMIT));
}

function failureWarning(failures) {
    if (!Array.isArray(failures) || failures.length === 0) return null;
    const shown = failures.slice(0, 3).map(item => {
        const provider = String(item?.provider || 'provider').replace(/\s+/g, ' ').trim().slice(0, 40);
        const reference = String(item?.providerCheckoutId || item?.checkoutIntentId || 'checkout').replace(/\s+/g, ' ').trim().slice(0, 120);
        const error = String(item?.error || 'recovery failed').replace(/[\r\n\t\u2028\u2029]+/g, ' ').replace(/\s{2,}/g, ' ').trim().slice(0, 300);
        return `${provider} ${reference}: ${error}`;
    });
    const extra = failures.length > shown.length ? `; +${failures.length - shown.length} more` : '';
    return `${failures.length} provider checkout recovery failure${failures.length === 1 ? '' : 's'}: ${shown.join('; ')}${extra}`.slice(0, 1000);
}

// ignoreLookback is only passed for an operator's explicit re-check of one named checkout: it skips every age window.
async function candidates({ limit = DEFAULT_LIMIT, checkoutIntentIds = null, ignoreLookback = false } = {}) {
    const safeLimit = clampLimit(limit);
    const scopedIds = Array.isArray(checkoutIntentIds)
        ? checkoutIntentIds.map(value => String(value || '').trim()).filter(Boolean)
        : [];
    const scopeSql = 'AND (cardinality($3::uuid[])=0 OR i.id=ANY($3::uuid[]))';
    // $3 is always bound (empty array when unscoped) so $4 keeps a fixed position.
    const params = [safeLimit, LOOKBACK_DAYS, scopedIds, Boolean(ignoreLookback && scopedIds.length), PAYPAL_ORDER_SETTLE_MINUTES];
    const result = await query(`
        SELECT * FROM (
        SELECT i.id,i.customer_id,i.plan_id,i.provider,i.provider_checkout_id,i.checkout_mode,i.state,
               i.provider_terminal_at,i.capacity_hold_until,i.expires_at,i.created_at,i.updated_at,i.operator_resolution,i.operator_resolved_at,paid.provider_transaction_id AS paid_capture_id,
               (i.created_at >= NOW() - INTERVAL '4 hours') AS in_window,
               ROW_NUMBER() OVER (PARTITION BY (i.created_at >= NOW() - INTERVAL '4 hours') ORDER BY i.updated_at ASC,i.id ASC) AS slot
        FROM billing_checkout_intents i
        LEFT JOIN LATERAL (
            SELECT ph.provider_transaction_id
            FROM payment_history_transactions ph
            WHERE i.provider='paypal'
              AND i.checkout_mode='payment'
              AND ph.provider='paypal'
              AND ph.provider_reference_id=i.provider_checkout_id
              AND ph.customer_id=i.customer_id
              AND ph.transaction_status='S'
              AND ph.gross_amount_minor>0
              AND ph.metadata->>'livePaypal'='true'
              AND ph.metadata->>'providerAuthoritative'='true'
              AND ph.metadata->>'feeDataAvailable'='true'
              AND (
                  COALESCE(i.state,'')<>'completed'
                  OR (
                      NOT EXISTS (
                          SELECT 1
                          FROM subscriptions s
                          WHERE s.source='paypal'
                            AND s.customer_id=i.customer_id
                            AND s.provider_subscription_id=ph.provider_transaction_id
                      )
                      AND NOT EXISTS (
                          SELECT 1
                          FROM subscription_access_extensions sae
                          WHERE sae.provider='paypal'
                            AND sae.customer_id=i.customer_id
                            AND (
                                sae.provider_payment_id=ph.provider_transaction_id
                                OR sae.checkout_intent_id=i.id
                            )
                      )
                  )
              )
            ORDER BY ph.occurred_at DESC,ph.provider_transaction_id DESC
            LIMIT 1
        ) paid ON TRUE
        WHERE i.provider IN ('stripe','paypal')
          AND i.provider_checkout_id IS NOT NULL
          AND ($4::boolean OR i.created_at >= NOW() - ($2::int * INTERVAL '1 day'))
          AND (
              (
                  i.provider IN ('stripe','paypal')
                  AND (i.provider='stripe' OR i.checkout_mode='subscription')
                  AND i.state IN ('open','failed','expired','cancelled')
                  AND i.provider_terminal_at IS NULL
              )
              OR (
                  i.provider='paypal'
                  AND i.checkout_mode='payment'
                  AND paid.provider_transaction_id IS NOT NULL
              )
              -- One-time PayPal order with no recorded payment yet: the customer may have approved it and closed the tab, and
              -- PayPal's notification may never have arrived. Without this branch nobody would ever collect that payment.
              OR (
                  i.provider='paypal'
                  AND i.checkout_mode='payment'
                  AND i.state='open'
                  AND i.provider_terminal_at IS NULL
                  AND i.operator_resolution IS NULL
                  AND ($4::boolean OR i.created_at <= NOW() - ($5::int * INTERVAL '1 minute'))
              )
          )
          ${scopeSql}
        ) due
        -- Every batch alternates between payments still inside their window (a customer is waiting) and the longest-unchecked
        -- older rows, each class least-recently-checked first. Neither class can starve the other, whatever the backlog.
        ORDER BY slot*2 + (CASE WHEN in_window THEN 0 ELSE 1 END),updated_at ASC,id ASC
        LIMIT $1
    `, params);
    return result.rows;
}

function defaultHandlers() {
    return {
        async stripe(row) {
            return stripe.confirmCheckout(row.provider_checkout_id);
        },
        async paypalStatus(row) {
            return paypal.syncCurrentSubscription(row.provider_checkout_id, { activateMissing: false });
        },
        async paypalActivate(row) {
            return paypal.activateSubscription(row.provider_checkout_id);
        },
        async paypalPaymentOrder(row) {
            return providerPaymentReconciliation.paypalOrderById(row.provider_checkout_id);
        },
        async paypalActivatePayment(row, order) {
            return paypal.activateCompletedOrder(order);
        },
        async paypalCapturePayment(row) {
            return paypal.captureOrder(row.provider_checkout_id);
        },
        async markTerminal(row) {
            return checkoutIntents.completeVerifiedProvider(row.provider, row.provider_checkout_id, 'cancelled');
        },
        async markCompleted(row) {
            return checkoutIntents.completeVerifiedProvider(row.provider, row.provider_checkout_id, 'completed');
        }
    };
}

async function recoverStripe(row, handlers) {
    const outcome = await handlers.stripe(row);
    if (outcome?.completed) return { state: 'recovered', detail: outcome.status || 'completed' };
    if (outcome?.waiting) return { state: 'waiting', detail: outcome.status || 'processing' };
    return { state: 'terminal', detail: outcome?.status || 'terminal' };
}

function holdIsOver(row, now = Date.now()) {
    const until = new Date(row?.capacity_hold_until || row?.expires_at || 0).getTime();
    return !Number.isFinite(until) || until <= now;
}

// No payment is recorded for this order yet, so PayPal's own state decides: collect what the customer approved, activate what
// was already collected, and close what was never paid once its hold is over (an unpaid order still inside it may yet be paid).
async function recoverUncollectedPayPalPayment(row, handlers, { now = Date.now() } = {}) {
    let order;
    try {
        order = await handlers.paypalPaymentOrder(row);
    } catch (error) {
        if (!paypalResourceNotFound(error)) throw error;
        if (!holdIsOver(row, now)) return { state: 'waiting', detail: 'PROVIDER_NOT_FOUND' };
        await handlers.markTerminal(row);
        return { state: 'terminal', detail: 'PROVIDER_NOT_FOUND' };
    }
    const status = String(order?.status || '').trim().toUpperCase();
    if (status === 'COMPLETED') {
        await handlers.paypalActivatePayment(row, order);
        return { state: 'recovered', detail: 'COMPLETED_PAYMENT' };
    }
    if (status === 'APPROVED' && now - new Date(row.created_at).getTime() <= PAYPAL_CAPTURE_WINDOW_HOURS * 3600000) {
        try {
            await handlers.paypalCapturePayment(row, order);
            return { state: 'recovered', detail: 'APPROVED_PAYMENT_COLLECTED' };
        } catch (error) {
            if (!paypal.captureDeclined(error)) throw error;
            // Declined card or lapsed approval: nothing was charged. Free the checkout so the customer can pay another way.
            await handlers.markTerminal(row);
            return { state: 'terminal', detail: 'CAPTURE_DECLINED' };
        }
    }
    if ((status === 'APPROVED' || PAYPAL_ORDER_UNPAID.has(status)) && holdIsOver(row, now)) {
        await handlers.markTerminal(row);
        return { state: 'terminal', detail: status };
    }
    return { state: 'waiting', detail: status || 'provider_pending' };
}

async function recoverPayPalPayment(row, handlers) {
    if (!row?.paid_capture_id) return recoverUncollectedPayPalPayment(row, handlers);
    const order = await handlers.paypalPaymentOrder(row);
    const status = providerLifecycleState.normalizeStatus('paypal',order?.status);
    if (status !== 'COMPLETED') {
        throw new Error(`PayPal checkout ${row.provider_checkout_id} has an authoritative capture locally but provider order is ${status || 'unknown'}.`);
    }
    const capture = order?.purchase_units?.[0]?.payments?.captures?.[0] || null;
    if (!capture?.id || paypal.paypalStatus(capture.status) !== 'COMPLETED') {
        throw new Error(`PayPal checkout ${row.provider_checkout_id} is completed but its completed capture is missing.`);
    }
    if (String(capture.id) !== String(row.paid_capture_id)) {
        throw new Error(`PayPal checkout ${row.provider_checkout_id} capture does not match the authoritative local payment.`);
    }
    await handlers.paypalActivatePayment(row, order);
    return { state: 'recovered', detail: 'COMPLETED_PAYMENT' };
}

async function recoverPayPal(row, handlers) {
    if (row.checkout_mode === 'payment') return recoverPayPalPayment(row, handlers);

    let synced;
    try {
        synced = await handlers.paypalStatus(row);
    } catch (error) {
        const localState = String(row?.state || '').trim().toLowerCase();

        // An attached PayPal checkout that has already been abandoned locally
        // must not poison recovery forever when PayPal confirms that the
        // provider resource no longer exists. provider-http already attempts
        // the legacy billing-agreement API before surfacing the final error.
        //
        // Keep open/failed checkouts visible: a 404 there can indicate a
        // credential, environment or configuration mismatch rather than a
        // genuinely abandoned checkout.
        if (PAYPAL_LOCALLY_ABANDONED.has(localState) && paypalResourceNotFound(error)) {
            await handlers.markTerminal(row);
            return { state: 'terminal', detail: 'PROVIDER_NOT_FOUND' };
        }

        throw error;
    }

    const providerStatus = providerLifecycleState.normalizeStatus('paypal',synced?.providerStatus || synced?.subscription?.status);

    // If a local subscription already exists, the provider checkout did settle at
    // some point. Re-run canonical activation for a live provider so checkout
    // completion is repaired; otherwise preserve the existing provider truth and
    // close the checkout as completed instead of pretending the purchase vanished.
    if (synced?.row) {
        if (PAYPAL_RECOVERABLE.has(providerStatus)) {
            await handlers.paypalActivate(row);
        } else {
            await handlers.markCompleted(row);
        }
        return { state: 'recovered', detail: providerStatus || 'local_subscription_present' };
    }

    if (PAYPAL_RECOVERABLE.has(providerStatus)) {
        await handlers.paypalActivate(row);
        return { state: 'recovered', detail: providerStatus };
    }

    if (PAYPAL_TERMINAL.has(providerStatus)) {
        await handlers.markTerminal(row);
        return { state: 'terminal', detail: providerStatus };
    }

    // APPROVAL_PENDING / APPROVED must never be treated as paid access merely
    // because a local checkout exists. The normal PayPal activation event or a
    // later recovery pass will settle it once PayPal reports ACTIVE.
    return { state: 'waiting', detail: providerStatus || 'provider_pending' };
}

async function run({ limit = DEFAULT_LIMIT, handlers = null, checkoutIntentIds = null, ignoreLookback = false } = {}) {
    const rows = await candidates({ limit, checkoutIntentIds, ignoreLookback });
    const activeHandlers = handlers || defaultHandlers();
    const summary = {
        total: rows.length,
        processed: 0,
        recovered: 0,
        waiting: 0,
        terminal: 0,
        failed: 0,
        failures: []
    };

    for (const row of rows) {
        summary.processed += 1;
        try {
            const result = row.provider === 'stripe'
                ? await recoverStripe(row, activeHandlers)
                : await recoverPayPal(row, activeHandlers);
            summary[result.state] = Number(summary[result.state] || 0) + 1;
        } catch (error) {
            // An approved/active PayPal agreement whose first payment is not visible yet is waiting, not failing: the next
            // recovery pass activates it once the collected payment appears.
            if (error?.code === 'PAYPAL_FIRST_PAYMENT_PENDING') {
                summary.waiting += 1;
                continue;
            }
            summary.failed += 1;
            summary.failures.push({
                checkoutIntentId: row.id,
                provider: row.provider,
                providerCheckoutId: row.provider_checkout_id,
                error: String(error?.message || error).slice(0, 500)
            });
        }
    }

    if (summary.failed) summary.warning = failureWarning(summary.failures);
    return summary;
}

module.exports = {
    DEFAULT_LIMIT,
    MAX_LIMIT,
    LOOKBACK_DAYS,
    PAYPAL_ORDER_SETTLE_MINUTES,
    PAYPAL_CAPTURE_WINDOW_HOURS,
    PAYPAL_RECOVERABLE,
    PAYPAL_TERMINAL,
    PAYPAL_LOCALLY_ABANDONED,
    paypalResourceNotFound,
    clampLimit,
    failureWarning,
    candidates,
    recoverStripe,
    recoverPayPalPayment,
    recoverUncollectedPayPalPayment,
    recoverPayPal,
    run
};
