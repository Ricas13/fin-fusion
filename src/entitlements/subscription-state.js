'use strict';

const {query}=require('../db');
const serviceScope=require('./service-scope');
const billingMode=require('../payments/subscription-billing-mode');
const adminControl=require('../jellyfin/admin-control');
const LIVE_STATUSES=Object.freeze(['active','trialing','past_due','paused']);
const DIRECT_AUDIENCES=new Set(['direct']);
function recurringProvider(row){return billingMode.isRecurring(row)}
function audienceAllows(plan,channel){const audience=String(plan?.audience||'direct');if(channel==='customer')return DIRECT_AUDIENCES.has(audience);return false}
function assertAudience(plan,channel){if(!audienceAllows(plan,channel))throw new Error('This plan is not available for direct customers.');return plan}

// Renewal grace. A paid Stripe/PayPal term that is still 'active' keeps its access for a bounded window past current_period_end.
//  - Auto-renewing: the provider's renewal payment is recorded some minutes (occasionally hours) after the old term ends.
//  - One-time: customers who pay term by term often pay again a few hours late.
// Without it the reconcile in that gap sees "no entitlement" and permanently deletes the customer's Jellyfin and request accounts,
// wiping history, favourites and every signed-in device. The grace never applies once the term is cancelled, refunded, expired or
// past_due, is an auto-renewing one set to end at period end, or carries a delinquency extension, so unpaid access still ends.
const RENEWAL_GRACE_HOURS=24; // keep in step with db/migrations/20261225120000_one_time_payment_grace.sql
function renewalGraceSql(alias='s',hours=RENEWAL_GRACE_HOURS){
 const safeHours=Math.trunc(Number(hours))||0;
 if(safeHours<=0)return "interval '0'";
 return `(CASE WHEN ${alias}.status='active' AND ${alias}.source IN ('stripe','paypal') AND COALESCE(${alias}.provider_subscription_id,'')<>''
   AND COALESCE(${alias}.service_extension_days,0)=0
   AND ((${alias}.billing_mode='subscription' AND COALESCE(${alias}.cancel_at_period_end,FALSE)=FALSE)
        OR (${alias}.billing_mode='payment' AND ${alias}.refund_terminated_at IS NULL)) THEN make_interval(hours=>${safeHours}) ELSE interval '0' END)`;
}
const paidThroughSql=`(s.current_period_end+${renewalGraceSql('s')})`;

// Match the paid-extension exception in subscription_access_blocked: a
// delinquent provider's advanced (unpaid) period end is not paid access.
// This expression is for the canonical entitlement read model, not the
// provider's contractual current_period_end or a mutation of paid days.
const paidAccessEndSql = `(
 CASE WHEN COALESCE(s.service_extension_days,0)>0 AND s.refund_terminated_at IS NULL THEN
   LEAST(s.current_period_end,(
     SELECT MIN(h.created_at) FROM customer_access_holds h
     WHERE h.customer_id=s.customer_id AND h.released_at IS NULL
       AND h.hold_type='payment_delinquency'
       AND h.source_key=CASE
         WHEN s.source='stripe' AND LEFT(COALESCE(s.provider_subscription_id,''),4)='sub_' THEN 'stripe:'||s.provider_subscription_id
         WHEN s.source='paypal' AND LEFT(COALESCE(s.provider_subscription_id,''),2)='I-' THEN 'paypal:'||s.provider_subscription_id
         ELSE NULL END
   ))
 ELSE s.current_period_end END
 + make_interval(days=>COALESCE(s.service_extension_days,0))
 + ${renewalGraceSql('s')}
)`;

async function applyOperatorSemantics(db,row,{includeBlocked=false}={}){
 if(!row)return null;
 const decorated=await adminControl.entitlementSemantics(row,{client:db});
 if(!includeBlocked&&decorated?.blocked)return null;
 return decorated;
}

