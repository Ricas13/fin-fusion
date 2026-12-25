'use strict';

const { query } = require('../db');

const RETRY_MINUTES = 15;

// Who is really in the queue: a place is only held for, and offered to, someone who can be given it. A banned or paused customer
// keeps their entry (and their turn) but must not hide an open place from everybody else.
const inQueue = entry => `${entry}.closed_at IS NULL
          AND EXISTS(SELECT 1 FROM customers waiting WHERE waiting.id=${entry}.customer_id AND waiting.access_paused_at IS NULL)
          AND NOT EXISTS(SELECT 1 FROM customer_bans ban WHERE ban.customer_id=${entry}.customer_id AND ban.revoked_at IS NULL)`;

function exposed(message, code) {
    const error = new Error(message);
    error.code = code;
    error.expose = true;
    error.status = 409;
    return error;
}

async function waitingCount(db = query) {
    return Number((await db(`SELECT COUNT(*)::int AS waiting FROM free_server_waitlist w WHERE ${inQueue('w')}`)).rows[0]?.waiting || 0);
}

// Everything a page needs to offer the right next step on the Free Server card.
async function statusFor(customerId, db = query) {
    if (!customerId) return { waiting: false, position: null, blockedUntil: null };
    const entry = (await db(`
        SELECT mine.joined_at,
               (SELECT COUNT(*)::int FROM free_server_waitlist other
                WHERE other.id=mine.id OR (${inQueue('other')} AND (other.joined_at,other.id)<(mine.joined_at,mine.id))) AS position
        FROM free_server_waitlist mine WHERE mine.customer_id=$1 AND mine.closed_at IS NULL
    `, [customerId])).rows[0] || null;
    const reclaim = await require('./free-reclaim').status(customerId, { db });
    return { waiting: Boolean(entry), position: entry?.position || null, joinedAt: entry?.joined_at || null, blockedUntil: reclaim.blockedUntil };
}

async function join(customerId) {
    const subscriptionState = require('./subscription-state');
    if (await subscriptionState.liveFreeJellyfinSubscription(customerId, { includeBlocked: true })) {
        throw exposed('You already have a Free Server place.', 'FREE_WAITLIST_HAS_ACCESS');
    }
    const banned = await query('SELECT 1 FROM customer_bans WHERE customer_id=$1 AND revoked_at IS NULL LIMIT 1', [customerId]);
    if (banned.rowCount) throw exposed('Free Access is not available for this account.', 'FREE_WAITLIST_UNAVAILABLE');
    await require('./free-reclaim').assertAllowed(customerId);
    await query(`INSERT INTO free_server_waitlist(customer_id) VALUES($1) ON CONFLICT (customer_id) WHERE closed_at IS NULL DO NOTHING`, [customerId]);
    return statusFor(customerId);
}

async function close(customerId, outcome, db = query) {
    const result = await db(`UPDATE free_server_waitlist SET closed_at=NOW(),outcome=$2 WHERE customer_id=$1 AND closed_at IS NULL`, [customerId, outcome]);
    return result.rowCount > 0;
}

// Gives open places to the customers who have waited longest. The claim itself is the ordinary one, so capacity, server choice and
// account creation are decided under the same locks as any other claim.
async function promote({ limit = 25, claim = null, openPlaces = null, notify = null } = {}) {
    const summary = { waiting: await waitingCount(), placed: 0, failed: 0 };
    if (!summary.waiting) return summary;
    const lifecycle = require('../payments/lifecycle');
    const plan = await require('../security/pending-registration').canonicalFreePlan({ query });
    if (!plan) return { ...summary, skipped: 'free_plan_not_available' };
    if (!claim) {
        try { await require('../payments/commerce-control').assertOpen(); }
        catch (_) { return { ...summary, skipped: 'commerce_paused' }; }
    }
    const placesOpen = openPlaces || (async () => {
        const state = await require('./public-free-capacity').usage(plan.id, query, { waiting: async () => 0 });
        return state.remaining == null ? Infinity : Number(state.remaining);
    });
    const claimPlace = claim || (customerId => lifecycle.claimFreePlan(customerId, plan.code, { waitlist: true }));
    const announce = notify || (customerId => require('../automation/free-server-notices').placeReady(customerId));

    const announcePlace = customerId => announce(customerId).catch(error => console.error('Free Server place-ready email failed.', { customerId, error: error.message }));

    let open = await placesOpen();
    if (open <= 0) return summary;
    const rows = (await query(`
        SELECT w.id,w.customer_id FROM free_server_waitlist w
        WHERE ${inQueue('w')} AND w.next_attempt_at<=NOW()
        ORDER BY w.joined_at,w.id LIMIT $1
    `, [Math.max(1, Math.min(200, Number(limit) || 25))])).rows;
    for (const row of rows) {
        if (open <= 0) break;
        try {
            await claimPlace(row.customer_id);
        } catch (error) {
            const message = String(error?.message || error).slice(0, 500);
            if (error?.code === 'PLAN_CAPACITY_EXHAUSTED' || error?.code === 'MEDIA_LOCATION_UNAVAILABLE' || /currently sold out/i.test(message)) break;
            // An earlier attempt was still finishing its setup. Once the account is really there, that attempt is this customer's place.
            if (/already have free access/i.test(message) && await require('../jellyfin/free-claim-readiness').hasReadyFreeAccount(row.customer_id)) {
                await close(row.customer_id, 'placed');
                await announcePlace(row.customer_id);
                continue;
            }
            if (/already been claimed/i.test(message)) { await close(row.customer_id, 'not_eligible'); continue; }
            summary.failed += 1;
            await query(`UPDATE free_server_waitlist SET last_error=$2,next_attempt_at=NOW()+make_interval(mins=>$3) WHERE id=$1`, [row.id, message, RETRY_MINUTES]);
            console.error('Free Server waiting-list place could not be given.', { customerId: row.customer_id, error: message });
            continue;
        }
        open -= 1;
        summary.placed += 1;
        await close(row.customer_id, 'placed');
        await announcePlace(row.customer_id);
    }
    return summary;
}

async function queue(limit = 20) {
    return (await query(`
        SELECT w.customer_id,w.joined_at,w.last_error,COALESCE(NULLIF(c.display_name,''),u.username,c.email,'Customer') AS customer_name
        FROM free_server_waitlist w JOIN customers c ON c.id=w.customer_id LEFT JOIN app_users u ON u.id=c.user_id
        WHERE ${inQueue('w')} ORDER BY w.joined_at,w.id LIMIT $1
    `, [limit])).rows;
}

module.exports = { RETRY_MINUTES, waitingCount, statusFor, join, close, promote, queue };
