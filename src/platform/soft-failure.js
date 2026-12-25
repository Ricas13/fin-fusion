'use strict';

// For work a page or job can carry on without. The caller still gets its fallback, but the reason is written to the log instead of
// disappearing. Each label is logged at most once a minute, so an outage does not bury everything else.
const QUIET_MS = 60000;
const MAX_LABELS = 1000;
const recent = new Map();

// One failure is one line, so text sent by someone else can never look like a log entry of its own.
function logText(error) {
    return String(error?.message || error).replace(/\n|\r/g, '');
}

function report(label, error, now = Date.now()) {
    const entry = recent.get(label);
    if (entry && now - entry.at < QUIET_MS) { entry.skipped += 1; return false; }
    if (!entry && recent.size >= MAX_LABELS) recent.delete(recent.keys().next().value);
    const repeated = entry?.skipped ? ` (and ${entry.skipped} more since)` : '';
    // An address in a message may carry a key; the log must not.
    const reason = logText(error).replace(/((?:key|token|secret|password)=)[^&\s]+/gi, '$1…').slice(0, 500);
    recent.set(label, { at: now, skipped: 0 });
    console.warn(`${label} failed, carrying on: ${reason}${repeated}`);
    return true;
}

// Usage: something().catch(soft('where and what', () => fallbackValue))
function soft(label, fallback = null) {
    return error => {
        report(label, error);
        return fallback ? fallback(error) : undefined;
    };
}

module.exports = { soft, report, logText };