async function effectiveSubscription(customerId,{client=null,includeBlocked=false}={}){
 const db=client||{query};const result=await db.query(`
 SELECT s.*,p.*,s.id AS subscription_id,p.id AS plan_id,
        COALESCE(s.plan_name_snapshot,p.name) AS contract_plan_name,
        COALESCE(s.plan_code_snapshot,p.code) AS contract_plan_code,
        COALESCE(s.price_minor_snapshot,p.price_minor) AS contract_price_minor,
        COALESCE(s.currency_snapshot,p.currency) AS contract_currency,
        COALESCE(s.billing_interval_snapshot,p.billing_interval) AS contract_billing_interval,
        COALESCE(s.duration_days_snapshot,p.duration_days) AS contract_duration_days,
        s.created_at AS subscription_created_at,
        CASE WHEN (o.permanent_access=TRUE AND o.revoked_at IS NULL AND o.subscription_id=s.id)
                  OR public.subscription_admin_present(s.customer_id,'jellyfin',s.id)
             THEN 'infinity'::timestamptz
             ELSE ${paidAccessEndSql}
        END AS access_expires_at,
        (public.subscription_admin_removed(s.customer_id,'jellyfin')
            OR (public.subscription_access_blocked(s.customer_id,s.source,s.provider_subscription_id)
                AND NOT public.subscription_admin_present(s.customer_id,'jellyfin',s.id))) AS blocked
 FROM subscriptions s
 JOIN plans p ON p.id=s.plan_id
 LEFT JOIN customer_entitlement_overrides o ON o.customer_id=s.customer_id AND o.subscription_id=s.id
 WHERE s.customer_id=$1
   AND COALESCE(p.is_addon,FALSE)=FALSE
   AND COALESCE(NULLIF(s.service_type_snapshot,''),p.service_type,'jellyfin') IN ('jellyfin','bundle')
   AND s.superseded_by IS NULL
   AND s.starts_at<=NOW()
   AND (
      (o.permanent_access=TRUE AND o.revoked_at IS NULL AND o.subscription_id=s.id)
      OR public.subscription_admin_present(s.customer_id,'jellyfin',s.id)
      OR (s.status IN ('active','trialing','past_due','paused') AND ${paidThroughSql}>NOW())
      OR (COALESCE(s.service_extension_days,0)>0 AND s.status IN ('active','trialing','past_due','paused','cancelled','expired') AND (s.current_period_end+((s.service_extension_days||' days')::interval))>NOW())
   )
   AND ($2::boolean
        OR (o.permanent_access=TRUE AND o.revoked_at IS NULL AND o.subscription_id=s.id)
        OR NOT (public.subscription_admin_removed(s.customer_id,'jellyfin')
            OR (public.subscription_access_blocked(s.customer_id,s.source,s.provider_subscription_id)
                AND NOT public.subscription_admin_present(s.customer_id,'jellyfin',s.id))))
 -- Free Server is retained as its own access lane and may have a sentinel
 -- far-future expiry. A live paid/trial contract must therefore win before
 -- expiry is considered; the free lane is resolved independently.
 ORDER BY CASE WHEN COALESCE(p.is_free_tier,FALSE) THEN 1 ELSE 0 END ASC,
          CASE WHEN (o.permanent_access=TRUE AND o.revoked_at IS NULL AND o.subscription_id=s.id)
                    OR public.subscription_admin_present(s.customer_id,'jellyfin',s.id)
               THEN 'infinity'::timestamptz
               ELSE ${paidAccessEndSql}
          END DESC,
          s.created_at DESC
 LIMIT 1
 `,[customerId,Boolean(includeBlocked)]);return applyOperatorSemantics(db,result.rows[0]||null,{includeBlocked})}
