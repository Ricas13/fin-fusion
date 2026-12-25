'use strict';

// Runs the assembled site against a real database: how long people stay signed in, that a waiting person's email is sent at once,
// that dates follow the timezone chosen in Settings, and that an update never leaves a browser with an old stylesheet.
process.env.NODE_ENV = 'production';
process.env.COOKIE_SECURE = 'false';
process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'customer-experience-smoke-secret-0123456789abcdef';
process.env.CAPTAINFIN_BUILD_SHA = 'release-one';
require('dotenv').config();
const assert = require('assert');
const http = require('http');
const bcrypt = require('bcryptjs');
const { runDbSmoke, unique } = require('./test-fixture');
const { query } = require('../src/db');
const operations = require('../src/platform/operations-settings');
const siteTime = require('../src/platform/site-time');
const staticAssets = require('../src/platform/static-assets');
const templates = require('../src/integrations/notification-templates');
const emailSettings = require('../src/integrations/email-settings');
const outbox = require('../src/integrations/email-outbox');
const { createApplication } = require('../src/application');

const DAY = 86400000;
let port;
function request(method, path, { cookie = '', form = null } = {}) {
    const body = form ? new URLSearchParams(form).toString() : '';
    return new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, method, path, headers: { Host: 'portal.example.test', Origin: 'https://portal.example.test', 'X-Forwarded-Proto': 'https', Cookie: cookie, ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) } : {}) } }, res => {
            let text = '';
            res.on('data', chunk => { text += chunk; });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
        });
        req.on('error', reject);
        req.end(body);
    });
}
const sessionCookie = response => (response.headers['set-cookie'] || []).find(value => value.startsWith('steamfusion.sid')) || '';
const daysLeft = cookie => (new Date(/Expires=([^;]+)/i.exec(cookie)[1]).getTime() - Date.now()) / DAY;

