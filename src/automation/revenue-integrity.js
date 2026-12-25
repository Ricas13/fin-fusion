'use strict';

const { soft } = require('../platform/soft-failure');
const crypto = require('crypto');
const { query } = require('../db');
const notifications = require('../integrations/notification-dispatch');
const moneyFormat = require('../platform/money-format');
const accessIntegrity = require('../access/access-integrity');
const integrityGuidance = require('./integrity-guidance');
const operations = require('../platform/operations-settings');

const ALERT_BUCKET_MS = 6 * 60 * 60 * 1000;
const ADMIN_ACTOR_ENFORCED_AT = '2026-09-12T08:32:17.000Z';
const LEGACY_ACTORLESS_ADMIN_REPAIR = '20260912113000';

const ACTORLESS_ADMIN_HOLDS_SQL = `
    SELECT h.id,h.customer_id,h.hold_type,h.source_key,h.reason,h.created_at
    FROM customer_access_holds h
    WHERE h.released_at IS NULL
      AND h.actor_user_id IS NULL
      AND h.source_key='admin'
      AND h.hold_type IN('admin_disabled','admin_suspended','admin_hold')
      AND NOT (
        h.created_at < $1::timestamptz
        AND COALESCE(jsonb_typeof(h.metadata),'')='object'
        AND h.metadata @> jsonb_build_object(
          'legacyActorlessAdmin', TRUE,
          'legacyActorRepair', $2::text
        )
        AND NULLIF(h.metadata->>'legacyActorMarkedAt','') IS NOT NULL
        AND EXISTS (
          SELECT 1
          FROM audit_log a
          WHERE a.action='customer.access_hold.legacy_actorless_marked'
            AND a.entity_type='customer'
            AND a.entity_id=h.customer_id::text
            AND a.metadata->>'holdId'=h.id::text
            AND a.metadata->>'repair'=$2::text
            AND a.metadata @> '{"preservedBlockingState":true,"preservedAuthorityIdentity":true}'::jsonb
        )
      )
    ORDER BY h.created_at
    LIMIT 100
`;

const JELLYFIN_ADMIN_AUTHORITY_VIOLATIONS_SQL = `
    SELECT ctl.customer_id,ctl.mode,ctl.server_id,ctl.reason,ctl.updated_at,
           CASE
             WHEN ctl.mode='admin_removed' THEN 'active_account_despite_admin_removed'
             WHEN ctl.mode='admin_server_pin' THEN 'pinned_account_missing_on_target_server'
             ELSE 'account_missing_despite_admin_present'
           END AS violation
    FROM customer_service_admin_control ctl
    WHERE ctl.service='jellyfin'
      AND ctl.updated_at<NOW()-INTERVAL '2 minutes'
      AND (
        (ctl.mode='admin_present' AND NOT EXISTS(
            SELECT 1 FROM jellyfin_accounts ja
            WHERE ja.customer_id=ctl.customer_id
              AND ja.account_purpose='jellyfin'
              AND ja.disabled=FALSE
        ))
        OR
        (
          ctl.mode='admin_server_pin'
          -- A pin owns placement only. It must not create/extend entitlement or
          -- bypass billing/inactivity holds. Only require an account on the
          -- pinned server when canonical Jellyfin entitlement says access is
          -- currently present.
          AND EXISTS(
            SELECT 1
            FROM effective_customer_entitlements e
            WHERE e.customer_id=ctl.customer_id
              AND COALESCE(NULLIF(e.service_type_snapshot,''),e.service_type,'jellyfin') IN('jellyfin','bundle')
              AND COALESCE(e.blocked,FALSE)=FALSE
              AND e.access_expires_at>NOW()
          )
          AND NOT EXISTS(
            SELECT 1 FROM jellyfin_accounts ja
            WHERE ja.customer_id=ctl.customer_id
              AND ja.account_purpose='jellyfin'
              AND ja.disabled=FALSE
              AND ja.server_id=ctl.server_id
          )
        )
        OR
        (ctl.mode='admin_removed' AND EXISTS(
            SELECT 1 FROM jellyfin_accounts ja
            WHERE ja.customer_id=ctl.customer_id
              AND ja.account_purpose='jellyfin'
              AND ja.disabled=FALSE
        ))
      )
    ORDER BY ctl.updated_at
    LIMIT 100
`;