async function livePrimarySubscription(customerId,{client=null}={}){
 const db=client||{query};const result=await db.query(`
 SELECT s.*,p.*,s.id AS subscription_id,p.id AS plan_id,
        COALESCE(s.plan_name_snapshot,p.name) AS contract_plan_name,
        COALESCE(s.plan_code_snapshot,p.code) AS contract_plan_code,
        COALESCE(s.price_minor_snapshot,p.price_minor) AS contract_price_minor,
        COALESCE(s.currency_snapshot,p.currency) AS contract_currency,
        COALESCE(s.billing_interval_snapshot,p.billing_interval) AS contract_billing_interval,
        COALESCE(s.duration_days_snapshot,p.duration_days) AS contract_duration_days
 FROM subscriptions s
 JOIN plans p ON p.id=s.plan_id
 LEFT JOIN customer_entitlement_overrides o ON o.customer_id=s.customer_id AND o.subscription_id=s.id
 WHERE s.customer_id=$1
   AND COALESCE(p.is_addon,FALSE)=FALSE
   AND s.superseded_by IS NULL
   AND s.starts_at<=NOW()
   AND (
      (o.permanent_access=TRUE AND o.revoked_at IS NULL AND o.subscription_id=s.id)
      OR public.subscription_admin_present(s.customer_id,'jellyfin',s.id)
      OR (s.status IN ('active','trialing','past_due','paused') AND ${paidThroughSql}>NOW())
      OR (COALESCE(s.service_extension_days,0)>0 AND s.status IN ('active','trialing','past_due','paused','cancelled','expired') AND (s.current_period_end+((s.service_extension_days||' days')::interval))>NOW())
   )
 ORDER BY s.created_at DESC
 LIMIT 1
 `,[customerId]);return result.rows[0]||null
}
async function effectiveStremioSubscription(customerId,{client=null,includeBlocked=false}={}){
 const db=client||{query};const result=await db.query(`
 SELECT s.*,p.*,s.id AS subscription_id,p.id AS plan_id,
        COALESCE(s.plan_name_snapshot,p.name) AS contract_plan_name,
        COALESCE(s.plan_code_snapshot,p.code) AS contract_plan_code,
        COALESCE(s.price_minor_snapshot,p.price_minor) AS contract_price_minor,
        COALESCE(s.currency_snapshot,p.currency) AS contract_currency,
        COALESCE(s.billing_interval_snapshot,p.billing_interval) AS contract_billing_interval,
        COALESCE(s.duration_days_snapshot,p.duration_days) AS contract_duration_days,
        CASE WHEN e.access_expires_at='infinity'::timestamptz THEN e.access_expires_at
             ELSE LEAST(e.access_expires_at,${paidAccessEndSql}) END AS access_expires_at,e.blocked
 FROM effective_stremio_entitlements e
 JOIN subscriptions s ON s.id=e.subscription_id
 JOIN plans p ON p.id=e.plan_id
 WHERE e.customer_id=$1 AND ($2::boolean OR e.blocked=FALSE)
 LIMIT 1
 `,[customerId,Boolean(includeBlocked)]);return result.rows[0]||null}
async function effectiveEmbySubscription(customerId,{client=null,includeBlocked=false}={}){
 const db=client||{query};const result=await db.query(`
 SELECT s.*,p.*,s.id AS subscription_id,p.id AS plan_id,
        COALESCE(s.plan_name_snapshot,p.name) AS contract_plan_name,
        COALESCE(s.plan_code_snapshot,p.code) AS contract_plan_code,
        COALESCE(s.price_minor_snapshot,p.price_minor) AS contract_price_minor,
        COALESCE(s.currency_snapshot,p.currency) AS contract_currency,
        COALESCE(s.billing_interval_snapshot,p.billing_interval) AS contract_billing_interval,
        COALESCE(s.duration_days_snapshot,p.duration_days) AS contract_duration_days,
        CASE WHEN e.access_expires_at='infinity'::timestamptz THEN e.access_expires_at
             ELSE LEAST(e.access_expires_at,${paidAccessEndSql}) END AS access_expires_at,e.blocked
 FROM effective_emby_entitlements e
 JOIN subscriptions s ON s.id=e.subscription_id
 JOIN plans p ON p.id=e.plan_id
 WHERE e.customer_id=$1 AND ($2::boolean OR e.blocked=FALSE)
 LIMIT 1
 `,[customerId,Boolean(includeBlocked)]);return result.rows[0]||null}
