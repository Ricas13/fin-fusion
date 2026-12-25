'use strict';

// Free Server minutes are judged per fixed period, so nobody is removed because an old session aged out. Uses only fixture rows.
require('dotenv').config();
const assert = require('assert');
const crypto = require('crypto');
const { query, getPool } = require('../src/db');
const inactivity = require('../src/automation/customer-inactivity');
const { getCustomerPortal } = require('../src/customers');
const { inactiveAccessHistory } = require('../src/platform/customer-jellyfin');

const suffix = crypto.randomBytes(4).toString('hex');
const customers = [];
const CFG = { enabled: true, dryRun: false };
const DAY = 86400000;
let serverId, planId;

// Play times and lengths are given in days after the place was allocated.
async function scenario(label, ageDays, plays) {
  const at = days => new Date(Date.now() - (ageDays - days) * DAY);
  const id = (await query('INSERT INTO customers(display_name,email) VALUES($1,$2) RETURNING id', [`Period ${label}`, `period-${label}-${suffix}@example.invalid`])).rows[0].id;
  customers.push(id);
  await query(`INSERT INTO subscriptions(customer_id,plan_id,status,source,starts_at,current_period_end) VALUES($1,$2,'active','manual',$3,NOW()+INTERVAL '3650 days')`, [id, planId, at(0)]);
  const account = (await query(`INSERT INTO jellyfin_accounts(customer_id,server_id,jellyfin_user_id,jellyfin_username,disabled,account_purpose,access_lane,is_primary,created_at,access_lane_changed_at)
    VALUES($1,$2,$3,$3,FALSE,'jellyfin','free',TRUE,$4,$4) RETURNING id`, [id, serverId, `period-${label}-${suffix}`, at(0)])).rows[0].id;
  for (const [index, [day, minutes]] of plays.entries()) {
    const start = at(day), end = new Date(start.getTime() + minutes * 60000);
    await query(`INSERT INTO playback_history(customer_id,server_id,jellyfin_account_id,playback_key,jellyfin_session_id,item_name,item_type,device_name,client_name,playback_method,progress_reported,started_at,last_seen_at,ended_at)
      VALUES($1,$2,$3,$4,$4,'Movie','Movie','TV','Web','directplay',TRUE,$5,$6,$6)`, [id, serverId, account, `${label}-${index}-${suffix}`, start, end]);
  }
  const row = (await inactivity.candidates(CFG, { customerId: id }))[0];
  assert(row, `${label}: fixture must be a candidate`);
  return { ...row, deadlineDay: row.usage_deadline_at && (new Date(row.usage_deadline_at) - at(0)) / DAY, minutes: Math.round(row.target_seconds / 60) };
}
const near = (actual, expected, message) => assert(Math.abs(actual - expected) < 0.01, `${message}; got ${actual}`);

(async () => {
  planId = (await query('SELECT id FROM plans WHERE is_free_tier=TRUE LIMIT 1')).rows[0].id;
  serverId = (await query(`INSERT INTO jellyfin_servers(name,slug,server_class,base_url,api_key_encrypted,enabled,allow_new_users) VALUES($1,$2,'premium',$3,'jf1:smoke',TRUE,TRUE) RETURNING id`, [`Period ${suffix}`, `period-${suffix}`, `https://period-${suffix}.invalid`])).rows[0].id;

  // The reported complaint: week one met on day 1, then removed on day 8 as soon as that session became seven days old.
  let r = await scenario('met-then-next-week', 8.5, [[1, 45]]);
  assert.strictEqual(r.eligible, false, 'meeting a period must leave the whole next period to watch');
  assert.strictEqual(r.minutes, 0, 'the customer sees the new period counting from zero');
  near(r.deadlineDay, 14, 'the customer sees when the new period ends');
  assert.strictEqual((await scenario('last-hours', 13.9, [[1, 45]])).eligible, false, 'the last hours of a period are still time to watch');

  r = await scenario('skipped-week', 14.1, [[1, 45]]);
  assert.strictEqual(r.eligible, true, 'a whole period without watching ends the place');
  assert.match(r.triggers[0], /0 min played/);

  assert.strictEqual((await scenario('weekly-viewer', 22.5, [[1, 35], [13.5, 35], [14.2, 35]])).eligible, false, 'watching in every period keeps the place whatever the spacing');
  assert.strictEqual((await scenario('low-usage', 14.1, [[1, 45], [9, 20]])).eligible, true, '20 minutes in a completed period is below 30');
  assert.strictEqual((await scenario('caught-up', 15, [[1, 45], [9, 20], [14.5, 15]])).eligible, false, 'minutes since the last period count before an overdue check runs');

  // First play on day 2.5 with too few minutes: judged a full period later, not at the first boundary.
  r = await scenario('first-days', 8, [[2.5, 10]]);
  assert.strictEqual(r.eligible, false, 'nobody is judged sooner than one full period after the first play');
  near(r.deadlineDay, 9.5, 'the shown deadline is the enforced one');
  assert.strictEqual(r.minutes, 10, 'minutes shown are the ones counted toward that deadline');
  assert.strictEqual((await scenario('first-days-over', 9.6, [[2.5, 10]])).eligible, true, 'the shown deadline is enforced');

  // Late starters, and long-standing viewers whose earliest history was pruned, look identical in the data.
  assert.strictEqual((await scenario('late-start', 92, [[4, 60], [80, 60], [90, 60]])).eligible, false, 'an active viewer must not be removed because the oldest known play is after the deadline');
  assert.strictEqual((await scenario('never-played', 3.1, [])).eligible, true, 'a place nobody ever used is still released after three days');
  assert.strictEqual((await scenario('new', 2.9, [])).eligible, false, 'a new place keeps its full first-play grace');

  // The customer must be told why the place ended, not that the plan "reached the end of its access period".
  const subscriptionId = r.subscription_id, customerId = r.customer_id;
  await query(`UPDATE subscriptions SET status='expired',current_period_end=NOW() WHERE id=$1`, [subscriptionId]);
  const reason = async () => (await inactiveAccessHistory(customerId, await getCustomerPortal(customerId), null))[0]?.reason;
  assert.match(await reason(), /reached the end of its access period/, 'an ordinary expiry keeps its own wording');
  await query(`INSERT INTO audit_log(action,entity_type,entity_id,metadata) VALUES('customer.inactivity.remove_jellyfin','customer',$1,$2::jsonb)`, [customerId, JSON.stringify({ subscriptionId })]);
  assert.match(await reason(), /activity requirements were not met/, 'an inactivity removal must be named as one');

  console.log('free usage period DB smoke: ok');
})().catch(error => { console.error('free usage period DB smoke failed:', error); process.exitCode = 1; }).finally(async () => {
  for (const id of customers) for (const table of ['playback_history', 'jellyfin_accounts', 'subscriptions']) await query(`DELETE FROM ${table} WHERE customer_id=$1`, [id]).catch(() => {});
  for (const id of customers) await query('DELETE FROM customers WHERE id=$1', [id]).catch(() => {});
  if (serverId) await query('DELETE FROM jellyfin_servers WHERE id=$1', [serverId]).catch(() => {});
  await getPool().end();
});