function clean(value, max = 500) {
    return String(value == null ? '' : value)
        .replace(/[\r\n\t\u2028\u2029]+/g, ' ')
        .replace(/\s{2,}/g, ' ')
        .trim()
        .slice(0, max);
}

function finding(kind, row, detail) {
    return {
        kind,
        id: String(row.id || row.customer_id || row.subscription_id || 'unknown'),
        customerId: row.customer_id || row.owner_id || null,
        ...(Array.isArray(row.customer_ids) && row.customer_ids.length ? { customerIds: row.customer_ids.map(String).slice(0, 10) } : {}),
        detail: clean(detail, 900)
    };
}

async function retireObsoleteManualRenewalOperations({ limit = 100 } = {}) {
    const safeLimit = Math.max(1, Math.min(500, Number(limit) || 100));
    const result = await query(`
        WITH candidates AS (
            SELECT po.id
            FROM provider_operations po
            JOIN subscriptions s
              ON s.id::text = COALESCE(
                  NULLIF(po.request_snapshot->>'subscriptionId',''),
                  NULLIF(po.local_reference,'')
              )
            WHERE po.manual_review_required=TRUE
              AND po.state='failed'
              AND po.failure_kind='terminal'
              AND po.operation_type IN('renewal_stop','renewal_resume')
              AND po.provider IN('stripe','paypal')
              AND (
                  COALESCE(s.billing_mode,'')<>'subscription'
                  OR COALESCE(s.source,'')<>po.provider
                  OR NULLIF(s.provider_subscription_id,'') IS NULL
                  OR (
                      NULLIF(po.request_snapshot->>'providerSubscriptionId','') IS NOT NULL
                      AND s.provider_subscription_id IS DISTINCT FROM po.request_snapshot->>'providerSubscriptionId'
                  )
              )
            ORDER BY po.updated_at
            LIMIT $1
            FOR UPDATE OF po SKIP LOCKED
        )
        UPDATE provider_operations po
           SET failure_kind='superseded',
               manual_review_required=FALSE,
               next_attempt_at=NULL,
               provider_result=COALESCE(po.provider_result,'{}'::jsonb)
                   || '{"autoSuperseded":"renewal_target_no_longer_current"}'::jsonb,
               updated_at=NOW()
          FROM candidates c
         WHERE po.id=c.id
         RETURNING po.id,po.provider,po.operation_type,po.owner_id
    `, [safeLimit]);
    return result.rows;
}