async function liveFreeJellyfinSubscription(customerId,{client=null,includeBlocked=false}={}){
 const db=client||{query};const result=await db.query(`
 SELECT s.*,p.*,s.id AS subscription_id,p.id AS plan_id,
        COALESCE(s.plan_name_snapshot,p.name) AS contract_plan_name,
        COALESCE(s.plan_code_snapshot,p.code) AS contract_plan_code,
        COALESCE(s.price_minor_snapshot,p.price_minor) AS contract_price_minor,
        COALESCE(s.currency_snapshot,p.currency) AS contract_currency,
        COALESCE(s.billing_interval_snapshot,p.billing_interval) AS contract_billing_interval,
        COALESCE(s.duration_days_snapshot,p.duration_days) AS contract_duration_days,
        s.created_at AS subscription_created_at,
        CASE WHEN (o.permanent_access=TRUE AND o.revoked_at IS NULL AND o.subscription_id=s.id)
                  OR public.subscription_admin_present(s.customer_id,'jellyfin',s.id)
             THEN 'infinity'::timestamptz ELSE s.current_period_end+((COALESCE(s.service_extension_days,0)||' days')::interval) END AS access_expires_at,
        public.subscription_access_blocked(s.customer_id,s.source,s.provider_subscription_id) AS blocked,
        public.subscription_admin_present(s.customer_id,'jellyfin',s.id) AS admin_present,
        public.subscription_admin_removed(s.customer_id,'jellyfin') AS admin_removed
 FROM subscriptions s
 JOIN plans p ON p.id=s.plan_id
 LEFT JOIN customer_entitlement_overrides o ON o.customer_id=s.customer_id AND o.subscription_id=s.id
 WHERE s.customer_id=$1
   AND p.is_free_tier=TRUE
   AND COALESCE(p.is_addon,FALSE)=FALSE
   AND COALESCE(NULLIF(s.service_type_snapshot,''),p.service_type,'jellyfin') IN ('jellyfin','bundle')
   AND s.superseded_by IS NULL
   AND s.starts_at<=NOW()
   AND (
      (o.permanent_access=TRUE AND o.revoked_at IS NULL AND o.subscription_id=s.id)
      OR public.subscription_admin_present(s.customer_id,'jellyfin',s.id)
      OR (s.status IN ('active','trialing','past_due','paused') AND ${paidThroughSql}>NOW())
      OR (COALESCE(s.service_extension_days,0)>0 AND s.status IN ('active','trialing','past_due','paused','cancelled','expired') AND (s.current_period_end+((s.service_extension_days||' days')::interval))>NOW())
   )
 ORDER BY s.created_at DESC
 LIMIT 1
 `,[customerId]);
 let row=result.rows[0]||null;if(!row)return null;
 // Decorate the service-scoped administrator mode before applying Free-lane
 // holds. Permanent Access and explicit admin-present may override automatic
 // inactivity; a server pin is placement-only and never clears a hold.
 row=await applyOperatorSemantics(db,row,{includeBlocked:true});
 if(row.admin_jellyfin_removed){row.blocked=true;return includeBlocked?row:null;}
 if(row.permanent_access||row.admin_jellyfin_mode==='present'){row.blocked=false;return row;}
 const laneHold=await db.query(`SELECT EXISTS(
   SELECT 1
   FROM customer_access_holds h
   WHERE h.customer_id=$1
     AND h.released_at IS NULL
     AND (
       (
         h.hold_type='inactivity_policy'
         AND h.source_key=('plan:'||$2::text)
         AND (
           h.metadata->>'subscriptionId'=$3::text
           OR (
             h.metadata->>'subscriptionId' IS NULL
             AND h.created_at>=$4::timestamptz
           )
         )
       )
       OR (
         h.hold_type='jellyfin_cleanup'
         AND EXISTS(
           SELECT 1 FROM jellyfin_accounts ja
           WHERE ja.customer_id=$1
             AND ja.account_purpose='jellyfin'
             AND ja.access_lane='free'
             AND h.source_key=('server:'||ja.server_id::text)
         )
       )
       OR h.hold_type NOT IN ('payment_delinquency','inactivity_policy','jellyfin_cleanup')
     )
 ) AS blocked`,[customerId,row.plan_id,row.subscription_id,row.subscription_created_at]);
 row.blocked=Boolean(laneHold.rows[0]?.blocked);
 if(row.blocked&&!includeBlocked)return null;
 return row;
}
async function lockLiveFreeClaimSubscriptions(client,customerId){
 if(!client||typeof client.query!=='function')throw new Error('A transaction client is required to lock live Free claims.');
 const result=await client.query(`
 SELECT s.id,s.plan_id
 FROM subscriptions s
 JOIN plans p ON p.id=s.plan_id
 LEFT JOIN customer_entitlement_overrides o ON o.customer_id=s.customer_id AND o.subscription_id=s.id
 WHERE s.customer_id=$1
   AND s.source='free_claim'
   AND p.is_free_tier=TRUE
   AND COALESCE(p.is_addon,FALSE)=FALSE
   AND s.superseded_by IS NULL
   AND s.starts_at<=NOW()
   AND (
     (o.permanent_access=TRUE AND o.revoked_at IS NULL AND o.subscription_id=s.id)
     OR public.subscription_admin_present(s.customer_id,'jellyfin',s.id)
     OR (s.status IN('active','trialing','past_due','paused') AND ${paidThroughSql}>NOW())
     OR (
       COALESCE(s.service_extension_days,0)>0
       AND s.status IN('active','trialing','past_due','paused','cancelled','expired')
       AND (s.current_period_end+((s.service_extension_days||' days')::interval))>NOW()
     )
   )
 ORDER BY s.created_at DESC,s.id DESC
 FOR UPDATE OF s
 `,[customerId]);
 return result.rows;
}

