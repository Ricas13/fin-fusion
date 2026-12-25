'use strict';

const { query } = require('../db');
const notificationDispatch = require('../integrations/notification-dispatch');
const freeReclaim = require('../entitlements/free-reclaim');
const siteTime = require('../platform/site-time');

const HOUR = 3600000;
const USAGE_WARNING_HOURS = 48;
const FIRST_PLAY_WARNING_HOURS = 24;
const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

// What this customer still has to do, and by when, if that moment is close. Null when no email is due.
function warningDue(row, now = Date.now()) {
    if (!row || row.eligible || row.admin_protected || row.legacy_safety_window || row.currently_playing) return null;
    const policy = row.policy || {};
    if (!policy.enabled || policy.dryRun || String(row.admin_jellyfin_mode || '') === 'admin_removed') return null;
    if (!row.has_playback) {
        const start = new Date(row.allocation_start_at || NaN).getTime();
        const graceMs = policy.firstPlaybackGraceDays * 24 * HOUR;
        const deadline = start + graceMs;
        const lead = Math.min(FIRST_PLAY_WARNING_HOURS * HOUR, graceMs / 2);
        if (!Number.isFinite(deadline) || deadline <= now || deadline - now > lead) return null;
        return { kind: 'first_play', deadline: new Date(deadline) };
    }
    const deadline = new Date(row.usage_deadline_at || NaN).getTime();
    const missing = policy.minimumPlaybackMinutes * 60 - Number(row.target_seconds || 0);
    const lead = Math.min(USAGE_WARNING_HOURS * HOUR, policy.playbackWindowDays * 24 * HOUR / 2);
    if (missing <= 0 || !Number.isFinite(deadline) || deadline <= now || deadline - now > lead) return null;
    return { kind: 'usage', deadline: new Date(deadline), minutesLeft: Math.ceil(missing / 60) };
}

function warningText(due, policy, when) {
    if (due.kind === 'first_play') {
        return {
            subject: `Play something by ${when} to keep your Free Server place`,
            text: `You have a Free Server place but have not watched anything yet. Places are limited, so a new one is kept only if it is used within ${plural(policy.firstPlaybackGraceDays, 'day')}.\n\nPlay anything on the Free Server before ${when} and your place is yours to keep.`
        };
    }
    const minutes = plural(due.minutesLeft, 'more minute');
    return {
        subject: `Watch ${minutes} by ${when} to keep your Free Server place`,
        text: `Free Server places are limited, so each one needs at least ${plural(policy.minimumPlaybackMinutes, 'minute')} of watching every ${plural(policy.playbackWindowDays, 'day')}.\n\nYou need ${minutes} before ${when}. After that your place could go to someone who is waiting.`
    };
}

// One warning per customer per deadline. The audit row is both the record and the reason it is never repeated.
async function warnAtRisk(rows, { dispatch = notificationDispatch.dispatch, now = Date.now() } = {}) {
    const summary = { warned: 0, failed: 0 };
    const due = (rows || []).map(row => ({ row, due: warningDue(row, now) })).filter(item => item.due);
    if (!due.length) return summary;
    const sent = new Set((await query(`
        SELECT entity_id,metadata->>'deadline' AS deadline FROM audit_log
        WHERE action='customer.inactivity.warned' AND entity_type='customer' AND created_at>NOW()-INTERVAL '7 days'
          AND entity_id=ANY($1::text[])
    `, [due.map(item => String(item.row.customer_id))])).rows.map(item => `${item.entity_id}:${item.deadline}`));
    for (const { row, due: warning } of due) {
        const deadline = warning.deadline.toISOString();
        if (sent.has(`${row.customer_id}:${deadline}`)) continue;
        try {
            const message = warningText(warning, row.policy, await siteTime.formatDateTime(warning.deadline));
            const delivery = await dispatch({ eventType: 'customer.free_server.warning', customerId: row.customer_id, ...message, dedupeKey: `free-server-warning:${row.subscription_id}:${deadline}`, forceEmail: true });
            if (delivery?.errors?.length) throw new Error(delivery.errors.join('; '));
            await query(`INSERT INTO audit_log(action,entity_type,entity_id,metadata) VALUES('customer.inactivity.warned','customer',$1,$2::jsonb)`, [
                String(row.customer_id), JSON.stringify({ subscriptionId: row.subscription_id, kind: warning.kind, deadline, minutesLeft: warning.minutesLeft || null, emailed: Boolean(delivery?.email) })
            ]);
            summary.warned += 1;
        } catch (error) {
            summary.failed += 1;
            console.error('Free Server inactivity warning failed:', { customerId: row.customer_id, error: String(error?.message || error).slice(0, 500) });
        }
    }
    return summary;
}

function removalReason(metadata = {}) {
    const policy = metadata.policy || {};
    if (metadata.rule === 'first_play') return `nothing was played in the first ${plural(policy.firstPlaybackGraceDays, 'day')}`;
    if (metadata.rule === 'usage') return `you watched ${plural(Number(metadata.playbackMinutes || 0), 'minute')}, and each place needs at least ${plural(policy.minimumPlaybackMinutes, 'minute')} every ${plural(policy.playbackWindowDays, 'day')}`;
    return 'it was not being used enough';
}

// The email a customer gets when their place has ended.
async function removalMessage(customerId, metadata = {}) {
    const { blockedUntil } = await freeReclaim.status(customerId);
    const back = blockedUntil
        ? `Because this has happened before, you can take a new place from ${await siteTime.formatDate(blockedUntil)}.`
        : 'You can take a new place, or join the waiting list if it is full, from your account at any time.';
    return {
        subject: 'Your Free Server place has ended',
        text: `Your Free Server place has ended because ${removalReason(metadata)}. Free places are limited, so unused ones go to people who are waiting.\n\nYour account is still open and nothing else has changed. ${back}\n\nIf you think this is a mistake, please contact us and we will look into it.`
    };
}

async function placeReady(customerId, { dispatch = notificationDispatch.dispatch } = {}) {
    const row = (await query(`SELECT id FROM subscriptions WHERE customer_id=$1 AND source='free_claim' AND superseded_by IS NULL ORDER BY created_at DESC LIMIT 1`, [customerId])).rows[0];
    return dispatch({
        eventType: 'customer.free_server.place_ready',
        customerId,
        subject: 'Your Free Server place is ready',
        text: 'A Free Server place opened up and, as you were next on the waiting list, it is now yours.\n\nYour sign-in details are in your account. Play something in the next few days to keep the place.',
        dedupeKey: `free-server-place-ready:${row?.id || customerId}`,
        forceEmail: true
    });
}

module.exports = { USAGE_WARNING_HOURS, FIRST_PLAY_WARNING_HOURS, warningDue, warningText, warnAtRisk, removalReason, removalMessage, placeReady };
