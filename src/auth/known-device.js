'use strict';

const crypto = require('crypto');
const loginRateLimit = require('../security/login-rate-limit');

// A browser that has completed a full staff sign-in carries a signed marker.
// It is not a credential: the password and second factor are still required.
// It only means that failures caused by somebody else cannot keep this browser
// out, because the browser is held to its own small failure allowance instead.
const COOKIE = 'cf_known_device';
const LIFETIME_SECONDS = 90 * 24 * 60 * 60;
const FAILURE_LIMIT = Math.max(3, Math.min(10, Number(process.env.AUTH_FAILURE_LIMIT || 5)));
const WINDOW_MS = Math.max(5, Math.min(60, Number(process.env.AUTH_LOCK_MINUTES || 15))) * 60 * 1000;

function secret() {
    return String(process.env.SESSION_SECRET || '');
}

function signature(payload) {
    return crypto.createHmac('sha256', secret()).update(`staff-known-device:v1:${payload}`).digest('base64url');
}

function create(user, nowMs = Date.now()) {
    if (!secret() || !user?.id) return null;
    const expires = Math.floor(nowMs / 1000) + LIFETIME_SECONDS;
    const payload = [user.id, Number(user.session_version || 0), expires, crypto.randomBytes(16).toString('hex')].join('.');
    return `${payload}.${signature(payload)}`;
}

function cookieValue(req) {
    for (const part of String(req?.headers?.cookie || '').split(';')) {
        const at = part.indexOf('=');
        if (at > 0 && part.slice(0, at).trim() === COOKIE) return part.slice(at + 1).trim();
    }
    return '';
}

function read(req, user, nowMs = Date.now()) {
    const parts = cookieValue(req).split('.');
    if (!secret() || !user?.id || parts.length !== 5) return null;
    const [userId, version, expires, device, supplied] = parts;
    const expected = Buffer.from(signature([userId, version, expires, device].join('.')));
    const actual = Buffer.from(supplied);
    if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) return null;
    if (userId !== String(user.id) || Number(version) !== Number(user.session_version || 0)) return null;
    if (!(Number(expires) * 1000 > nowMs)) return null;
    return device;
}

function bucket(device) {
    return `staff-known-device:${device}`;
}

// Taken before the password or code is checked, so attempts sent in parallel cannot exceed the allowance.
async function reserve(req, user) {
    const device = read(req, user);
    if (!device) return null;
    const attempt = await loginRateLimit.consumeLoginAttempt(bucket(device), { windowMs: WINDOW_MS, maxAttempts: FAILURE_LIMIT });
    return attempt.allowed ? device : null;
}

async function recordFailure(device) {
    if (device) await loginRateLimit.consumeLoginAttempt(bucket(device), { windowMs: WINDOW_MS, maxAttempts: FAILURE_LIMIT });
}

function remember(req, user) {
    const value = create(user);
    if (!value || typeof req?.res?.cookie !== 'function') return false;
    const production = String(process.env.NODE_ENV || '').toLowerCase() === 'production';
    req.res.cookie(COOKIE, value, {
        httpOnly: true,
        sameSite: 'lax',
        secure: process.env.COOKIE_SECURE ? process.env.COOKIE_SECURE === 'true' : production,
        path: '/',
        maxAge: LIFETIME_SECONDS * 1000
    });
    return true;
}

module.exports = { COOKIE, FAILURE_LIMIT, create, read, reserve, recordFailure, remember };
