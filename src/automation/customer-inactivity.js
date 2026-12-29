'use strict';

const { query } = require('../db');
const lifecyclePolicy = require('../entitlements/jellyfin-lifecycle-policy');
const playbackAccounting = require('../jellyfin/playback-accounting');

const HOLD_TYPE = 'inactivity_policy';
const FREE_POLICY_DEFAULTS = Object.freeze({
    firstPlaybackGraceDays: 3,
    playbackWindowDays: 7,
    minimumPlaybackMinutes: 30
});

function asDate(value) {
    if (!value) return null;
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date : null;
}

function boundedInt(value, min, max, fallback) {
    const n = Number.parseInt(value, 10);
    return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}

// A partial or malformed plan policy must never alter existing removal deadlines.
function completePlanPolicy(row) {
    return Number.isInteger(Number(row.plan_free_first_playback_grace_days)) && Number(row.plan_free_first_playback_grace_days) >= 1 && Number(row.plan_free_first_playback_grace_days) <= 3650 &&
        Number.isInteger(Number(row.plan_free_playback_window_days)) && Number(row.plan_free_playback_window_days) >= 1 && Number(row.plan_free_playback_window_days) <= 365 &&
        Number.isInteger(Number(row.plan_free_minimum_playback_minutes)) && Number(row.plan_free_minimum_playback_minutes) >= 1 && Number(row.plan_free_minimum_playback_minutes) <= 1000000;
}
function planPolicySql(alias='p') {
    const values = [["firstPlaybackGraceDays","first_playback_grace_days",3650],["playbackWindowDays","playback_window_days",365],["minimumPlaybackMinutes","minimum_playback_minutes",1000000]];
    const valid = values.map(([key,,max]) => {
        const raw = `${alias}.inactivity_policy #>> '{freeInactivity,${key}}'`;
        return `CASE WHEN ${raw} ~ '^[0-9]{1,7}$' THEN (${raw})::int BETWEEN 1 AND ${max} ELSE FALSE END`;
    }).join(' AND ');
    return values.map(([key,name]) => `CASE WHEN ${valid} THEN (${alias}.inactivity_policy #>> '{freeInactivity,${key}}')::int END AS plan_free_${name}`).join(',\n            ');
}

function planPolicy(row = {}, globalCfg = {}) {
    const complete = completePlanPolicy(row);
    return {
        enabled: Boolean(globalCfg.enabled),
        dryRun: Boolean(globalCfg.dryRun),
        firstPlaybackGraceDays: boundedInt(
            complete ? row.plan_free_first_playback_grace_days : row.free_first_playback_grace_days,
            1,
            3650,
            FREE_POLICY_DEFAULTS.firstPlaybackGraceDays
        ),
        playbackWindowDays: boundedInt(
            complete ? row.plan_free_playback_window_days : row.free_playback_window_days,
            1,
            365,
            FREE_POLICY_DEFAULTS.playbackWindowDays
        ),
        minimumPlaybackMinutes: boundedInt(
            complete ? row.plan_free_minimum_playback_minutes : row.free_minimum_playback_minutes,
            1,
            1000000,
            FREE_POLICY_DEFAULTS.minimumPlaybackMinutes
        ),
        thresholdOwner: complete ? 'free_plan' : 'free_server_legacy_fallback'
    };
}