async function effectiveAddons(customerId,{client=null,includeBlocked=false}={}){const db=client||{query};const result=await db.query(`
 SELECT s.*,p.*,s.id AS subscription_id,p.id AS plan_id,
        COALESCE(s.plan_name_snapshot,p.name) AS contract_plan_name,
        COALESCE(s.plan_code_snapshot,p.code) AS contract_plan_code,
        COALESCE(s.price_minor_snapshot,p.price_minor) AS contract_price_minor,
        COALESCE(s.currency_snapshot,p.currency) AS contract_currency,
        COALESCE(s.billing_interval_snapshot,p.billing_interval) AS contract_billing_interval,
        COALESCE(s.duration_days_snapshot,p.duration_days) AS contract_duration_days,
        a.access_expires_at,public.subscription_access_blocked(s.customer_id,s.source,s.provider_subscription_id) AS blocked
 FROM effective_customer_addons a
 JOIN subscriptions s ON s.id=a.subscription_id
 JOIN plans p ON p.id=a.plan_id
 WHERE a.customer_id=$1 AND ($2::boolean OR public.subscription_access_blocked(s.customer_id,s.source,s.provider_subscription_id)=FALSE)
 ORDER BY a.access_expires_at DESC,s.created_at DESC
 `,[customerId,Boolean(includeBlocked)]);return result.rows}
function recurringConflict(message){
 const error=new Error(message);
 error.code='RECURRING_SUBSCRIPTION_CONFLICT';
 return error;
}
async function assertNoOtherLiveRecurring(client,customerId,excludeId=null,targetPlanId=null){
 const base=`s.customer_id=$1 AND s.superseded_by IS NULL AND s.id<>COALESCE($2::uuid,'00000000-0000-0000-0000-000000000000'::uuid) AND s.source IN('stripe','paypal') AND s.billing_mode='subscription' AND s.status IN('active','trialing','past_due','paused') AND s.current_period_end>NOW()`;
 if(!targetPlanId){const result=await client.query(`SELECT s.id FROM subscriptions s WHERE ${base} LIMIT 1 FOR UPDATE`,[customerId,excludeId]);if(result.rowCount)throw recurringConflict('A recurring subscription is already active for this customer. Change or cancel it instead of creating another one.');return;}
 const target=await client.query('SELECT id,is_addon,service_type FROM plans WHERE id=$1',[targetPlanId]);if(!target.rowCount)throw new Error('Plan not found.');
 if(target.rows[0].is_addon){const result=await client.query(`SELECT s.id FROM subscriptions s WHERE ${base} AND s.plan_id=$3 LIMIT 1 FOR UPDATE`,[customerId,excludeId,targetPlanId]);if(result.rowCount)throw recurringConflict('This customer already has an active recurring subscription for this add-on.');return;}
 const result=await client.query(`SELECT s.id,s.service_type_snapshot,p.service_type,p.name FROM subscriptions s JOIN plans p ON p.id=s.plan_id WHERE ${base} AND COALESCE(p.is_addon,FALSE)=FALSE FOR UPDATE OF s`,[customerId,excludeId]);
 const conflict=result.rows.find(row=>serviceScope.overlaps(row,target.rows[0]));
 if(conflict)throw recurringConflict(`A recurring ${serviceScope.label(conflict)} subscription is already active for this customer. Change or cancel that service instead of creating another overlapping subscription.`);
}
async function markSuperseded(client,{subscriptionId,replacementId,reason='plan_change'}){await client.query(`UPDATE subscriptions SET superseded_by=$2,replaced_at=NOW(),replacement_reason=$3,updated_at=NOW() WHERE id=$1 AND superseded_by IS NULL`,[subscriptionId,replacementId,String(reason||'').slice(0,200)])}
module.exports={RENEWAL_GRACE_HOURS,renewalGraceSql,LIVE_STATUSES,recurringProvider,audienceAllows,assertAudience,effectiveSubscription,livePrimarySubscription,effectiveStremioSubscription,effectiveEmbySubscription,liveFreeJellyfinSubscription,lockLiveFreeClaimSubscriptions,effectiveAddons,assertNoOtherLiveRecurring,markSuperseded};
