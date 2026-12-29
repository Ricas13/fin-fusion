'use strict';

const { query } = require('../db');
const { soft } = require('../platform/soft-failure');

// Accounts are re-checked all day and nearly every check changes nothing. Keep
// the first and the latest of an unbroken run of identical successes per day;
// failures, unfinished runs and every change of outcome are always kept.
async function collapseRoutineSuccess(runId) {
    return query(`
        WITH cur AS (
            SELECT id,customer_id,subscription_id,action,detail,started_at
            FROM provisioning_runs WHERE id=$1 AND status='succeeded'
        ), earlier AS (
            SELECT p.id,p.status,p.subscription_id,p.detail,p.started_at,
                   ROW_NUMBER() OVER (ORDER BY p.started_at DESC,p.id DESC) AS position
            FROM cur
            CROSS JOIN LATERAL (
                SELECT r.id,r.status,r.subscription_id,r.detail,r.started_at
                FROM provisioning_runs r
                WHERE r.customer_id=cur.customer_id AND r.action=cur.action AND r.id<>cur.id
                  AND r.started_at<=cur.started_at
                ORDER BY r.started_at DESC,r.id DESC
                LIMIT 2
            ) p
        )
        DELETE FROM provisioning_runs doomed
        USING cur
        WHERE doomed.id=(SELECT id FROM earlier WHERE position=1)
          AND 2=(
              SELECT COUNT(*) FROM earlier e
              WHERE e.status='succeeded'
                AND e.subscription_id IS NOT DISTINCT FROM cur.subscription_id
                AND e.detail IS NOT DISTINCT FROM cur.detail
                AND e.started_at>=date_trunc('day',cur.started_at)
          )
    `, [runId]).then(result => result.rowCount).catch(soft('jellyfin/provisioning-run-history collapse', () => 0));
}

// Recorded only when the outcome differs from the last one for this customer and lane.
async function recordLaneOutcome(customerId, outcome) {
    return query(`
        INSERT INTO audit_log(action,entity_type,entity_id,metadata)
        SELECT 'entitlement.reconcile_lane','customer',$1::text,$2::jsonb
        WHERE $2::jsonb IS DISTINCT FROM (
            SELECT metadata FROM audit_log
            WHERE entity_type='customer' AND entity_id=$1::text
              AND action='entitlement.reconcile_lane' AND metadata->>'lane'=$3
            ORDER BY created_at DESC,id DESC LIMIT 1
        )
    `, [customerId, JSON.stringify(outcome), outcome.lane]);
}

module.exports = { collapseRoutineSuccess, recordLaneOutcome };