function assessUsage(row, policy, now = Date.now()) {
    const allocationStartAt = asDate(row.allocation_start_at)
        || asDate(row.account_created_at)
        || asDate(row.starts_at);
    const rawFirstPlaybackAt = asDate(row.first_playback_at);
    const rawLastPlaybackAt = asDate(row.last_playback_at);
    const firstPlaybackAt = rawFirstPlaybackAt
        && (!allocationStartAt || rawFirstPlaybackAt >= allocationStartAt)
        ? rawFirstPlaybackAt
        : null;
    const lastPlaybackAt = rawLastPlaybackAt
        && (!allocationStartAt || rawLastPlaybackAt >= allocationStartAt)
        ? rawLastPlaybackAt
        : null;
    const hasPlayback = Boolean(firstPlaybackAt || lastPlaybackAt);
    const effectiveFirstPlaybackAt = firstPlaybackAt || lastPlaybackAt;
    const seconds = Math.max(0, Number(row.playback_seconds || 0));

    const windowMs = policy.playbackWindowDays * 86400000;
    const allocationMs = allocationStartAt ? allocationStartAt.getTime() : null;
    const firstPlaybackDeadline = allocationMs == null
        ? null
        : allocationMs + policy.firstPlaybackGraceDays * 86400000;

    // Rule 1 removes places nobody uses. Someone who has played, even after the
    // deadline, is using the place and is judged by Rule 2 instead. Only
    // surviving history is visible here: old plays are pruned, so "the oldest
    // play is late" must never be read as "the first play was late".
    const firstPlaybackEligible = Boolean(
        firstPlaybackDeadline != null
        && now >= firstPlaybackDeadline
        && !hasPlayback
    );

    // Rule 2 uses fixed periods counted from the allocation, not a rolling
    // window. `seconds` covers the last completed period plus the current one,
    // so within a period it only grows: old playback ageing out can never cause
    // a removal, and meeting one period always leaves the whole next period.
    const sqlIndex = Number(row.usage_period_index);
    const periodIndex = row.usage_period_index != null && Number.isInteger(sqlIndex) && sqlIndex >= 0
        ? sqlIndex
        : allocationMs == null ? 0 : Math.max(0, Math.floor((now - allocationMs) / windowMs));
    const minimumSeconds = policy.minimumPlaybackMinutes * 60;
    const retentionReadyAt = effectiveFirstPlaybackAt
        ? effectiveFirstPlaybackAt.getTime() + windowMs
        : null;
    const usageEligible = Boolean(
        retentionReadyAt != null
        && now >= retentionReadyAt
        && periodIndex >= 1
        && seconds < minimumSeconds
    );

    // What the customer must reach next, and by when.
    const periodEndAt = allocationMs == null ? null : allocationMs + (periodIndex + 1) * windowMs;
    let targetSeconds = Math.max(0, Number(row.current_period_seconds ?? row.playback_seconds ?? 0));
    let usageDeadlineMs = null;
    if (retentionReadyAt != null && periodEndAt != null) {
        const judgedBeforePeriodEnd = periodIndex >= 1 && retentionReadyAt < periodEndAt && seconds < minimumSeconds;
        if (judgedBeforePeriodEnd) {
            targetSeconds = seconds;
            usageDeadlineMs = retentionReadyAt;
        } else {
            // Once met, the date shown is simply when the next period begins.
            usageDeadlineMs = targetSeconds >= minimumSeconds
                ? periodEndAt
                : Math.max(periodEndAt, retentionReadyAt);
        }
    }

    return {
        allocationStartAt,
        firstPlaybackAt: effectiveFirstPlaybackAt,
        lastPlaybackAt,
        lastActivityAt: asDate(row.last_activity_at), // display only; never retention authority
        hasPlayback,
        referenceAt: lastPlaybackAt || allocationStartAt,
        observationStartedAt: hasPlayback ? effectiveFirstPlaybackAt : allocationStartAt,
        seconds,
        targetSeconds,
        usageDeadlineAt: usageDeadlineMs == null ? null : new Date(usageDeadlineMs),
        firstPlaybackEligible,
        usageEligible
    };
}

