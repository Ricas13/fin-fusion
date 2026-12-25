'use strict';

// One timezone for every date the site shows or emails: the one chosen under Settings. The containers have no timezone of their
// own, so every page that formats a date without naming one used to print UTC. Setting it for the process covers all of them.
// Calculations are unaffected: they work on instants or on explicit UTC calendar dates (see src/finance/calendar-date.js).
const operations = require('./operations-settings');

const REFRESH_MS = 60000;
let checkedAt = 0;
let applied = '';

function use(zone) {
    if (!zone || zone === applied) return;
    process.env.TZ = zone;
    applied = zone;
}

async function apply({ force = false } = {}) {
    if (!force && Date.now() - checkedAt < REFRESH_MS) return applied;
    checkedAt = Date.now();
    try {
        // Read the stored value, not this process's copy: another process may have saved a new one.
        use((await operations.reload()).timezone);
    } catch (error) {
        console.warn('Site timezone could not be read:', error.message);
        use(applied || operations.DEFAULTS.timezone);
    }
    return applied;
}

async function format(value, options) {
    const date = value ? new Date(value) : null;
    if (!date || !Number.isFinite(date.getTime())) return '';
    return new Intl.DateTimeFormat('en-GB', { ...options, timeZone: await apply() || operations.DEFAULTS.timezone }).format(date);
}

const formatDate = value => format(value, { weekday: 'long', day: 'numeric', month: 'long' });
const formatDateTime = value => format(value, { weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZoneName: 'short' });

// Requests are served in the current site timezone, including straight after it is changed in Settings.
function middleware(_req, _res, next) {
    apply().then(() => next(), next);
}

module.exports = { apply, use, middleware, formatDate, formatDateTime };
