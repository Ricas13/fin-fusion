'use strict';

// The Free Server must be fair: warn before a place is lost, explain when it is, let people straight back in unless a wait is set, give
// freed places to whoever waited longest, and keep a ban in force for every spelling of the same mailbox.
require('dotenv').config();
const assert = require('assert');
const { runDbSmoke, unique, fixtureCustomer } = require('./test-fixture');
const { query } = require('../src/db');
const notices = require('../src/automation/free-server-notices');
const lifecycleNotices = require('../src/automation/notification-lifecycle');
const dispatcher = require('../src/integrations/notification-dispatch');
const reclaim = require('../src/entitlements/free-reclaim');
const waitlist = require('../src/entitlements/free-waitlist');
const lifecyclePolicy = require('../src/entitlements/jellyfin-lifecycle-policy');
const emailIdentity = require('../src/security/email-identity');
const lifecycle = require('../src/payments/lifecycle');
const publicFree = require('../src/entitlements/public-free-capacity');
const registry = require('../src/jellyfin/registry');
const { encryptWithEnv } = require('../src/security/purpose-crypto');

const HOUR = 3600000;
const inHours = hours => new Date(Date.now() + hours * HOUR);
const policy = { enabled: true, dryRun: false, firstPlaybackGraceDays: 3, playbackWindowDays: 7, minimumPlaybackMinutes: 30 };

function warnings() {
    const row = extra => ({ policy, has_playback: true, target_seconds: 18 * 60, usage_deadline_at: inHours(40), eligible: false, ...extra });
    assert.strictEqual(notices.warningDue(row()).minutesLeft, 12, 'the email must say exactly how much is missing');
    assert.strictEqual(notices.warningDue(row({ usage_deadline_at: inHours(60) })), null, 'too early to warn');
    assert.strictEqual(notices.warningDue(row({ target_seconds: 30 * 60 })), null, 'the requirement is already met');
    assert.strictEqual(notices.warningDue(row({ admin_protected: true })), null, 'a protected place is never at risk');
    assert.strictEqual(notices.warningDue(row({ currently_playing: true })), null, 'someone watching now is not nagged');
    assert.strictEqual(notices.warningDue(row({ policy: { ...policy, dryRun: true } })), null, 'a dry run removes nobody, so it warns nobody');
    const fresh = hoursOld => row({ has_playback: false, usage_deadline_at: null, allocation_start_at: inHours(-hoursOld) });
    assert.strictEqual(notices.warningDue(fresh(60)).kind, 'first_play');
    assert.strictEqual(notices.warningDue(fresh(10)), null, 'a new place is not warned on its first day');
    assert.match(notices.warningText({ kind: 'usage', minutesLeft: 1 }, policy, 'Friday').subject, /Watch 1 more minute by Friday/);
}

function mailboxes() {
    const same = (a, b) => assert.strictEqual(emailIdentity.identity(a), emailIdentity.identity(b), `${a} and ${b} are one mailbox`);
    same('Some.One@gmail.com', 'someone+free2@googlemail.com');
    same('user+1@example.com', 'USER@example.com');
    assert.notStrictEqual(emailIdentity.identity('a.b@example.com'), emailIdentity.identity('ab@example.com'), 'dots matter outside Gmail');
}

async function removal(customerId, daysAgo, metadata = {}) {
    await query(`INSERT INTO audit_log(action,entity_type,entity_id,metadata,created_at) VALUES('customer.inactivity.remove_jellyfin','customer',$1,$2::jsonb,NOW()-make_interval(days=>$3))`,
        [customerId, JSON.stringify({ subscriptionId: unique('sub'), ...metadata }), daysAgo]);
}

