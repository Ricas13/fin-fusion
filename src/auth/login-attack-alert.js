'use strict';

const { query } = require('../db');

const EVENT_TYPE = 'security.login.attack';
const BURST_LIMIT = 10;
const BURST_MINUTES = 15;
const ALERT_BUCKET_MS = 60 * 60 * 1000;
// Characters and phrases that never belong in a username or email address.
const PROBE = /[<>"`;\\(){}|\r\n]|--|\/\*|\.\.\/|'\s*(?:(?:or|and|union)\b|=)|\bunion\b.+\bselect\b|\b(?:or|and)\b\s+['\d]+\s*=/i;

function looksLikeProbe(identity) {
    return PROBE.test(String(identity || ''));
}

function message(kind, count) {
    if (kind === 'probe') return {
        subject: 'Attack attempt on the admin sign-in page',
        text: 'Someone tried to sign in to the admin page using attack code instead of a username. The sign-in was refused. If this was not a test you arranged, check the sign-in history and turn on two-step sign-in for every admin.'
    };
    return {
        subject: 'Repeated failed admin sign-ins',
        text: `There were ${count} failed admin sign-ins in the last ${BURST_MINUTES} minutes. All of them were refused. If this was not you, check the sign-in history and turn on two-step sign-in for every admin.`
    };
}

async function detect(identity) {
    if (looksLikeProbe(identity)) return { kind: 'probe', count: 1 };
    const result = await query(`
        SELECT COUNT(*)::int AS failures
        FROM auth_events
        WHERE success=FALSE
          AND event_type IN ('login.password_failed','login.account_locked','login.inactive_account')
          AND created_at>NOW()-($1::int*INTERVAL '1 minute')
    `, [BURST_MINUTES]);
    const count = Number(result.rows[0]?.failures || 0);
    return count >= BURST_LIMIT ? { kind: 'burst', count } : null;
}

// Never delays or fails a sign-in response; one alert of each kind per hour.
async function observe(identity) {
    try {
        const found = await detect(identity);
        if (!found) return null;
        const { subject, text } = message(found.kind, found.count);
        return await require('../integrations/notification-dispatch').dispatch({
            eventType: EVENT_TYPE,
            subject,
            text,
            adminSubject: subject,
            adminText: text,
            dedupeKey: `login-attack:${found.kind}:${Math.floor(Date.now() / ALERT_BUCKET_MS)}`
        });
    } catch (error) {
        console.error('Admin sign-in alert could not be queued:', String(error?.message || error).replace(/[\r\n\t]+/g, ' ').slice(0, 300));
        return null;
    }
}

module.exports = { EVENT_TYPE, BURST_LIMIT, BURST_MINUTES, looksLikeProbe, detect, observe };
