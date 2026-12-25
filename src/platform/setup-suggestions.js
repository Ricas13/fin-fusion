'use strict';

// Safety settings that are off until the owner decides. They are never switched on for them: off-server backups need the owner's own
// storage, compulsory two-step sign-in could lock staff out, and stopping streams affects customers. Each one is suggested once, and
// acknowledging it on the Needs Attention page keeps things as they are.
const { query } = require('../db');
const runtimeSettings = require('./runtime-settings');
const streamPolicy = require('../jellyfin/stream-policy-settings');

const WATCHED_DAYS = 30;

async function list(env = process.env) {
    const [, policy, facts] = await Promise.all([
        runtimeSettings.ensureLoaded(),
        streamPolicy.get(),
        query(`SELECT
            (SELECT COUNT(*)::int FROM app_users WHERE role='admin' AND active=TRUE AND totp_enabled IS NOT TRUE) admins_without_code,
            (SELECT COUNT(DISTINCT customer_id)::int FROM stream_policy_events
             WHERE decision='would_stop' AND created_at>NOW()-($1::int*INTERVAL '1 day')) customers_over_limit,
            (SELECT COUNT(*)::int FROM customers) customers`, [WATCHED_DAYS])
    ]);
    const { admins_without_code: withoutCode, customers_over_limit: overLimit, customers } = facts.rows[0];
    const suggestions = [];
    if (customers > 0 && !['1', 'true', 'yes', 'on'].includes(String(env.BACKUP_OFFSITE_ENABLED || '').trim().toLowerCase())) {
        suggestions.push({
            key: 'offsite-backups', area: 'Backups', href: '/admin/backups', actionLabel: 'Open backups',
            title: 'Backups are only kept on this server',
            detail: 'If the server is lost, its backups are lost with it. Set BACKUP_OFFSITE_ENABLED and the storage settings below it in .env to send an encrypted copy elsewhere.'
        });
    }
    if (withoutCode > 0 && !runtimeSettings.requireAdminTwoFactor()) {
        suggestions.push({
            key: 'admin-two-step', area: 'Security', href: '/admin/security', actionLabel: 'Open security',
            title: `${withoutCode} admin ${withoutCode === 1 ? 'account signs' : 'accounts sign'} in with only a password`,
            detail: 'Admins can see and change every customer. Set up two-step sign-in for each admin account first, then make it compulsory.'
        });
    }
    if (overLimit > 0 && policy.mode !== 'enforce') {
        suggestions.push({
            key: 'stream-limits', area: 'Activity', href: '/admin/activity', actionLabel: 'Open activity',
            title: 'Stream limits are watched but not applied',
            detail: `${overLimit} ${overLimit === 1 ? 'customer' : 'customers'} went over their plan's stream limit in the last ${WATCHED_DAYS} days and nothing was stopped. Check who they are before deciding whether to apply the limits.`
        });
    }
    return suggestions;
}

module.exports = { list };
