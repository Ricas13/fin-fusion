'use strict';

// Times shown or emailed to people use the timezone chosen under Settings, never the server's own clock setting.
const operations = require('./operations-settings');

let cached = { timeZone: operations.DEFAULTS.timezone, at: 0 };

async function timeZone() {
    if (Date.now() - cached.at > 60000) {
        const settings = await operations.get().catch(() => null);
        cached = { timeZone: settings?.timezone || cached.timeZone, at: Date.now() };
    }
    return cached.timeZone;
}

function format(value, zone, options) {
    const date = value ? new Date(value) : null;
    if (!date || !Number.isFinite(date.getTime())) return '';
    return new Intl.DateTimeFormat('en-GB', { ...options, timeZone: zone }).format(date);
}

async function formatDate(value) {
    return format(value, await timeZone(), { weekday: 'long', day: 'numeric', month: 'long' });
}

async function formatDateTime(value) {
    return format(value, await timeZone(), { weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZoneName: 'short' });
}

module.exports = { timeZone, format, formatDate, formatDateTime };