async function candidates(globalCfg = null, { customerId = null } = {}) {
    globalCfg = globalCfg || await lifecyclePolicy.get();
    if (!globalCfg.enabled) return [];

    const result = await query(`
        WITH free_access AS (
          SELECT DISTINCT ON (s.customer_id)
            s.customer_id,
            s.id subscription_id,
            s.plan_id,
            s.media_server_id,
            s.starts_at,
            s.current_period_end,
            s.created_at subscription_created_at,
            p.code plan_code,
            p.name plan_name,
            ${planPolicySql()}
          FROM subscriptions s
          JOIN plans p ON p.id=s.plan_id
          WHERE s.superseded_by IS NULL
            AND s.starts_at<=NOW()
            AND (
              (
                s.status IN ('active','trialing','past_due','paused')
                AND s.current_period_end>NOW()
              )
              OR (
                COALESCE(s.service_extension_days,0)>0
                AND s.status IN ('active','trialing','past_due','paused','cancelled','expired')
                AND s.current_period_end+((s.service_extension_days||' days')::interval)>NOW()
              )
            )
            AND p.is_free_tier=TRUE
            AND p.price_minor=0
            AND COALESCE(p.is_addon,FALSE)=FALSE
            AND COALESCE(NULLIF(s.service_type_snapshot,''),p.service_type,'jellyfin') IN ('jellyfin','bundle')
            AND ($2::uuid IS NULL OR s.customer_id=$2::uuid)
          ORDER BY s.customer_id,s.created_at DESC
        )
        SELECT
          fa.*,
          ja.id account_id,
          ja.server_id,
          ja.jellyfin_user_id,
          ja.jellyfin_username,
          ja.created_at account_created_at,
          ja.access_lane_changed_at,
          ja.inactivity_observation_reset_at,
          ja.last_activity_at,
          allocation.allocation_start_at,
          js.name server_name,
          js.free_first_playback_grace_days,
          js.free_playback_window_days,
          js.free_minimum_playback_minutes,
          COALESCE(c.display_name,u.username,c.email,'Customer') customer_name,
          COALESCE(c.email,u.email) email,
          c.automation_protected,
          c.automation_protected_reason,
          EXISTS(
            SELECT 1
            FROM customer_entitlement_overrides active_override
            WHERE active_override.customer_id=fa.customer_id
              AND active_override.subscription_id=fa.subscription_id
              AND active_override.permanent_access=TRUE
              AND active_override.revoked_at IS NULL
          ) permanent_access,
          admin_ctl.mode admin_jellyfin_mode,
          us.first_playback_at,
          us.last_playback_at,
          COALESCE(us.playback_seconds,0)::bigint playback_seconds,
          COALESCE(us.current_period_seconds,0)::bigint current_period_seconds,
          usage_period.period_index usage_period_index,
          EXISTS(
            SELECT 1 FROM active_playback_sessions aps
            WHERE aps.jellyfin_account_id=ja.id
          ) currently_playing,
          EXISTS(
            SELECT 1 FROM customer_access_holds h
            WHERE h.customer_id=fa.customer_id
              AND h.hold_type=$1
              AND h.source_key=('plan:'||fa.plan_id::text)
              AND h.released_at IS NULL
              AND (
                h.metadata->>'subscriptionId'=fa.subscription_id::text
                OR (
                  h.metadata->>'subscriptionId' IS NULL
                  AND h.created_at>=fa.subscription_created_at
                )
              )
          ) already_held
        FROM free_access fa
        JOIN customers c ON c.id=fa.customer_id
        LEFT JOIN app_users u ON u.id=c.user_id
        LEFT JOIN customer_service_admin_control admin_ctl
          ON admin_ctl.customer_id=fa.customer_id
         AND admin_ctl.service='jellyfin'
        JOIN jellyfin_accounts ja
          ON ja.customer_id=fa.customer_id
         AND ja.account_purpose='jellyfin'
         AND ja.access_lane='free'
         AND ja.disabled=FALSE
         -- Explicit administrator server pins are the current placement
         -- authority; otherwise use the persisted subscription assignment.
         -- Preserve legacy single-lane behaviour only when neither exists.
         AND (
           COALESCE(
             CASE WHEN admin_ctl.mode='admin_server_pin' THEN admin_ctl.server_id END,
             fa.media_server_id
           ) IS NULL
           OR ja.server_id=COALESCE(
             CASE WHEN admin_ctl.mode='admin_server_pin' THEN admin_ctl.server_id END,
             fa.media_server_id
           )
         )
        JOIN jellyfin_servers js ON js.id=ja.server_id
        LEFT JOIN LATERAL (
          SELECT MAX(revoked_at) resumed_at
          FROM customer_entitlement_overrides ceo
          WHERE ceo.customer_id=fa.customer_id
            AND ceo.subscription_id=fa.subscription_id
            AND ceo.permanent_access=FALSE
            AND ceo.revoked_at IS NOT NULL
            AND ceo.revoked_at<=NOW()
        ) automation_resume ON TRUE
        LEFT JOIN LATERAL (
          SELECT GREATEST(
            fa.starts_at,
            ja.created_at,
            ja.access_lane_changed_at,
            COALESCE(automation_resume.resumed_at,'-infinity'::timestamptz)
          ) allocation_start_at
        ) allocation ON TRUE
        -- Fixed usage periods counted from the allocation, which never moves.
        LEFT JOIN LATERAL (
          SELECT
            idx.period_index,
            allocation.allocation_start_at+GREATEST(idx.period_index-1,0)*idx.period_length counted_from,
            allocation.allocation_start_at+idx.period_index*idx.period_length current_from
          FROM (
            SELECT
              len.period_length,
              GREATEST(0,FLOOR(EXTRACT(EPOCH FROM (NOW()-allocation.allocation_start_at))/EXTRACT(EPOCH FROM len.period_length)))::int period_index
            FROM (
              SELECT GREATEST(1,COALESCE(fa.plan_free_playback_window_days,js.free_playback_window_days,7))*INTERVAL '24 hours' period_length
            ) len
          ) idx
        ) usage_period ON TRUE
        LEFT JOIN LATERAL (
          SELECT
            MIN(ph.started_at) FILTER (
              WHERE ph.started_at>=allocation.allocation_start_at
                AND ph.started_at<NOW()
            ) first_playback_at,
            MAX(COALESCE(ph.ended_at,ph.last_seen_at,ph.started_at)) FILTER (
              WHERE ph.started_at>=allocation.allocation_start_at
                AND ph.started_at<NOW()
            ) last_playback_at,
            COALESCE(SUM(
              ${playbackAccounting.watchedSecondsInWindowSql('ph','usage_period.counted_from')}
            ) FILTER (
              WHERE ph.started_at>=allocation.allocation_start_at
                AND COALESCE(ph.ended_at,ph.last_seen_at)>usage_period.counted_from
                AND ph.started_at<NOW()
            ),0)::bigint playback_seconds,
            COALESCE(SUM(
              ${playbackAccounting.watchedSecondsInWindowSql('ph','usage_period.current_from')}
            ) FILTER (
              WHERE ph.started_at>=allocation.allocation_start_at
                AND COALESCE(ph.ended_at,ph.last_seen_at)>usage_period.current_from
                AND ph.started_at<NOW()
            ),0)::bigint current_period_seconds
          FROM playback_history ph
          WHERE ph.customer_id=fa.customer_id
            AND ph.server_id=ja.server_id
            AND (
              ph.jellyfin_account_id=ja.id
              OR (
                ph.jellyfin_account_id IS NULL
                AND (
                  ph.access_lane_snapshot='free'
                  OR ph.access_lane_snapshot IS NULL
                )
              )
            )
        ) us ON TRUE
        WHERE NOT EXISTS(
          SELECT 1 FROM customer_bans b
          WHERE b.customer_id=fa.customer_id
            AND b.revoked_at IS NULL
            AND b.blocks_service_access=TRUE
        )
        ORDER BY COALESCE(us.last_playback_at,allocation.allocation_start_at),customer_name
    `, [HOLD_TYPE, customerId || null]);

    return result.rows.map(row => {
        const policy = planPolicy(row, globalCfg);
        const assessment = assessUsage(row, policy);
        const usageTriggered = assessment.firstPlaybackEligible || assessment.usageEligible;
        const adminProtected = Boolean(
            row.automation_protected
            || row.permanent_access
            || String(row.admin_jellyfin_mode || '') === 'admin_present'
        );
        const adminRemoved = String(row.admin_jellyfin_mode || '') === 'admin_removed';
        const eligible = policy.enabled
            && !row.currently_playing
            && !adminProtected
            && !adminRemoved
            && usageTriggered;
        const triggers = [];

        if (assessment.firstPlaybackEligible) {
            triggers.push(`no first Free Server playback within ${policy.firstPlaybackGraceDays} day(s) of this allocation`);
        }
        if (assessment.usageEligible) {
            triggers.push(
                `${Math.floor(assessment.seconds / 60)} min played on Free Server in the last completed ${policy.playbackWindowDays}-day period and since, below ${policy.minimumPlaybackMinutes} min`
            );
        }

        const reasons = [];
        if (!policy.enabled) reasons.push('Free Server inactivity automation is paused');
        if (row.currently_playing) reasons.push('currently playing on Free Server');
        if (adminProtected) reasons.push(row.automation_protected ? 'automatic cleanup protection' : 'explicit admin/permanent protection');
        if (adminRemoved) reasons.push('Jellyfin access already marked removed by administrator');
        if (policy.enabled && !usageTriggered) {
            reasons.push(
                assessment.hasPlayback
                    ? 'Free Server playback requirement is satisfied or the first playback is still inside its initial window'
                    : 'first-play grace period has not expired'
            );
        }

        return {
            ...row,
            policy,
            first_playback_at: assessment.firstPlaybackAt,
            last_playback_at: assessment.lastPlaybackAt,
            last_activity_at: assessment.lastActivityAt,
            allocation_start_at: assessment.allocationStartAt,
            playback_seconds: assessment.seconds,
            target_seconds: assessment.targetSeconds,
            usage_deadline_at: assessment.usageDeadlineAt,
            inactive_reference_at: assessment.referenceAt,
            observation_started_at: assessment.observationStartedAt,
            has_playback: assessment.hasPlayback,
            admin_protected: adminProtected,
            eligible,
            usage_triggered: usageTriggered,
            repairExistingHold: Boolean(row.already_held && eligible),
            triggers,
            reasons
        };
    });
}

module.exports = {
    HOLD_TYPE,
    FREE_POLICY_DEFAULTS,
    planPolicySql,
    planPolicy,
    serverPolicy: planPolicy,
    assessUsage,
    candidates
};
