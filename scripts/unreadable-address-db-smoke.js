'use strict';

// Over real HTTP: a mistyped or damaged address is answered with "not found", never with "something went wrong on our end".
// Also covers three admin pages that answered with an error, a wrong figure or a missing log entry.
require('dotenv').config();
const { skipIfNoDatabase } = require('./smoke-db');
if (skipIfNoDatabase('unreadable address')) process.exit(0);
process.env.SESSION_SECRET ||= 'unreadable-address-session-secret-0123456789';
process.env.NODE_ENV ||= 'test';
const assert = require('assert');
const bcrypt = require('bcryptjs');
const { runDbSmoke, unique, fixtureCustomer } = require('./test-fixture');
const { query } = require('../src/db');
const runtimeSettings = require('../src/platform/runtime-settings');
const { createApplication } = require('../src/application');
const { commerceData } = require('../src/platform/admin-commerce');

const PASSWORD = 'Unreadable-Address-Pw!9';

function pagesWithAnId(app) {
    const found = new Set();
    (function walk(stack) {
        for (const layer of stack) {
            if (layer.route?.methods.get) for (const path of [].concat(layer.route.path)) { if (typeof path === 'string' && /:/.test(path)) found.add(path); }
            else if (layer.handle?.stack) walk(layer.handle.stack);
        }
    })(app._router.stack);
    return [...found];
}

runDbSmoke('unreadable address', async () => {
    const previous = (await query(`SELECT setting_value FROM platform_settings WHERE setting_key='platform'`)).rows[0]?.setting_value ?? null;
    await query(`INSERT INTO platform_settings(setting_key,setting_value) VALUES('platform','{"requireAdminTwoFactor":false}')
        ON CONFLICT(setting_key) DO UPDATE SET setting_value=COALESCE(platform_settings.setting_value,'{}'::jsonb)||'{"requireAdminTwoFactor":false}'::jsonb`);
    await runtimeSettings.reload();
    const username = unique('address').slice(0, 30), hash = await bcrypt.hash(PASSWORD, 4);
    const admin = (await query(`INSERT INTO app_users(username,email,password_hash,role,active,is_owner,password_changed_at,email_verified_at) VALUES($1,$2,$3,'admin',TRUE,TRUE,NOW(),NOW()) RETURNING id`, [username, `${username}@example.invalid`, hash])).rows[0].id;
    const app = createApplication(), server = await new Promise(resolve => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
    const base = `http://127.0.0.1:${server.address().port}`, cookies = new Map(), warn = console.warn;
    const request = async (path, { form = null, accept = 'text/html' } = {}) => {
        const response = await fetch(base + path, {
            method: form ? 'POST' : 'GET', redirect: 'manual', body: form ? new URLSearchParams(form).toString() : undefined,
            headers: { accept, cookie: [...cookies].map(pair => pair.join('=')).join('; '), ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) }
        });
        for (const header of response.headers.getSetCookie()) { const [name, ...value] = header.split(';')[0].split('='); cookies.set(name, value.join('=')); }
        return { status: response.status, location: decodeURIComponent(response.headers.get('location') || ''), text: await response.text() };
    };
    const tokenIn = page => page.text.match(/name="_csrf" value="([^"]+)"/)?.[1];
    try {
        console.warn = () => {}; // each of the many requests below is logged once, on purpose
        const signIn = await request('/login', { form: { _csrf: tokenIn(await request('/login')), username, identity: username, password: PASSWORD } });
        assert.strictEqual(signIn.status, 302, signIn.text.slice(0, 200));

        const pages = pagesWithAnId(app), broken = [];
        assert(pages.length > 50, `expected to find the pages that take an id, found ${pages.length}`);
        for (const page of pages) {
            const address = page.replace(/:(\w+)(\([^)]*\))?\??/g, (_all, _name, choices) => /^\((\w+(?:\|\w+)+)\)$/.exec(choices || '')?.[1].split('|')[0] || 'notauuid');
            const answer = await request(address);
            if (answer.status >= 500) broken.push(`${address} answered ${answer.status}`);
        }
        assert.deepStrictEqual(broken, [], 'an id that is not an id must not look like a fault of the shop');

        for (const address of ['/admin/users?page=99999999999999999999', '/admin/tickets?q=%00', '/admin/users/export?q=%00', '/account/support/%E0%A4%A', '/claim/%E0%A4%A', '/admin/plans/%E0%A4%A/edit']) {
            const answer = await request(address);
            assert.strictEqual(answer.status, 404, address);
            assert.match(answer.text, /We could not find that page/, address);
        }
        const json = await request('/admin/users/notauuid/manage/context', { accept: 'application/json' });
        assert.strictEqual(json.status, 404);
        assert.strictEqual(JSON.parse(json.text).error, 'We could not find that page.', 'a script gets an answer it can read');
        assert.strictEqual((await request('/admin/media-controls/server/11111111-1111-4111-8111-111111111111/state')).status, 404);

        const customer = (await fixtureCustomer({ query })).id;
        const change = await request(`/admin/users/${customer}/change-plan`);
        assert.strictEqual(change.status, 303);
        assert.match(change.location, /Choose the subscription this action should change/, 'the administrator is told what to choose');

        const token = tokenIn(await request('/admin/discounts'));
        const codes = await request('/admin/security/recovery/regenerate', { form: { _csrf: token, code: '000000' } });
        assert.match(codes.location, /Two-factor authentication is not enabled/);

        await query(`INSERT INTO affiliate_credit_ledger(customer_id,currency,amount_minor,entry_type,state) VALUES($1,'GBP',7654321,'earned','available')`, [customer]);
        const earned = (await commerceData()).affiliateActivity.find(row => row.currency === 'GBP');
        assert(Number(earned.earned_minor) >= 7654321, 'affiliate credit earned in the last 30 days must be counted');

        await request('/admin/profile/notifications/test/email', { form: { _csrf: token } });
        assert.strictEqual((await query(`SELECT entity_id FROM audit_log WHERE action='admin.notifications.personal.test' AND actor_user_id=$1`, [admin])).rows[0]?.entity_id, admin, 'a test notification must be logged');
    } finally {
        console.warn = warn;
        await new Promise(resolve => { server.close(resolve); server.closeAllConnections?.(); });
        if (previous === null) await query(`DELETE FROM platform_settings WHERE setting_key='platform'`);
        else await query(`UPDATE platform_settings SET setting_value=$1::jsonb WHERE setting_key='platform'`, [JSON.stringify(previous)]);
    }
});
