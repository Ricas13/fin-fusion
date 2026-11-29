'use strict';

// Free Server rules must act on paused-aware watch time, not on how long a session merely stayed open. Uses only fixture rows.
require('dotenv').config();
const assert = require('assert');
const crypto = require('crypto');
const { query, getPool } = require('../src/db');
const inactivity = require('../src/automation/customer-inactivity');

const suffix = crypto.randomBytes(4).toString('hex');
const created = { customers: [], servers: [] };
const CFG = { enabled: true, dryRun: false };

async function freePlanId() {
  const row = await query(`SELECT id FROM plans WHERE is_free_tier=TRUE LIMIT 1`);
  if (!row.rowCount) throw new Error('No canonical free plan found.');
  return row.rows[0].id;
}
async function freeAccount(serverId, planId, label) {
  const customer = (await query(`INSERT INTO customers(display_name,email) VALUES($1,$2) RETURNING id`, [`Precision ${label} ${suffix}`, `precision-${label}-${suffix}@example.invalid`])).rows[0];
  created.customers.push(customer.id);
  await query(`INSERT INTO subscriptions(customer_id,plan_id,status,source,starts_at,current_period_end) VALUES($1,$2,'active','manual',NOW()-INTERVAL '2 days',NOW()+INTERVAL '3650 days')`, [customer.id, planId]);
  const account = (await query(`INSERT INTO jellyfin_accounts(customer_id,server_id,jellyfin_user_id,jellyfin_username,disabled,account_purpose,access_lane,is_primary,created_at,access_lane_changed_at)
    VALUES($1,$2,$3,$3,FALSE,'jellyfin','free',TRUE,NOW()-INTERVAL '2 days',NOW()-INTERVAL '2 days') RETURNING id`, [customer.id, serverId, `prec-${label}-${suffix}`])).rows[0];
  return { customerId: customer.id, accountId: account.id };
}
// A session that stayed open 25 minutes, ended an hour ago.
async function session({ customerId, accountId }, serverId, key, extra = '', reported = true) {
  await query(`INSERT INTO playback_history(customer_id,server_id,jellyfin_account_id,playback_key,jellyfin_session_id,item_name,item_type,device_name,client_name,playback_method,progress_reported,started_at,last_seen_at,ended_at${extra ? ',observed_watch_seconds,observed_confirmed_seconds,observed_anchor_at,observed_last_at,observed_sample_count' : ''})
    VALUES($1,$2,$3,$4,$4,'Movie','Movie','TV','Web','directplay',$5,NOW()-INTERVAL '85 minutes',NOW()-INTERVAL '60 minutes',NOW()-INTERVAL '60 minutes'${extra ? `,${extra}` : ''})`,
    [customerId, serverId, accountId, `${key}-${suffix}`, reported]);
}
const seconds = async who => Number((await inactivity.candidates(CFG, { customerId: who.customerId })).find(r => String(r.customer_id) === String(who.customerId))?.playback_seconds || 0);

(async () => {
  const serverId = (await query(`INSERT INTO jellyfin_servers(name,slug,server_class,base_url,api_key_encrypted,enabled,allow_new_users) VALUES($1,$2,'premium',$3,'jf1:smoke',TRUE,TRUE) RETURNING id`, [`Precision ${suffix}`, `precision-${suffix}`, `https://precision-${suffix}.invalid`])).rows[0].id;
  created.servers.push(serverId);
  const planId = await freePlanId();
  const anchor = `NOW()-INTERVAL '85 minutes'`;

  // Fully watched: the ledger agrees with the wall clock.
  const watcher = await freeAccount(serverId, planId, 'watcher');
  await session(watcher, serverId, 'full', `1500,1400,${anchor},NOW()-INTERVAL '60 minutes',20`);
  const watched = await seconds(watcher);
  assert(watched >= 1490 && watched <= 1510, `a fully watched 25 minute session counts as 25 minutes; got ${watched}`);

  // Left paused: open for 25 minutes but only 3 minutes were actually played.
  const parker = await freeAccount(serverId, planId, 'parker');
  await session(parker, serverId, 'paused', `180,170,${anchor},NOW()-INTERVAL '60 minutes',20`);
  const parked = await seconds(parker);
  assert(parked >= 175 && parked <= 185, `a session left paused must count only the watched 3 minutes, not 25; got ${parked}`);
  assert(parked < 30 * 60, 'a paused session can never satisfy the 30 minute minimum');

  // No ledger (historical row): wall-clock time is retained so existing customers are never removed on missing evidence.
  const legacy = await freeAccount(serverId, planId, 'legacy');
  await session(legacy, serverId, 'legacy');
  const legacySeconds = await seconds(legacy);
  assert(legacySeconds >= 1490 && legacySeconds <= 1510, `rows without a ledger keep wall-clock time; got ${legacySeconds}`);

  // The ledger can never credit more than the session was open.
  const inflated = await freeAccount(serverId, planId, 'inflated');
  await session(inflated, serverId, 'inflated', `99999,99999,${anchor},NOW()-INTERVAL '60 minutes',20`);
  const capped = await seconds(inflated);
  assert(capped <= 1510, `credit is bounded by the time window the session was open; got ${capped}`);

  console.log('free playback precision DB smoke: ok');
})().finally(async () => {
  for (const id of created.customers) {
    await query('DELETE FROM playback_history WHERE customer_id=$1', [id]).catch(() => {});
    await query('DELETE FROM jellyfin_accounts WHERE customer_id=$1', [id]).catch(() => {});
    await query('DELETE FROM subscriptions WHERE customer_id=$1', [id]).catch(() => {});
    await query('DELETE FROM customers WHERE id=$1', [id]).catch(() => {});
  }
  for (const id of created.servers) await query('DELETE FROM jellyfin_servers WHERE id=$1', [id]).catch(() => {});
  await getPool().end();
}).catch(error => { console.error('free playback precision DB smoke failed:', error); process.exit(1); });
