'use strict';

// Shared rule for the admin review queues: when does a past-due recurring subscription need an operator?
// While Stripe is still retrying a recent failed renewal and access is already held, there is nothing to do,
// so the review is deferred. Anything that cannot be proven stays flagged. Display and queue policy only:
// it never changes access, holds, incidents or provider state. Pure module with no requires, so read-only
// surfaces can use it without loading the billing/lifecycle stack.

const PAST_DUE_REVIEW_AFTER_DAYS = 21;
if (!Number.isInteger(PAST_DUE_REVIEW_AFTER_DAYS) || PAST_DUE_REVIEW_AFTER_DAYS < 1) throw new Error('PAST_DUE_REVIEW_AFTER_DAYS must be a positive integer.');

// Raw provider statuses that mean "still retrying". Stripe 'unpaid' and 'incomplete' also map to local
// past_due but are not retries. PayPal is deliberately absent and always stays flagged.
const DEFERRABLE_PROVIDER_STATUSES = Object.freeze({ stripe: Object.freeze(['past_due']) });

function alias(value) {
    if (typeof value !== 'string' || !/^[a-z_][a-z0-9_]*$/.test(value)) throw new Error('Invalid SQL alias for past-due review policy.');
    return value;
}
function openHoldSql(s) {
    return `FROM customer_access_holds h WHERE h.customer_id=${s}.customer_id AND h.hold_type='payment_delinquency' AND h.released_at IS NULL AND h.source_key=${s}.source||':'||${s}.provider_subscription_id`;
}
function openIncidentSql(s) {
    return `FROM payment_incidents pi WHERE pi.provider=${s}.source AND pi.provider_subscription_id=${s}.provider_subscription_id AND pi.incident_type='failed_renewal' AND pi.incident_status='open'`;
}

// Built only from EXISTS / NOT EXISTS and wrapped in COALESCE(...,FALSE): a NULL here would silently
// drop a row from every "needs review" filter.
function reviewDeferredSql({ sub = 's', sync = 'ps' } = {}) {
    const s = alias(sub), ps = alias(sync), cutoff = `NOW()-INTERVAL '${PAST_DUE_REVIEW_AFTER_DAYS} days'`;
    const providers = Object.entries(DEFERRABLE_PROVIDER_STATUSES)
        .map(([provider, statuses]) => `(${s}.source='${provider}' AND LOWER(BTRIM(COALESCE(${ps}.remote_status,''))) IN(${statuses.map(status => `'${status}'`).join(',')}))`)
        .join(' OR ');
    return `COALESCE((
        ${s}.status='past_due' AND COALESCE(${s}.cancel_at_period_end,FALSE)=FALSE
        AND NULLIF(BTRIM(${ps}.last_error),'') IS NULL
        AND (${providers})
        AND ${s}.provider_subscription_id=BTRIM(${s}.provider_subscription_id)
        AND ${s}.provider_subscription_id ~* '^sub_'
        AND EXISTS(SELECT 1 ${openHoldSql(s)} AND h.created_at>${cutoff})
        AND EXISTS(SELECT 1 ${openIncidentSql(s)})
        AND NOT EXISTS(SELECT 1 ${openIncidentSql(s)} AND pi.created_at<=${cutoff})
        AND NOT EXISTS(SELECT 1 FROM customer_entitlement_overrides o WHERE o.customer_id=${s}.customer_id AND o.permanent_access=TRUE AND o.revoked_at IS NULL)
    ),FALSE)`;
}
function pastDueNeedsReviewSql(aliases = {}) {
    const s = alias(aliases.sub ?? 's');
    return `(${s}.status='past_due' AND COALESCE(${s}.cancel_at_period_end,FALSE)=FALSE AND NOT ${reviewDeferredSql(aliases)})`;
}
// An open failed-renewal incident whose own, non-superseded subscription is currently deferred. Unmapped
// incidents never match. Same NULL rule as above: anything unproven counts as work.
function retryingIncidentSql({ incident = 'inc' } = {}) {
    const i = alias(incident);
    return `COALESCE((
        ${i}.incident_type='failed_renewal' AND ${i}.incident_status='open' AND ${i}.resolved_at IS NULL AND ${i}.scope<>'unresolved'
        AND EXISTS(SELECT 1 FROM subscriptions s LEFT JOIN subscription_provider_sync ps ON ps.subscription_id=s.id
            WHERE s.source=${i}.provider AND s.provider_subscription_id=${i}.provider_subscription_id AND s.customer_id=${i}.customer_id
              AND s.superseded_by IS NULL AND ${reviewDeferredSql()})
    ),FALSE)`;
}
// Display only: the earlier of the active hold and the oldest open failed-renewal incident.
function pastDueSinceSql({ sub = 's' } = {}) {
    const s = alias(sub);
    return `LEAST((SELECT MIN(h.created_at) ${openHoldSql(s)}),(SELECT MIN(pi.created_at) ${openIncidentSql(s)}))`;
}

// A row without the deferred flag stays flagged.
function pastDueReviewDeferred(row) {
    return row?.past_due_review_deferred === true;
}
function pastDueNeedsReview(row) {
    return row?.status === 'past_due' && !row.cancel_at_period_end && !pastDueReviewDeferred(row);
}
function reviewFrom(since) {
    const start = since ? new Date(since) : null;
    if (!start || Number.isNaN(start.getTime())) return null;
    return new Date(start.getTime() + PAST_DUE_REVIEW_AFTER_DAYS * 24 * 60 * 60 * 1000);
}

module.exports = Object.freeze({ PAST_DUE_REVIEW_AFTER_DAYS, DEFERRABLE_PROVIDER_STATUSES, reviewDeferredSql, pastDueNeedsReviewSql, retryingIncidentSql, pastDueSinceSql, pastDueReviewDeferred, pastDueNeedsReview, reviewFrom });
