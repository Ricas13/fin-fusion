'use strict';

// Reads what the host's availability watchdog has to report, one line each, and queues one message to the site owner. It runs inside
// the automation container, so it uses the notification channels and recipients already set up in the admin area.
require('dotenv').config();
const crypto = require('crypto');
const { getPool } = require('../src/db');
const notificationDispatch = require('../src/integrations/notification-dispatch');

async function report(text, { dispatch = notificationDispatch.dispatch } = {}) {
    const lines = String(text || '').split('\n').map(line => line.trim()).filter(Boolean).slice(-50);
    if (!lines.length) return null;
    const body = lines.join('\n').slice(0, 5000);
    // Chat messages show only the subject, so it says both what happened and how it stands now.
    const plain = lines.map(line => line.replace(/^\S+ UTC: /, ''));
    const subject = [...new Set([plain[0], plain[plain.length - 1]])].join(' ');
    const result = await dispatch({
        eventType: 'operations.watchdog',
        customerId: null,
        subject: subject.slice(0, 280),
        text: body,
        dedupeKey: `watchdog:${crypto.createHash('sha256').update(body).digest('hex').slice(0, 40)}`
    });
    if (result?.errors?.length) throw new Error(result.errors.join('; '));
    return result;
}

module.exports = { report };

if (require.main === module) {
    const deadline = setTimeout(() => { console.error('Watchdog alert timed out.'); process.exit(1); }, 15000);
    let input = '';
    process.stdin.on('data', chunk => { input += chunk; });
    process.stdin.on('end', () => report(input)
        .then(() => getPool().end())
        .then(() => { clearTimeout(deadline); process.exit(0); })
        .catch(error => { console.error('Watchdog alert failed:', error.message); process.exit(1); }));
}