const people = [], servers = [];
let restorePolicy = null;
async function fairness() {
    warnings();
    mailboxes();
    const customer = async label => {
        const email = `${unique(label)}@example.invalid`;
        const user = (await query(`INSERT INTO app_users(username,email,password_hash,role,email_verified_at) VALUES($1,$2,'x','customer',NOW()) RETURNING id`, [unique(label).slice(0, 38), email])).rows[0];
        const row = await fixtureCustomer({ query }, { displayName: `Fair ${label}` });
        await query('UPDATE customers SET user_id=$2,email=$3 WHERE id=$1', [row.id, user.id, email]);
        people.push({ id: row.id, userId: user.id });
        return row.id;
    };

    // One warning per deadline, however often the job runs.
    const atRisk = await customer('atrisk');
    const sent = [];
    const dispatch = async input => { sent.push(input); return { email: true, errors: [] }; };
    const riskRow = { customer_id: atRisk, subscription_id: 's1', policy, has_playback: true, target_seconds: 1080, usage_deadline_at: inHours(30) };
    assert.strictEqual((await notices.warnAtRisk([riskRow], { dispatch })).warned, 1);
    assert.strictEqual((await notices.warnAtRisk([riskRow], { dispatch })).warned, 0);
    assert.strictEqual(sent.length, 1);
    assert.strictEqual(sent[0].forceEmail, true);
    assert.match(sent[0].subject, /^Watch 12 more minutes by \w+day \d+ \w+/);
    const failing = { ...riskRow, usage_deadline_at: inHours(31) };
    assert.strictEqual((await notices.warnAtRisk([failing], { dispatch: async () => ({ errors: ['smtp down'] }) })).failed, 1);
    assert.strictEqual((await notices.warnAtRisk([failing], { dispatch })).warned, 1, 'a warning that could not be sent is tried again');

    // Nobody waits by default. With a wait set, it starts at the second removal within 90 days, and old ones are forgotten.
    const repeat = await customer('repeat');
    await removal(repeat, 200);
    await removal(repeat, 30);
    assert.strictEqual((await reclaim.status(repeat)).blockedUntil, null, 'a single recent removal carries no wait');
    await removal(repeat, 1, { rule: 'usage', playbackMinutes: 4, policy });
    const settingBefore = (await query('SELECT setting_value FROM platform_settings WHERE setting_key=$1', [lifecyclePolicy.KEY])).rows[0];
    const setPolicy = value => query(`INSERT INTO platform_settings(setting_key,setting_value) VALUES($1,$2::jsonb) ON CONFLICT(setting_key) DO UPDATE SET setting_value=EXCLUDED.setting_value`, [lifecyclePolicy.KEY, JSON.stringify(value)]);
    restorePolicy = () => settingBefore ? setPolicy(settingBefore.setting_value) : query('DELETE FROM platform_settings WHERE setting_key=$1', [lifecyclePolicy.KEY]);
    await setPolicy({ enabled: true, dryRun: false });
    assert.strictEqual((await reclaim.status(repeat)).blockedUntil, null, 'a removed customer can come straight back by default, however often it happened');
    assert.strictEqual((await waitlist.join(repeat)).waiting, true, 'and can join the queue when the server is full');
    await waitlist.close(repeat, 'left');
    assert.match((await notices.removalMessage(repeat, {})).text, /at any time/);
    await setPolicy({ enabled: true, dryRun: false, reclaimCooldownDays: 7 });
    const wait = (await reclaim.status(repeat)).blockedUntil;
    assert(Math.abs(wait - inHours(6 * 24)) < 60000, 'the wait runs from the last removal');
    await assert.rejects(reclaim.assertAllowed(repeat), error => error.expose === true && /You can come back from \w+day \d+ \w+\./.test(error.message));
    assert.strictEqual((await reclaim.status(repeat, { policy: { reclaimCooldownDays: 0 } })).blockedUntil, null, '0 turns the wait off');
    await assert.rejects(waitlist.join(repeat), error => error.code === 'FREE_RECLAIM_WAIT');
    await assert.rejects(lifecycle.claimFreePlan(repeat, 'whatever'), error => error.code === 'FREE_RECLAIM_WAIT', 'claiming directly must respect the wait too');

    // Being removed sends the customer an explanation and the owner an alert, for the event name that is really written.
    const originalDispatch = dispatcher.dispatch;
    const told = [];
    dispatcher.dispatch = async input => { told.push(input); return { email: true, errors: [] }; };
    try {
        await query(`INSERT INTO platform_settings(setting_key,setting_value) VALUES('notification_lifecycle_cursor_v1',$1::jsonb) ON CONFLICT(setting_key) DO UPDATE SET setting_value=EXCLUDED.setting_value`,
            [JSON.stringify({ cursor: new Date(Date.now() - 2 * 24 * HOUR).toISOString() })]);
        await lifecycleNotices.run();
    } finally { dispatcher.dispatch = originalDispatch; }
    const toCustomer = told.find(item => item.eventType === 'customer.free_server.removed' && item.customerId === repeat);
    assert(toCustomer && toCustomer.forceEmail, 'the removed customer must be told');
    assert.match(toCustomer.text, /you watched 4 minutes, and each place needs at least 30 minutes every 7 days/);
    assert.match(toCustomer.text, /you can take a new place from \w+day/);
    const toOwner = told.find(item => item.eventType === 'customer.service.inactive' && item.customerId === repeat);
    assert.match(toOwner.subject, /Fair repeat/); assert(!toOwner.text.includes(repeat), 'the alert must name the customer, not print an internal id');
    assert.deepStrictEqual((await query(`SELECT event_type,event_scope FROM notification_preferences WHERE event_type LIKE 'customer.free_server.%' ORDER BY 1`)).rows.map(row => row.event_scope), ['customer', 'customer', 'customer'], 'without a customer scope the dispatcher would drop the email');

    // Waiting list: in order, once each, and a failure does not cost anyone their turn.
    const [first, second, third] = [await customer('first'), await customer('second'), await customer('third')];
    for (const id of [first, second, third]) {
        await waitlist.join(id);
        await query(`UPDATE free_server_waitlist SET joined_at=NOW()-make_interval(mins=>$2) WHERE customer_id=$1 AND closed_at IS NULL`, [id, { [first]: 30, [second]: 20, [third]: 10 }[id]]);
    }
    await waitlist.join(first);
    assert.strictEqual(await waitlist.waitingCount(), 3, 'joining twice keeps one entry');
    assert.strictEqual((await waitlist.statusFor(second)).position, 2);
    await query(`INSERT INTO plans(code,name,audience,service_type,billing_interval,duration_days,price_minor,currency,streams,server_class,active,visible,is_free_tier,sort_order)
        SELECT $1,'Fair Free','direct','jellyfin','custom',30,0,'GBP',1,'free',TRUE,TRUE,TRUE,1 WHERE NOT EXISTS(SELECT 1 FROM plans WHERE is_free_tier=TRUE AND active=TRUE AND visible=TRUE AND archived_at IS NULL)`, [unique('fairfree')]);
    const claimed = [], announced = [];
    const promote = (open, claim) => waitlist.promote({ openPlaces: async () => open, claim: claim || (async id => { claimed.push(id); }), notify: async id => { announced.push(id); } });
    assert.strictEqual((await promote(0)).placed, 0);
    assert.strictEqual((await promote(1)).placed, 1);
    assert.deepStrictEqual(claimed, [first], 'the longest wait goes first');
    assert.deepStrictEqual(announced, [first]);
    assert.strictEqual((await promote(2, async id => { if (id === second) throw new Error('server busy'); claimed.push(id); })).failed, 1);
    assert.deepStrictEqual(claimed, [first, third]);
    assert.strictEqual((await waitlist.statusFor(second)).position, 1, 'a failed attempt keeps the place in the queue');
    assert.strictEqual((await promote(5)).placed, 0, 'and is retried after a pause, not immediately');
    await query(`UPDATE free_server_waitlist SET next_attempt_at=NOW() WHERE customer_id=$1`, [second]);
    assert.strictEqual((await promote(5, async () => { throw Object.assign(new Error('full'), { code: 'PLAN_CAPACITY_EXHAUSTED' }); })).failed, 0, 'losing a race for the last place is not a failure');
    assert.strictEqual(await waitlist.close(second, 'left'), true);
    assert.strictEqual(await waitlist.waitingCount(), 0);

    // The real claim, with nobody there to choose a location: the place, the account and the email all follow, and the place that
    // is promised to the queue is not advertised to anyone else.
    const freePlan = (await query(`SELECT id FROM plans WHERE is_free_tier=TRUE AND active=TRUE AND visible=TRUE AND archived_at IS NULL`)).rows[0];
    const next = await customer('next');
    await waitlist.join(next);
    for (const location of ['London', 'Paris']) {
        const server = (await query(`INSERT INTO jellyfin_servers(name,slug,server_class,media_server_type,base_url,public_url,api_key_encrypted,enabled,priority,max_users,health_status,allow_new_users,placement_mode,location)
            VALUES($1,$1,'free','jellyfin','https://fair.invalid','https://fair.invalid',$2,TRUE,1,2,'healthy',TRUE,'active',$3) RETURNING id`, [unique('fair'), encryptWithEnv('test-key', 'JELLYFIN_ENCRYPTION_KEY', 'jf1'), location])).rows[0];
        servers.push(server.id);
        await query('INSERT INTO plan_server_eligibility(plan_id,server_id,weight) VALUES($1,$2,100) ON CONFLICT DO NOTHING', [freePlan.id, server.id]);
    }
    const advertised = await publicFree.usage(freePlan.id);
    assert.strictEqual(advertised.placeableRemaining - advertised.remaining, 1, 'one open place is promised to the waiting customer');
    const originalRequest = registry.request, remote = [];
    registry.request = async (_serverId, path, options = {}) => {
        if (path.startsWith('/Library/')) return [{ Id: 'lib', ItemId: 'lib', Name: 'Movies' }];
        if (path === '/Users') return remote.map(user => ({ ...user }));
        if (path === '/Users/New') { const user = { Id: unique('remote'), Name: options.body.Name }; remote.push(user); return { ...user }; }
        const found = remote.find(user => path === `/Users/${encodeURIComponent(user.Id)}`);
        if (found) return { ...found, Policy: {} };
        return {};
    };
    announced.length = 0;
    try {
        assert.strictEqual((await waitlist.promote({ notify: async id => { announced.push(id); } })).placed, 1);
    } finally { registry.request = originalRequest; }
    assert.deepStrictEqual(announced, [next]);
    assert.strictEqual((await query(`SELECT COUNT(*)::int AS ready FROM jellyfin_accounts WHERE customer_id=$1 AND access_lane='free' AND disabled=FALSE`, [next])).rows[0].ready, 1);
    assert.strictEqual((await query(`SELECT outcome FROM free_server_waitlist WHERE customer_id=$1`, [next])).rows[0].outcome, 'placed');
    await assert.rejects(waitlist.join(next), error => error.code === 'FREE_WAITLIST_HAS_ACCESS');
    // A claim that was still being set up when it was tried: settled once the account exists, kept in the queue until then.
    await query('INSERT INTO free_server_waitlist(customer_id) VALUES($1),($2)', [next, second]);
    const already = async () => { throw new Error('You already have free access on this plan.'); };
    announced.length = 0;
    assert.strictEqual((await promote(5, already)).failed, 1);
    assert.deepStrictEqual(announced, [next]);
    assert.strictEqual((await waitlist.statusFor(next)).waiting, false);
    assert.strictEqual((await waitlist.statusFor(second)).waiting, true);
    await waitlist.close(second, 'left');

    // Someone who cannot be given a place must not hide one from everybody else, and gets their turn back once they can.
    const [barred, paused, open] = [await customer('barred'), await customer('paused'), await customer('open')];
    for (const id of [barred, paused, open]) await waitlist.join(id);
    const barring = (await query(`INSERT INTO customer_bans(customer_id,reason) VALUES($1,'test') RETURNING id`, [barred])).rows[0];
    await query('UPDATE customers SET access_paused_at=NOW() WHERE id=$1', [paused]);
    assert.strictEqual(await waitlist.waitingCount(), 1, 'only customers who can be given a place are counted');
    assert.strictEqual((await waitlist.statusFor(open)).position, 1);
    assert.deepStrictEqual((await waitlist.queue()).map(row => row.customer_id), [open]);
    await query('UPDATE customer_bans SET revoked_at=NOW() WHERE id=$1', [barring.id]);
    await query('UPDATE customers SET access_paused_at=NULL WHERE id=$1', [paused]);
    assert.deepStrictEqual((await waitlist.queue()).map(row => row.customer_id), [barred, paused, open], 'their turn is kept');
    for (const id of [barred, paused, open]) await waitlist.close(id, 'left');

    // Bans hold for every spelling of the mailbox, and only while in force.
    const mailbox = unique('banned').replace(/[^a-z0-9]/gi, '').toLowerCase();
    const ban = (await query(`INSERT INTO customer_bans(normalized_email,reason,blocks_registration,blocks_service_access) VALUES($1,'test',TRUE,TRUE) RETURNING id`, [`${mailbox}@gmail.com`])).rows[0];
    const variant = `${mailbox.slice(0, 3)}.${mailbox.slice(3)}+again@googlemail.com`;
    assert.strictEqual(await emailIdentity.registrationBanned(variant, query), true);
    assert.strictEqual(await emailIdentity.registrationBanned(`other${mailbox}@gmail.com`, query), false);
    await query('UPDATE customer_bans SET revoked_at=NOW() WHERE id=$1', [ban.id]);
    assert.strictEqual(await emailIdentity.registrationBanned(variant, query), false);
}

// Tests that share this database expect the Free pool as they left it, so the places opened here are closed again.
async function tidy() {
    if (restorePolicy) await restorePolicy();
    await query('DELETE FROM customers WHERE id=ANY($1::uuid[])', [people.map(row => row.id)]);
    await query('DELETE FROM app_users WHERE id=ANY($1::uuid[])', [people.map(row => row.userId)]);
    await query('DELETE FROM jellyfin_servers WHERE id=ANY($1::uuid[])', [servers]);
}

runDbSmoke('Free Server fairness DB smoke', async () => { try { await fairness(); } finally { await tidy(); } });