async function scan() {
    const findings = [];
    // A terminal renewal operation is only actionable while its original local
    // subscription is still the same live recurring provider contract. If the
    // subscription has since been migrated/manualised/replaced, preserving the
    // operation as audit history is useful but continuing to page an operator is
    // not. Retire those rows before reading the active manual-review set.
    await retireObsoleteManualRenewalOperations();

    // These reads deliberately fail the job if PostgreSQL/schema permissions are
    // broken. A watchdog that silently turns query failures into "0 findings"
    // would recreate the exact failure mode this job exists to prevent.
    //
    // The customer-access invariants intentionally do NOT reuse reconciliation
    // candidate functions. They query durable desired-state authority and actual
    // account state independently, so a bug in the worker cannot teach the
    // watchdog the same wrong answer.
    const [
        permanentRefunds,
        invalidRecurringProviderRefs,
        duplicateProviderIdentities,
        staleAppliedRenewalCredits,
        manualProviderOps,
        deletionFailures,
        staleCreationIntents,
        contaminatedPlans,
        strandedProvisioning,
        processedLossEventsWithoutIncident,
        stalePaymentEvents,
        uncertainNotifications,
        jellyfinAdminAuthorityViolations,
        duplicateActiveJellyfinLanes,
        actorlessAdministrativeHolds,
        accessHoldSummaryDrift
    ] = await Promise.all([
        query(`
            SELECT o.customer_id,o.subscription_id,s.source,s.provider_subscription_id
            FROM customer_entitlement_overrides o
            JOIN subscriptions s ON s.id=o.subscription_id
            WHERE o.permanent_access=TRUE AND o.revoked_at IS NULL
              AND s.refund_terminated_at IS NOT NULL
            ORDER BY o.updated_at
            LIMIT 100
        `),
        query(`
            SELECT id AS subscription_id,customer_id,source,provider_subscription_id,status
            FROM subscriptions
            WHERE billing_mode='subscription'
              AND source IN('stripe','paypal')
              AND status IN('active','trialing','past_due','paused')
              AND (
                (source='stripe' AND (
                  provider_subscription_id IS DISTINCT FROM BTRIM(provider_subscription_id)
                  OR BTRIM(COALESCE(provider_subscription_id,'')) !~* '^sub_'
                ))
                OR
                (source='paypal' AND (
                  provider_subscription_id IS DISTINCT FROM BTRIM(provider_subscription_id)
                  OR BTRIM(COALESCE(provider_subscription_id,'')) !~* '^I-'
                ))
              )
            ORDER BY updated_at
            LIMIT 100
        `),
        query(`
            SELECT MIN(id::text) AS id,
                   LOWER(BTRIM(source)) AS source,
                   BTRIM(provider_subscription_id) AS provider_subscription_id,
                   COUNT(*)::int AS subscription_count,
                   array_agg(DISTINCT customer_id::text ORDER BY customer_id::text) AS customer_ids
            FROM subscriptions
            WHERE source IN('stripe','paypal','plisio')
              AND NULLIF(BTRIM(COALESCE(provider_subscription_id,'')),'') IS NOT NULL
            GROUP BY LOWER(BTRIM(source)),BTRIM(provider_subscription_id)
            HAVING COUNT(*)>1
            ORDER BY COUNT(*) DESC,LOWER(BTRIM(source)),BTRIM(provider_subscription_id)
            LIMIT 100
        `),
        query(`
            SELECT r.id,r.customer_id,r.subscription_id,r.provider_invoice_id,
                   r.provider_adjustment_id,r.currency,r.amount_minor,r.applied_at
            FROM affiliate_credit_renewal_reservations r
            WHERE r.state='provider_applied'
              AND r.applied_at IS NOT NULL
              AND r.applied_at<NOW()-INTERVAL '48 hours'
            ORDER BY r.applied_at
            LIMIT 100
        `),
        query(`
            SELECT id,provider,operation_type,owner_id,last_error,updated_at
            FROM provider_operations
            WHERE manual_review_required=TRUE
            ORDER BY updated_at
            LIMIT 100
        `),
        query(`
            SELECT id,customer_id,status,attempt_count,last_error,updated_at,next_attempt_at
            FROM customer_deletion_jobs
            WHERE status='failed'
               OR (status='running' AND updated_at<NOW()-INTERVAL '20 minutes')
            ORDER BY updated_at
            LIMIT 100
        `),
        query(`
            SELECT id,customer_id,server_id,username,status,remote_user_id,last_error,updated_at
            FROM jellyfin_account_creation_intents
            WHERE updated_at<NOW()-INTERVAL '45 minutes'
            ORDER BY updated_at
            LIMIT 100
        `),
        query(`
            SELECT p.id,p.code,p.name,p.server_class,p.is_free_tier,p.price_minor,p.billing_interval
            FROM plans p
            WHERE p.server_class='free'
              AND COALESCE(p.is_free_tier,FALSE)=FALSE
              AND NOT EXISTS(
                SELECT 1
                FROM plan_server_eligibility pse
                JOIN jellyfin_servers js ON js.id=pse.server_id
                WHERE pse.plan_id=p.id
                  AND COALESCE(js.media_server_type,'jellyfin')=
                      CASE WHEN p.service_type='emby' THEN 'emby' ELSE 'jellyfin' END
              )
            ORDER BY p.updated_at DESC
            LIMIT 100
        `),
        query(`
            SELECT customer_id,status,consecutive_failures,last_error,last_attempt_at,next_attempt_at,updated_at
            FROM customer_provisioning_state
            WHERE status IN('failed','blocked')
              AND (
                consecutive_failures>=2
                OR COALESCE(last_attempt_at,updated_at)<NOW()-INTERVAL '10 minutes'
              )
            ORDER BY COALESCE(last_attempt_at,updated_at)
            LIMIT 100
        `),
        query(`
            SELECT e.id,e.provider,e.provider_event_id,e.event_type,e.processed_at
            FROM payment_events e
            WHERE e.processed_at IS NOT NULL
              AND e.processing_error IS NULL
              AND e.created_at<NOW()-INTERVAL '2 minutes'
              AND (
                (e.provider='stripe' AND e.event_type IN(
                  'charge.refunded','charge.dispute.created','charge.dispute.closed'
                ))
                OR
                (e.provider='paypal' AND e.event_type IN(
                  'PAYMENT.SALE.REFUNDED','PAYMENT.SALE.REVERSED',
                  'PAYMENT.CAPTURE.REFUNDED','PAYMENT.CAPTURE.REVERSED',
                  'CUSTOMER.DISPUTE.CREATED','CUSTOMER.DISPUTE.RESOLVED'
                ))
              )
              AND NOT EXISTS(
                SELECT 1
                FROM payment_incidents pi
                WHERE pi.provider=e.provider
                  AND pi.provider_event_id=e.provider_event_id
              )
            ORDER BY e.created_at
            LIMIT 100
        `),
        query(`
            SELECT id,provider,provider_event_id,event_type,processing_error,processing_started_at,created_at
            FROM payment_events
            WHERE provider IN('stripe','paypal','plisio')
              AND processed_at IS NULL
              AND created_at<NOW()-INTERVAL '45 minutes'
            ORDER BY created_at
            LIMIT 100
        `),
        query(`
            SELECT id,channel,message_type,status,attempts,last_attempt_at,last_error,updated_at
            FROM notification_outbox
            WHERE (
                status='dead'
                AND COALESCE(last_error,'') LIKE 'Delivery outcome is uncertain%'
            ) OR (
                status='sending'
                AND last_attempt_at<NOW()-INTERVAL '20 minutes'
            )
            ORDER BY updated_at
            LIMIT 100
        `),
        query(JELLYFIN_ADMIN_AUTHORITY_VIOLATIONS_SQL),
        query(`
            SELECT customer_id,access_lane,COUNT(*)::int AS active_count,
                   array_agg(id::text ORDER BY created_at) AS account_ids,
                   array_agg(server_id::text ORDER BY created_at) AS server_ids
            FROM jellyfin_accounts
            WHERE account_purpose='jellyfin' AND disabled=FALSE
            GROUP BY customer_id,access_lane
            HAVING COUNT(*)>1 AND MAX(updated_at)<NOW()-INTERVAL '2 minutes'
            ORDER BY COUNT(*) DESC,customer_id
            LIMIT 100
        `),
        query(ACTORLESS_ADMIN_HOLDS_SQL, [ADMIN_ACTOR_ENFORCED_AT, LEGACY_ACTORLESS_ADMIN_REPAIR]),
        query(`
            SELECT c.id AS customer_id,c.access_paused_at,c.access_hold_reason,
                   EXISTS(
                     SELECT 1 FROM customer_access_holds h
                     WHERE h.customer_id=c.id AND h.released_at IS NULL
                   ) AS has_active_hold
            FROM customers c
            WHERE (c.access_paused_at IS NULL AND EXISTS(
                       SELECT 1 FROM customer_access_holds h
                       WHERE h.customer_id=c.id AND h.released_at IS NULL
                   ))
               OR (c.access_paused_at IS NOT NULL AND NOT EXISTS(
                       SELECT 1 FROM customer_access_holds h
                       WHERE h.customer_id=c.id AND h.released_at IS NULL
                   ))
            ORDER BY c.updated_at
            LIMIT 100
        `)
    ]);

    for (const row of permanentRefunds.rows) findings.push(finding('refunded_permanent_access', row, `Refund-terminated subscription ${row.subscription_id} still has Permanent Access.`));
    for (const row of invalidRecurringProviderRefs.rows) findings.push(finding('invalid_recurring_provider_reference', row, `${row.source} recurring subscription ${row.subscription_id} has unusable provider reference ${row.provider_subscription_id || '(missing)'}.`));
    for (const row of duplicateProviderIdentities.rows) findings.push(finding('duplicate_provider_billing_identity', row, `${row.source} provider identity ${row.provider_subscription_id} is attached to ${row.subscription_count} local subscriptions across customer(s) ${(row.customer_ids || []).join(', ')}.`));
    for (const row of staleAppliedRenewalCredits.rows) findings.push(finding('renewal_service_credit_unsettled', row, `Stripe invoice ${row.provider_invoice_id} has had ${moneyFormat.formatMinor(row.amount_minor,row.currency)} of service credit applied at the provider since ${row.applied_at} but the local credit debit is still unsettled.`));
    for (const row of manualProviderOps.rows) findings.push(finding('provider_manual_review', row, `${row.provider} ${row.operation_type} requires manual review${row.last_error ? `: ${row.last_error}` : ''}`));
    for (const row of deletionFailures.rows) findings.push(finding('customer_deletion_stuck', row, `Customer deletion ${row.id} is ${row.status} after ${row.attempt_count || 0} attempt(s)${row.last_error ? `: ${row.last_error}` : ''}`));
    for (const row of staleCreationIntents.rows) findings.push(finding('jellyfin_creation_intent_stale', row, `Jellyfin creation intent ${row.id} remains ${row.status} on server ${row.server_id}${row.last_error ? `: ${row.last_error}` : ''}`));
    for (const row of contaminatedPlans.rows) findings.push(finding('paid_plan_on_free_pool', row, `Plan ${row.code || row.name || row.id} is not a Free plan but uses server_class=free.`));
    for (const row of strandedProvisioning.rows) findings.push(finding('customer_access_not_converged', row, `Customer access is ${row.status} after ${row.consecutive_failures || 0} failure(s)${row.last_error ? `: ${row.last_error}` : ''}`));
    for (const row of processedLossEventsWithoutIncident.rows) findings.push(finding('payment_loss_event_without_incident', row, `${row.provider} ${row.event_type} ${row.provider_event_id} was marked processed but has no durable payment incident.`));
    for (const row of stalePaymentEvents.rows) findings.push(finding('payment_event_stale', row, `${row.provider} ${row.event_type || 'payment event'} ${row.provider_event_id} has remained unprocessed${row.processing_error ? `: ${row.processing_error}` : ''}`));
    for (const row of uncertainNotifications.rows) findings.push(finding('notification_delivery_uncertain', row, `${row.channel} ${row.message_type || 'notification'} ${row.id} has an uncertain delivery outcome after ${row.attempts || 0} attempt(s)${row.last_error ? `: ${row.last_error}` : ''}`));
    for (const row of jellyfinAdminAuthorityViolations.rows) findings.push(finding('jellyfin_admin_authority_violation', row, `${row.violation} for ${row.mode}${row.server_id ? ` on server ${row.server_id}` : ''}${row.reason ? `: ${row.reason}` : ''}`));
    for (const row of duplicateActiveJellyfinLanes.rows) findings.push(finding('jellyfin_duplicate_active_lane', row, `Customer has ${row.active_count} active Jellyfin accounts in ${row.access_lane || 'unknown'} lane across server(s) ${(row.server_ids || []).join(', ')}.`));
    for (const row of actorlessAdministrativeHolds.rows) findings.push(finding('actorless_administrative_hold', row, `Active ${row.hold_type} hold ${row.id} was created without an administrator actor${row.reason ? `: ${row.reason}` : ''}`));
    for (const row of accessHoldSummaryDrift.rows) findings.push(finding('access_hold_summary_drift', row, `Legacy access summary disagrees with canonical holds (access_paused_at=${row.access_paused_at || 'null'}, hasActiveHold=${Boolean(row.has_active_hold)}).`));

    // Access invariants are scanned independently from reconciliation so a bug
    // in the worker cannot teach the watchdog the same wrong answer.
    findings.push(...await accessIntegrity.scan());

    return findings;
}