async function experience() {
    await operations.save({ ...operations.DEFAULTS, publicBaseUrl: 'https://portal.example.test', timezone: 'Europe/London' });
    const username = unique('stay').slice(0, 30);
    const user = (await query(`INSERT INTO app_users(username,email,password_hash,role,email_verified_at) VALUES($1,$2,$3,'customer',NOW()) RETURNING id`, [username, `${username}@example.invalid`, await bcrypt.hash('correct horse battery', 4)])).rows[0];
    await query(`INSERT INTO customers(user_id,display_name,email) VALUES($1,'Stay','${username}@example.invalid')`, [user.id]);
    const server = createApplication().listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    port = server.address().port;
    try {
        // Signing in lasts for the length chosen in Settings, and each visit after a day moves the end forward.
        const form = await request('GET', '/account/login');
        const login = await request('POST', '/account/login', { cookie: sessionCookie(form).split(';')[0], form: { identity: username, password: 'correct horse battery', _csrf: /name="_csrf" value="([^"]+)"/.exec(form.text)[1] } });
        assert.strictEqual(login.status, 302, login.text.slice(0, 300));
        const signedIn = sessionCookie(login);
        assert(Math.abs(daysLeft(signedIn) - 7) < 0.01, `signing in must last the configured 7 days, not ${daysLeft(signedIn)}`);
        const cookie = signedIn.split(';')[0];
        assert.strictEqual(sessionCookie(await request('GET', '/account/support', { cookie })), '', 'an ordinary visit on the same day changes nothing');
        await query(`UPDATE auth_sessions SET expires_at=NOW()+INTERVAL '2 days' WHERE user_id=$1`, [user.id]);
        await query(`UPDATE user_sessions SET expire=NOW()+INTERVAL '2 days'`);
        const later = await request('GET', '/account/support', { cookie });
        assert.strictEqual(later.status, 200);
        assert(Math.abs(daysLeft(sessionCookie(later)) - 7) < 0.01, 'a visit later in the week must move the browser cookie forward');
        const stored = (await query(`SELECT EXTRACT(EPOCH FROM expires_at-NOW())/86400 AS days FROM auth_sessions WHERE user_id=$1`, [user.id])).rows[0];
        assert(Math.abs(Number(stored.days) - 7) < 0.01, 'and the stored end with it');

        // Asking for access to be set up again contacts the media servers, so it is limited, and says so in plain words.
        const _csrf = /name="_csrf" value="([^"]+)"/.exec(later.text)[1];
        const retry = async () => decodeURIComponent((await request('POST', '/account/provisioning/retry', { cookie, form: { _csrf } })).headers.location);
        for (let i = 0; i < 10; i++) assert.doesNotMatch(await retry(), /Please wait a few minutes/);
        assert.match(await retry(), /Please wait a few minutes before trying again/);
        const confirm = () => request('POST', '/account/confirm-portal-password', { cookie, form: { token: 'x', _csrf } });
        for (let i = 0; i < 20; i++) assert.strictEqual((await confirm()).status, 400);
        assert.strictEqual((await confirm()).status, 429, 'confirmation links cannot be guessed at speed');

        await query(`UPDATE auth_sessions SET expires_at=NOW()-INTERVAL '1 minute' WHERE user_id=$1`, [user.id]);
        const expired = await request('GET', '/account/support', { cookie });
        assert.match(expired.headers.location || '', /session=expired/, 'a session that has ended must stay ended');

        // Every page asks for this release's files by name; only those are kept for good.
        const links = [...later.text.matchAll(/(?:href|src)="(\/(?:css|js)\/[^"]+)"/g)].map(match => match[1]);
        assert(links.length > 0);
        for (const link of links) assert(link.endsWith('?v=release-one'), `${link} must name the release`);
        assert.match((await request('GET', links[0])).headers['cache-control'], /immutable/);
        for (const other of [links[0].split('?')[0], links[0].replace('release-one', 'release-two')]) assert.match((await request('GET', other)).headers['cache-control'], /max-age=0, must-revalidate/, `${other} must be checked each time`);
        const once = staticAssets.versionLinks('<link href="/css/a.css"><script src="/js/b.js?v=x"></script><a href="https://cdn.test/js/c.js">', 'r1');
        assert.strictEqual(once, '<link href="/css/a.css?v=r1"><script src="/js/b.js?v=x"></script><a href="https://cdn.test/js/c.js">');
    } finally { await new Promise(resolve => server.close(resolve)); }

    // One setting decides every date shown, and changing it takes effect without a restart.
    const summer = '2026-07-01T23:30:00Z';
    assert.strictEqual(new Date(summer).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' }), '2 Jul 2026, 00:30');
    assert.strictEqual(templates.formatDate(summer), '2 Jul 2026');
    assert.strictEqual(templates.formatDate('2026-07-01'), '1 Jul 2026');
    await operations.patch({ timezone: 'America/New_York' });
    assert.strictEqual(new Date(summer).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' }), '1 Jul 2026, 19:30');
    assert.strictEqual(templates.formatDate('2026-07-01'), '1 Jul 2026', 'a calendar date must not slip a day');
    assert.match(await siteTime.formatDateTime(summer), /^Wednesday 1 July at 19:30/);

    // Mail someone is waiting for leaves at once; a failure goes back to the queue; everything else waits its turn.
    const sent = [];
    const send = emailSettings.send;
    const message = subject => ({ type: 'smoke', to: `${username}@example.invalid`, subject, text: 'Body' });
    const ordinary = await outbox.enqueue(message('Ordinary'));
    const urgent = await outbox.enqueue(message('Urgent'));
    await outbox.deliverSoon(urgent.id, async mail => { sent.push(mail.subject); });
    assert.deepStrictEqual(sent, ['Urgent']);
    const failing = await outbox.enqueue(message('Failing'));
    await outbox.deliverSoon(failing.id, async () => { throw new Error('smtp down'); });
    const states = Object.fromEntries((await query(`SELECT id::text,status,next_attempt_at>NOW() AS later FROM notification_outbox WHERE id::text=ANY($1::text[])`, [[ordinary.id, urgent.id, failing.id].map(String)])).rows.map(row => [row.id, row]));
    assert.strictEqual(states[ordinary.id].status, 'pending');
    assert.strictEqual(states[urgent.id].status, 'sent');
    assert.strictEqual(states[failing.id].status, 'failed');
    assert.strictEqual(states[failing.id].later, true);
    assert.strictEqual(emailSettings.send, send);
}

// The site address and timezone set here would otherwise stay set for the tests that share this database.
runDbSmoke('customer experience DB smoke', async () => {
    const before = (await query('SELECT setting_key,setting_value FROM platform_settings')).rows;
    try { await experience(); } finally {
        await query('DELETE FROM platform_settings WHERE NOT(setting_key=ANY($1::text[]))', [before.map(row => row.setting_key)]);
        for (const row of before) await query('UPDATE platform_settings SET setting_value=$2 WHERE setting_key=$1', [row.setting_key, row.setting_value]);
    }
});
