'use strict';

const { query } = require('../db');
const lifecyclePolicy = require('./jellyfin-lifecycle-policy');

// Someone removed from the Free Server for inactivity can come straight back the first time. Being removed again within 90 days
// means others were waiting for a place that was not used, so from then on there is a short wait after each removal.
const LOOKBACK_DAYS = 90;
const REMOVALS_BEFORE_WAIT = 2;

async function status(customerId, { db = query, now = Date.now(), policy = null } = {}) {
    const cfg = policy || await lifecyclePolicy.get();
    if (!customerId || !cfg.reclaimCooldownDays) return { removals: 0, blockedUntil: null };
    const row = (await db(`
        SELECT COUNT(DISTINCT COALESCE(metadata->>'subscriptionId',id::text))::int AS removals, MAX(created_at) AS last_removed_at
        FROM audit_log
        WHERE entity_type='customer' AND entity_id=$1::text
          AND action IN ('customer.inactivity.remove_jellyfin','customer.inactivity.finalize_free_plan')
          AND created_at>NOW()-make_interval(days=>$2)
    `, [customerId, LOOKBACK_DAYS])).rows[0];
    const removals = Number(row?.removals || 0);
    const until = removals >= REMOVALS_BEFORE_WAIT
        ? new Date(new Date(row.last_removed_at).getTime() + cfg.reclaimCooldownDays * 86400000)
        : null;
    return { removals, blockedUntil: until && until.getTime() > now ? until : null };
}

async function assertAllowed(customerId, options) {
    const { blockedUntil } = await status(customerId, options);
    if (!blockedUntil) return;
    const { formatDate } = require('../platform/site-time');
    const error = new Error(`Your Free Server place ended more than once because it was not being used, so there is a short wait before you can take another. You can come back from ${await formatDate(blockedUntil)}.`);
    error.code = 'FREE_RECLAIM_WAIT';
    error.expose = true;
    error.status = 409;
    throw error;
}

module.exports = { LOOKBACK_DAYS, REMOVALS_BEFORE_WAIT, status, assertAllowed };