function fingerprint(findings) {
    return crypto.createHash('sha256')
        .update(findings.map(item => `${item.kind}:${item.id}`).sort().join('|'))
        .digest('hex')
        .slice(0, 24);
}

async function customerNames(findings) {
    const isUuid = id => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
    const ids = [...new Set(findings.slice(0, 40).flatMap(item => [item.customerId, ...(item.customerIds || [])]).map(id => String(id || '')).filter(isUuid))];
    if (!ids.length) return new Map();
    const rows = await query(`SELECT c.id,COALESCE(NULLIF(c.display_name,''),NULLIF(u.username,'')) AS display_name,COALESCE(NULLIF(c.email,''),NULLIF(u.email,'')) AS email FROM customers c LEFT JOIN app_users u ON u.id=c.user_id WHERE c.id=ANY($1::uuid[])`, [ids]).then(r => r.rows).catch(soft('automation/revenue-integrity app_users', () => []));
    return new Map(rows.map(row => [String(row.id), row]));
}

async function notify(findings) {
    if (!findings.length) return null;
    const bucket = Math.floor(Date.now() / ALERT_BUCKET_MS);
    // Plain language: which customer, what it means and what to check, with a link, instead of raw database ids.
    const [customers, settings] = await Promise.all([customerNames(findings), operations.get().catch(() => operations.DEFAULTS)]);
    const baseUrl = settings?.publicBaseUrl || '';
    const alert = integrityGuidance.buildAlert(findings, { customers, baseUrl });
    const adminUrl = alert.singleCustomerId ? integrityGuidance.customerUrl(baseUrl, alert.singleCustomerId) : '';
    return notifications.dispatch({
        eventType: 'automation.integrity.failed',
        subject: alert.subject,
        text: alert.text,
        adminSubject: alert.subject,
        adminText: alert.text,
        dedupeKey: `automation-integrity:${fingerprint(findings)}:${bucket}`,
        templatePayload: { count: findings.length, findings: findings.slice(0, 12), ...(adminUrl ? { adminUrl } : {}) }
    });
}

async function run() {
    const findings = await scan();
    let notification = null;
    if (findings.length) {
        try { notification = await notify(findings); }
        catch (error) { notification = { errors: [clean(error, 900)] }; }
    }
    const warning = findings.length
        ? integrityGuidance.warningLine(findings)
        : null;
    return {
        total: findings.length,
        processed: findings.length,
        failed: findings.length,
        findings,
        notification,
        ...(warning ? { warning } : {})
    };
}

module.exports = {
    ALERT_BUCKET_MS,
    ADMIN_ACTOR_ENFORCED_AT,
    LEGACY_ACTORLESS_ADMIN_REPAIR,
    ACTORLESS_ADMIN_HOLDS_SQL,
    JELLYFIN_ADMIN_AUTHORITY_VIOLATIONS_SQL,
    clean,
    finding,
    retireObsoleteManualRenewalOperations,
    scan,
    fingerprint,
    notify,
    run
};
