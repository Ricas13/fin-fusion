'use strict';

const crypto = require('crypto');
const { getPool, query, transaction } = require('../db');
const { mapServers } = require('./server-concurrency');

const RETENTION_INTERVAL_MS = 3600000;
const { encryptString } = require('../crypto');
const registry = require('./registry');
const playbackAccounting = require('./playback-accounting');

const ENFORCEMENT_ACK = 'I_UNDERSTAND_THIS_STOPS_PLAYBACK';
const ADVISORY_LOCK_ID = 637441013;
const sessionMotion = new Map();

function intEnv(name, fallback, min, max) {
    const value = Number.parseInt(process.env[name] || '', 10);
    if (!Number.isFinite(value)) return fallback;
    return Math.max(min, Math.min(max, value));
}

function config() {
    const requestedMode = String(process.env.STREAM_POLICY_MODE || 'observe').toLowerCase() === 'enforce'
        ? 'enforce'
        : 'observe';
    const acknowledged = process.env.STREAM_POLICY_ENFORCEMENT_ACK === ENFORCEMENT_ACK;
    return {
        requestedMode,
        effectiveMode: requestedMode === 'enforce' && acknowledged ? 'enforce' : 'observe',
        acknowledged,
        activeWindowSeconds: intEnv('STREAM_POLICY_ACTIVE_WINDOW_SECONDS', 120, 30, 600),
        graceSeconds: intEnv('STREAM_POLICY_GRACE_SECONDS', 45, 10, 900),
        // A session Jellyfin still lists but that has shown no activity and no movement for this long
        // is treated as abandoned: it stops accruing watch time and is closed.
        staleSessionSeconds: intEnv('STREAM_POLICY_STALE_SESSION_HOURS', 6, 1, 48) * 3600,
        // How long after its last reported activity a still-listed, motionless, unpaused session may keep
        // earning watch time. It covers a client that only reports the start (a whole film is credited),
        // but a ghost session that Jellyfin keeps listing can never earn more than this.
        unreportedCreditSeconds: intEnv('STREAM_POLICY_UNREPORTED_CREDIT_MINUTES', 120, 5, 720) * 60,
        confirmationsRequired: intEnv('STREAM_POLICY_CONFIRMATIONS', 2, 2, 10),
        countPaused: process.env.STREAM_POLICY_COUNT_PAUSED === 'true',
        historyRetentionDays: intEnv('ACTIVITY_RETENTION_DAYS', 90, 7, 3650),
        eventRetentionDays: intEnv('POLICY_EVENT_RETENTION_DAYS', 365, 30, 3650)
    };
}

function playbackMethod(session) {
    const method = String(session?.PlayState?.PlayMethod || '').toLowerCase();
    if (method === 'directplay') return 'directplay';
    if (method === 'directstream') return 'directstream';
    if (method === 'transcode' || session?.TranscodingInfo) return 'transcode';
    return 'unknown';
}

function playbackKey(serverId, session) {
    const playSessionId = session?.PlayState?.PlaySessionId || '';
    const itemId = session?.NowPlayingItem?.Id || '';
    return crypto
        .createHash('sha256')
        .update(`${serverId}|${session.Id}|${playSessionId}|${itemId}`)
        .digest('hex');
}

function motionKey(serverId, session) {
    return `${serverId}|${String(session?.Id || '')}|${String(session?.NowPlayingItem?.Id || '')}`;
}

function positionMoved(serverId, session) {
    const key = motionKey(serverId, session);
    const rawTicks = Number(session?.PlayState?.PositionTicks);
    const positionTicks = Number.isFinite(rawTicks) ? rawTicks : null;
    const previous = sessionMotion.get(key) || null;
    sessionMotion.set(key, { positionTicks, observedAt: Date.now() });
    return positionTicks !== null
        && previous?.positionTicks !== null
        && previous?.positionTicks !== undefined
        && Number(previous.positionTicks) !== positionTicks;
}

function pruneMotion(serverId, seenKeys) {
    const prefix = `${serverId}|`;
    for (const key of sessionMotion.keys()) {
        if (key.startsWith(prefix) && !seenKeys.has(key)) sessionMotion.delete(key);
    }
}

function effectiveStreamLimit(entitlement) {
    if (!entitlement) return null;
    if (entitlement.jellyfin_access_model === 'household_network') return null;
    const streams = Number(entitlement.streams);
    return Number.isInteger(streams) && streams > 0 ? streams : 1;
}

function normalizeSession(serverId, account, entitlement, session) {
    const state = session.PlayState || {};
    const transcodeReasons = Array.isArray(session?.TranscodingInfo?.TranscodeReasons)
        ? session.TranscodingInfo.TranscodeReasons
        : [];
    return {
        serverId,
        sessionId: String(session.Id),
        playbackKey: playbackKey(serverId, session),
        customerId: account.customer_id,
        accountId: account.id,
        accessLane: account.access_lane||'primary',
        jellyfinUserId: account.jellyfin_user_id,
        playSessionId: state.PlaySessionId || null,
        itemId: session?.NowPlayingItem?.Id || null,
        itemName: session?.NowPlayingItem?.Name || null,
        itemType: session?.NowPlayingItem?.Type || null,
        clientName: session.Client || null,
        deviceName: session.DeviceName || null,
        deviceId: session.DeviceId || null,
        applicationVersion: session.ApplicationVersion || null,
        remoteEndpointEncrypted: session.RemoteEndPoint ? encryptString(session.RemoteEndPoint) : null,
        method: playbackMethod(session),
        transcodeReasons,
        isPaused: Boolean(state.IsPaused),
        positionTicks: Number.isFinite(Number(state.PositionTicks)) ? Number(state.PositionTicks) : null,
        lastActivityAt: session.LastActivityDate ? new Date(session.LastActivityDate) : null,
        streamLimit: effectiveStreamLimit(entitlement),
        supportsMediaControl: session.SupportsMediaControl === true,
        raw: session
    };
}

async function activeEntitlements() {
    const result = await query(`
        SELECT DISTINCT ON (s.customer_id)
            s.customer_id,s.id AS subscription_id,p.id AS plan_id,p.code,p.streams,p.jellyfin_access_model,
            s.current_period_end + (COALESCE(s.service_extension_days,0)||' days')::interval AS access_expires_at
        FROM subscriptions s
        JOIN plans p ON p.id=s.plan_id
        JOIN customers c ON c.id=s.customer_id
        WHERE s.superseded_by IS NULL
          AND s.starts_at<=NOW()
          AND c.access_paused_at IS NULL
          AND (
              (s.status IN ('active','trialing','past_due','paused') AND s.current_period_end>NOW())
              OR (COALESCE(s.service_extension_days,0)>0
                  AND s.status IN ('active','trialing','past_due','paused','cancelled','expired')
                  AND s.current_period_end+(s.service_extension_days||' days')::interval>NOW())
          )
        ORDER BY s.customer_id,
                 (s.current_period_end+(COALESCE(s.service_extension_days,0)||' days')::interval) DESC,
                 s.created_at DESC
    `);
    return new Map(result.rows.map(row => [row.customer_id, row]));
}

async function managedAccountsByServer() {
    const result = await query(`
        SELECT ja.id,ja.customer_id,ja.server_id,ja.jellyfin_user_id,ja.disabled,ja.access_lane,
               js.name AS server_name,js.enabled,js.health_status
        FROM jellyfin_accounts ja
        JOIN jellyfin_servers js ON js.id=ja.server_id
        WHERE js.enabled=TRUE
          AND COALESCE(ja.account_purpose,'jellyfin')<>'stremio_internal'
    `);
    const byServer = new Map();
    for (const row of result.rows) {
        if (!byServer.has(row.server_id)) byServer.set(row.server_id, []);
        byServer.get(row.server_id).push(row);
    }
    return byServer;
}

// A play that was closed and then comes back after a real pause is a NEW period of watching. The
// earlier period is kept as its own finished row; the live row restarts at the new observation.
// Without this the idle gap between the two would be counted as watch time.
// Shorter than Jellyfin's own active window (120 s) so a normal pause-and-resume is one play, but any real
// interruption starts a new period rather than being counted as watching.
const RESUME_SEGMENT_GAP_SECONDS = 120;

// `advance=false` records the first observation of a play but never moves last_seen_at forward for an
// existing row. It is used when a session carries no usable activity timestamp, so such a session cannot
// earn watch time just by still being listed.
async function upsertHistorySession(s, seenAt = new Date(), progressReported = false, { advance = true } = {}) {
    const observedAt = seenAt instanceof Date && Number.isFinite(seenAt.getTime()) ? seenAt : new Date();
    // The archive/restart and the upsert are one atomic step so a concurrent webhook cannot interleave.
    await transaction(async client => {
        await client.query(`
            WITH old AS (
                SELECT * FROM playback_history
                WHERE server_id=$1 AND playback_key=$2 AND ended_at IS NOT NULL
                  AND $5::boolean
                  AND $3::timestamptz > ended_at + ($4::int * INTERVAL '1 second')
                FOR UPDATE
            ), archived AS (
                INSERT INTO playback_history(
                    server_id,customer_id,jellyfin_account_id,jellyfin_user_id,playback_key,jellyfin_session_id,item_id,item_name,item_type,
                    client_name,device_name,playback_method,transcode_reasons,started_at,last_seen_at,ended_at,ended_reason,access_lane_snapshot,progress_reported,
                    observed_watch_seconds,observed_confirmed_seconds,observed_anchor_at,observed_last_at,
                    observed_last_position_ticks,observed_last_paused,observed_sample_count,observed_last_source,observed_ended
                )
                SELECT server_id,customer_id,jellyfin_account_id,jellyfin_user_id,
                       playback_key||':seg:'||(EXTRACT(EPOCH FROM ended_at)::bigint)::text,
                       jellyfin_session_id,item_id,item_name,item_type,client_name,device_name,playback_method,transcode_reasons,
                       started_at,last_seen_at,ended_at,ended_reason,access_lane_snapshot,progress_reported,
                       observed_watch_seconds,observed_confirmed_seconds,observed_anchor_at,observed_last_at,
                       observed_last_position_ticks,observed_last_paused,observed_sample_count,observed_last_source,observed_ended
                FROM old
                ON CONFLICT (server_id,playback_key) DO NOTHING
                RETURNING 1
            )
            UPDATE playback_history ph
            SET started_at=$3::timestamptz,last_seen_at=$3::timestamptz,ended_at=NULL,ended_reason=NULL,progress_reported=FALSE,
                observed_watch_seconds=NULL,observed_confirmed_seconds=NULL,observed_anchor_at=NULL,
                observed_last_at=NULL,observed_last_position_ticks=NULL,observed_last_paused=NULL,
                observed_sample_count=NULL,observed_last_source=NULL,observed_ended=NULL
            FROM old
            WHERE ph.id=old.id AND EXISTS (SELECT 1 FROM archived)
        `, [s.serverId, s.playbackKey, observedAt, RESUME_SEGMENT_GAP_SECONDS, Boolean(advance)]);
        await client.query(`
            INSERT INTO playback_history(
                server_id,customer_id,jellyfin_account_id,playback_key,jellyfin_session_id,item_id,item_name,item_type,
                client_name,device_name,playback_method,transcode_reasons,started_at,last_seen_at,access_lane_snapshot,progress_reported
            ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$13,$14,$15)
            ON CONFLICT(server_id,playback_key) DO UPDATE SET
                customer_id=EXCLUDED.customer_id,
                jellyfin_account_id=EXCLUDED.jellyfin_account_id,
                last_seen_at=CASE WHEN $16::boolean THEN GREATEST(playback_history.last_seen_at,EXCLUDED.last_seen_at) ELSE playback_history.last_seen_at END,
                playback_method=EXCLUDED.playback_method,
                transcode_reasons=EXCLUDED.transcode_reasons,
                progress_reported=COALESCE(playback_history.progress_reported,FALSE) OR EXCLUDED.progress_reported,
                -- An observation that does not advance the play (no usable activity timestamp) never reopens a closed row.
                ended_at=CASE WHEN $16::boolean THEN NULL ELSE playback_history.ended_at END,
                ended_reason=CASE WHEN $16::boolean THEN NULL ELSE playback_history.ended_reason END
        `, [
            s.serverId,s.customerId,s.accountId,s.playbackKey,s.sessionId,s.itemId,s.itemName,s.itemType,
            s.clientName,s.deviceName,s.method,JSON.stringify(s.transcodeReasons),observedAt,s.accessLane||null,Boolean(progressReported),Boolean(advance)
        ]);
    });

    // Shadow accounting never changes the legacy timeline or enforcement.
    // A session with no trustworthy activity timestamp must not earn credit.
    if (advance) {
        await playbackAccounting.recordSafely({
            serverId: s.serverId, playbackKey: s.playbackKey,
            at: observedAt, positionTicks: s.positionTicks,
            isPaused: s.isPaused, source: 'poll', event: 'progress'
        });
    }
}

async function upsertObservedSession(s) {
    const prior = await query(`
        SELECT playback_key,first_seen_at
        FROM active_playback_sessions
        WHERE server_id=$1 AND jellyfin_session_id=$2
    `, [s.serverId, s.sessionId]);

    if (prior.rowCount && prior.rows[0].playback_key !== s.playbackKey) {
        await query(`
            UPDATE playback_history
            SET ended_at=COALESCE(ended_at,NOW()),ended_reason=COALESCE(ended_reason,'item_changed'),last_seen_at=NOW()
            WHERE server_id=$1 AND playback_key=$2
        `, [s.serverId, prior.rows[0].playback_key]);
    }

    const resetFirstSeen = !prior.rowCount || prior.rows[0].playback_key !== s.playbackKey;
    const active = await query(`
        INSERT INTO active_playback_sessions(
            server_id,jellyfin_session_id,playback_key,customer_id,jellyfin_account_id,jellyfin_user_id,
            play_session_id,item_id,item_name,item_type,client_name,device_name,application_version,
            remote_endpoint_encrypted,playback_method,transcode_reasons,is_paused,position_ticks,
            last_activity_at,stream_limit,first_seen_at,last_seen_at,over_limit_confirmations
        ) VALUES(
            $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16::jsonb,$17,$18,$19,$20,NOW(),NOW(),0
        )
        ON CONFLICT(server_id,jellyfin_session_id) DO UPDATE SET
            playback_key=EXCLUDED.playback_key,
            customer_id=EXCLUDED.customer_id,
            jellyfin_account_id=EXCLUDED.jellyfin_account_id,
            jellyfin_user_id=EXCLUDED.jellyfin_user_id,
            play_session_id=EXCLUDED.play_session_id,
            item_id=EXCLUDED.item_id,
            item_name=EXCLUDED.item_name,
            item_type=EXCLUDED.item_type,
            client_name=EXCLUDED.client_name,
            device_name=EXCLUDED.device_name,
            application_version=EXCLUDED.application_version,
            remote_endpoint_encrypted=COALESCE(active_playback_sessions.remote_endpoint_encrypted,EXCLUDED.remote_endpoint_encrypted),
            playback_method=EXCLUDED.playback_method,
            transcode_reasons=EXCLUDED.transcode_reasons,
            is_paused=EXCLUDED.is_paused,
            position_ticks=EXCLUDED.position_ticks,
            last_activity_at=EXCLUDED.last_activity_at,
            stream_limit=EXCLUDED.stream_limit,
            first_seen_at=CASE WHEN active_playback_sessions.playback_key <> EXCLUDED.playback_key THEN NOW() ELSE active_playback_sessions.first_seen_at END,
            last_seen_at=NOW(),
            over_limit_confirmations=CASE WHEN active_playback_sessions.playback_key <> EXCLUDED.playback_key THEN 0 ELSE active_playback_sessions.over_limit_confirmations END
        RETURNING first_seen_at,over_limit_confirmations
    `, [
        s.serverId,s.sessionId,s.playbackKey,s.customerId,s.accountId,s.jellyfinUserId,
        s.playSessionId,s.itemId,s.itemName,s.itemType,s.clientName,s.deviceName,s.applicationVersion,
        s.remoteEndpointEncrypted,s.method,JSON.stringify(s.transcodeReasons),s.isPaused,s.positionTicks,
        s.lastActivityAt,s.streamLimit
    ]);

    await upsertHistorySession(s, new Date(), s.positionMoved === true);

    s.firstSeenAt = resetFirstSeen ? new Date() : new Date(active.rows[0].first_seen_at);
    s.confirmations = Number(active.rows[0].over_limit_confirmations || 0);
    return s;
}

async function closeMissingSessions(serverId, accountIds, seenPlaybackKeys, seenActiveSessionIds) {
    if (accountIds.length) {
        const params = [serverId, accountIds];
        let seenClause = '';
        if (seenPlaybackKeys.length) {
            params.push(seenPlaybackKeys);
            seenClause = 'AND NOT (playback_key=ANY($3::text[]))';
        }
        await query(`
            UPDATE playback_history
            SET ended_at=COALESCE(ended_at,NOW()),ended_reason=COALESCE(ended_reason,'not_seen'),last_seen_at=NOW()
            WHERE server_id=$1
              AND jellyfin_account_id=ANY($2::uuid[])
              AND ended_at IS NULL
              ${seenClause}
        `, params);
    }

    const existing = await query(`
        SELECT jellyfin_session_id
        FROM active_playback_sessions
        WHERE server_id=$1
          AND jellyfin_account_id=ANY($2::uuid[])
    `, [serverId, accountIds]);
    for (const row of existing.rows) {
        if (seenActiveSessionIds.has(row.jellyfin_session_id)) continue;
        await query(`
            DELETE FROM active_playback_sessions
            WHERE server_id=$1 AND jellyfin_session_id=$2
        `, [serverId, row.jellyfin_session_id]);
    }
}

function isAbandoned(session, cfg) {
    const last = session.lastActivityAt instanceof Date && Number.isFinite(session.lastActivityAt.getTime()) ? session.lastActivityAt.getTime() : null;
    return last !== null && Date.now() - last > cfg.staleSessionSeconds * 1000;
}

async function closeStaleSession(session) {
    await query(`
        UPDATE playback_history
        SET ended_at=COALESCE(ended_at,last_seen_at),ended_reason=COALESCE(ended_reason,'stale_session')
        WHERE server_id=$1 AND playback_key=$2 AND ended_at IS NULL
    `, [session.serverId, session.playbackKey]);
    await query(`DELETE FROM active_playback_sessions WHERE server_id=$1 AND jellyfin_session_id=$2`, [session.serverId, session.sessionId]);
}

async function pollServer(serverId, accounts, entitlements, cfg) {
    const activeEndpoint = `/Sessions?activeWithinSeconds=${encodeURIComponent(cfg.activeWindowSeconds)}`;
    const [sessions, activeSessions] = await Promise.all([
        registry.request(serverId, '/Sessions'),
        registry.request(serverId, activeEndpoint)
    ]);
    if (!Array.isArray(sessions) || !Array.isArray(activeSessions)) {
        throw new Error('Jellyfin sessions response was not an array');
    }

    const activeIds = new Set(activeSessions
        .filter(session => session?.Id && session?.NowPlayingItem)
        .map(session => String(session.Id)));
    const accountByUser = new Map(accounts.map(a => [String(a.jellyfin_user_id).toLowerCase(), a]));
    const seenPlaybackKeys = [];
    const seenActive = new Set();
    const seenMotionKeys = new Set();
    const managed = [];

    for (const session of sessions) {
        if (!session?.Id || !session?.UserId || !session?.NowPlayingItem) continue;
        const account = accountByUser.get(String(session.UserId).toLowerCase());
        if (!account) continue;
        const entitlement = entitlements.get(account.customer_id) || null;
        const normalized = normalizeSession(serverId, account, entitlement, session);
        const key = motionKey(serverId, session);
        seenMotionKeys.add(key);
        const moved = positionMoved(serverId, session);
        const policyFresh = activeIds.has(normalized.sessionId) || moved;
        if (moved) normalized.lastActivityAt = new Date();
        normalized.positionMoved = moved;
        seenPlaybackKeys.push(normalized.playbackKey);

        if (policyFresh) {
            seenActive.add(normalized.sessionId);
            managed.push(await upsertObservedSession(normalized));
        } else if (isAbandoned(normalized, cfg)) {
            // Listed by Jellyfin but silent and not moving for hours: stop accruing watch time. The
            // row keeps the last time it was genuinely active and is closed as stale.
            await closeStaleSession(normalized);
        } else {
            const lastActive = normalized.lastActivityAt instanceof Date && Number.isFinite(normalized.lastActivityAt.getTime()) ? normalized.lastActivityAt : null;
            // Paused: time stops at the last activity. Listed but silent and motionless: it keeps earning only
            // up to the unreported-credit allowance after the last activity. With NO usable activity timestamp
            // there is nothing to measure from, so the play is recorded on first sight but never extended.
            const pausedAt = lastActive && normalized.isPaused
                ? lastActive
                : lastActive
                    ? new Date(Math.min(Date.now(), lastActive.getTime() + cfg.unreportedCreditSeconds * 1000))
                    : new Date();
            await upsertHistorySession(normalized, pausedAt, moved, { advance: Boolean(lastActive) });
        }
    }

    await closeMissingSessions(
        serverId,
        accounts.map(account => account.id),
        seenPlaybackKeys,
        seenActive
    );
    // Any play that has not advanced for the stale threshold is finished, whether or not Jellyfin still lists it
    // and whether or not it carries an activity timestamp (such sessions no longer extend, so they would stay open).
    await query(`
        UPDATE playback_history
        SET ended_at=last_seen_at,ended_reason='stale_session'
        WHERE server_id=$1 AND jellyfin_account_id=ANY($2::uuid[]) AND ended_at IS NULL
          AND last_seen_at < NOW() - ($3::int * INTERVAL '1 second')
    `, [serverId, accounts.map(account => account.id), cfg.staleSessionSeconds]);
    pruneMotion(serverId, seenMotionKeys);
    return managed;
}

async function policyEvent({ session, mode, decision, streamCount, streamLimit, reason, detail = {} }) {
    await query(`
        INSERT INTO stream_policy_events(
            customer_id,server_id,jellyfin_account_id,jellyfin_session_id,mode,decision,stream_count,stream_limit,reason,detail,access_lane_snapshot
        ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11)
    `, [
        session?.customerId || null, session?.serverId || null, session?.accountId || null, session?.sessionId || null,
        mode, decision, streamCount ?? null, streamLimit ?? null, reason, JSON.stringify(detail), session?.accessLane || null
    ]);
}

async function freshCustomerSnapshot(customerId, cfg) {
    const accountsResult = await query(`
        SELECT ja.id,ja.customer_id,ja.server_id,ja.jellyfin_user_id
        FROM jellyfin_accounts ja
        JOIN jellyfin_servers js ON js.id=ja.server_id
        WHERE ja.customer_id=$1
          AND js.enabled=TRUE
          AND COALESCE(ja.account_purpose,'jellyfin')<>'stremio_internal'
    `, [customerId]);
    const byServer = new Map();
    for (const account of accountsResult.rows) {
        if (!byServer.has(account.server_id)) byServer.set(account.server_id, []);
        byServer.get(account.server_id).push(account);
    }

    const current = [];
    for (const [serverId, accounts] of byServer) {
        const accountByUser = new Map(accounts.map(a => [String(a.jellyfin_user_id).toLowerCase(), a]));
        let sessions;
        try {
            sessions = await registry.request(serverId, `/Sessions?activeWithinSeconds=${encodeURIComponent(cfg.activeWindowSeconds)}`);
        } catch (error) {
            return { reliable: false, error: error.message, sessions: [] };
        }
        if (!Array.isArray(sessions)) return { reliable: false, error: 'Unexpected sessions response', sessions: [] };
        for (const session of sessions) {
            if (!session?.Id || !session?.UserId || !session?.NowPlayingItem) continue;
            const account = accountByUser.get(String(session.UserId).toLowerCase());
            if (!account) continue;
            current.push({
                serverId,
                accountId: account.id,
                customerId,
                sessionId: String(session.Id),
                playbackKey: playbackKey(serverId, session),
                deviceId: session.DeviceId || null,
                isPaused: Boolean(session?.PlayState?.IsPaused),
                supportsMediaControl: session.SupportsMediaControl === true
            });
        }
    }
    return { reliable: true, sessions: current };
}

function concurrencyLimitMessage(streamLimit) {
    const limit = Math.max(1, Number(streamLimit) || 1);
    return {
        Header: 'Concurrent stream limit reached',
        Text: `Your plan allows ${limit} concurrent stream${limit === 1 ? '' : 's'}. No additional concurrent streams are allowed. This extra playback session will now stop.`,
        TimeoutMs: 8000
    };
}

function matchingSession(s, candidate) {
    return s.serverId === candidate.serverId
        && s.sessionId === candidate.sessionId
        && s.playbackKey === candidate.playbackKey;
}

function countableSnapshot(snapshot, cfg) {
    return snapshot.sessions.filter(s => cfg.countPaused || !s.isPaused);
}

function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function sendConcurrencyLimitMessage(candidate, streamLimit) {
    try {
        await registry.request(
            candidate.serverId,
            `/Sessions/${encodeURIComponent(candidate.sessionId)}/Message`,
            { method: 'POST', body: concurrencyLimitMessage(streamLimit), timeoutMs: 5000 }
        );
        return { attempted: true, requestAccepted: true };
    } catch (error) {
        return { attempted: true, requestAccepted: false, error: error.message };
    }
}

async function finalizePolicyStop(candidate, streamCount, streamLimit, cfg, detail = {}) {
    await query(`
        UPDATE playback_history
        SET ended_at=NOW(),ended_reason='policy_stop',last_seen_at=NOW()
        WHERE server_id=$1 AND playback_key=$2
    `, [candidate.serverId, candidate.playbackKey]);
    await query(`
        DELETE FROM active_playback_sessions
        WHERE server_id=$1 AND jellyfin_session_id=$2
    `, [candidate.serverId, candidate.sessionId]);
    await policyEvent({
        session: candidate, mode: cfg.effectiveMode, decision: 'stopped',
        streamCount, streamLimit, reason: 'confirmed_concurrent_stream_limit', detail
    });
    return true;
}

async function verifyAfterStop(candidate, streamLimit, cfg) {
    await delay(750);
    const fresh = await freshCustomerSnapshot(candidate.customerId, cfg);
    if (!fresh.reliable) return { reliable: false, error: fresh.error, sessions: [], countable: [], stillPresent: null };
    const countable = countableSnapshot(fresh, cfg);
    return {
        reliable: true,
        sessions: fresh.sessions,
        countable,
        stillPresent: countable.find(s => matchingSession(s, candidate)) || null,
        withinLimit: countable.length <= streamLimit
    };
}

async function recordClearedViolation(candidate, streamCount, streamLimit, cfg, detail = {}) {
    await policyEvent({
        session: candidate, mode: cfg.effectiveMode, decision: 'skipped_safety',
        streamCount, streamLimit, reason: 'violation_cleared_before_action', detail
    });
    return false;
}

async function stopSessionSafely(candidate, streamLimit, cfg) {
    const fresh = await freshCustomerSnapshot(candidate.customerId, cfg);
    if (!fresh.reliable) {
        await policyEvent({
            session: candidate, mode: cfg.effectiveMode, decision: 'skipped_safety',
            streamCount: null, streamLimit, reason: 'revalidation_failed', detail: { error: fresh.error }
        });
        return false;
    }

    const countable = countableSnapshot(fresh, cfg);
    if (countable.length <= streamLimit) {
        await policyEvent({
            session: candidate, mode: cfg.effectiveMode, decision: 'skipped_safety',
            streamCount: countable.length, streamLimit, reason: 'violation_cleared_before_action'
        });
        return false;
    }

    const stillPresent = countable.find(s => matchingSession(s, candidate));
    if (!stillPresent) {
        await policyEvent({
            session: candidate, mode: cfg.effectiveMode, decision: 'skipped_safety',
            streamCount: countable.length, streamLimit, reason: 'candidate_changed_before_action'
        });
        return false;
    }

    const notice = await sendConcurrencyLimitMessage(candidate, streamLimit);
    let directStopError = null;
    try {
        await registry.request(
            candidate.serverId,
            `/Sessions/${encodeURIComponent(candidate.sessionId)}/Playing/Stop`,
            { method: 'POST' }
        );
    } catch (error) {
        directStopError = error;
    }

    if (!directStopError) {
        const verified = await verifyAfterStop(candidate, streamLimit, cfg);
        if (!verified.reliable) {
            await policyEvent({
                session: candidate, mode: cfg.effectiveMode, decision: 'stop_failed',
                streamCount: countable.length, streamLimit, reason: 'post_stop_revalidation_failed',
                detail: { error: verified.error, notice, supportsMediaControl: stillPresent.supportsMediaControl }
            });
            return false;
        }
        if (!verified.stillPresent) {
            return finalizePolicyStop(candidate, countable.length, streamLimit, cfg, {
                method: 'playback_stop',
                notice,
                supportsMediaControl: stillPresent.supportsMediaControl
            });
        }
        if (verified.withinLimit) {
            return recordClearedViolation(candidate, verified.countable.length, streamLimit, cfg, {
                phase: 'post_stop_verification',
                notice,
                supportsMediaControl: stillPresent.supportsMediaControl
            });
        }
    }

    const deviceId = stillPresent.deviceId || candidate.deviceId || null;
    if (!deviceId) {
        await policyEvent({
            session: candidate, mode: cfg.effectiveMode, decision: 'stop_failed',
            streamCount: countable.length, streamLimit, reason: directStopError ? 'jellyfin_stop_failed' : 'jellyfin_stop_did_not_end_session',
            detail: { error: directStopError?.message || null, notice, fallback: 'device_id_unavailable', supportsMediaControl: stillPresent.supportsMediaControl }
        });
        return false;
    }

    const sameDeviceSessions = countable.filter(s => s.deviceId === deviceId && !matchingSession(s, candidate));
    if (sameDeviceSessions.length) {
        await policyEvent({
            session: candidate, mode: cfg.effectiveMode, decision: 'stop_failed',
            streamCount: countable.length, streamLimit, reason: directStopError ? 'jellyfin_stop_failed' : 'jellyfin_stop_did_not_end_session',
            detail: {
                error: directStopError?.message || null,
                notice,
                fallback: 'device_logout_blocked_to_preserve_other_active_session',
                sameDeviceActiveSessions: sameDeviceSessions.length,
                supportsMediaControl: stillPresent.supportsMediaControl
            }
        });
        return false;
    }

    try {
        await registry.request(
            candidate.serverId,
            `/Devices?id=${encodeURIComponent(deviceId)}`,
            { method: 'DELETE' }
        );
    } catch (error) {
        await policyEvent({
            session: candidate, mode: cfg.effectiveMode, decision: 'stop_failed',
            streamCount: countable.length, streamLimit, reason: 'jellyfin_force_logout_failed',
            detail: { error: error.message, directStopError: directStopError?.message || null, notice, supportsMediaControl: stillPresent.supportsMediaControl }
        });
        return false;
    }

    const forced = await verifyAfterStop(candidate, streamLimit, cfg);
    if (!forced.reliable) {
        await policyEvent({
            session: candidate, mode: cfg.effectiveMode, decision: 'stop_failed',
            streamCount: countable.length, streamLimit, reason: 'post_stop_revalidation_failed',
            detail: { error: forced.error, notice, fallback: 'device_logout', supportsMediaControl: stillPresent.supportsMediaControl }
        });
        return false;
    }
    if (!forced.stillPresent) {
        return finalizePolicyStop(candidate, countable.length, streamLimit, cfg, {
            method: 'device_logout_fallback',
            notice,
            supportsMediaControl: stillPresent.supportsMediaControl
        });
    }
    if (forced.withinLimit) {
        return recordClearedViolation(candidate, forced.countable.length, streamLimit, cfg, {
            phase: 'post_device_logout_verification',
            notice,
            supportsMediaControl: stillPresent.supportsMediaControl
        });
    }

    await policyEvent({
        session: candidate, mode: cfg.effectiveMode, decision: 'stop_failed',
        streamCount: countable.length, streamLimit, reason: 'jellyfin_stop_did_not_end_session',
        detail: { notice, fallback: 'device_logout_did_not_clear_session', supportsMediaControl: stillPresent.supportsMediaControl }
    });
    return false;
}

async function evaluatePolicies(sessions, pollsReliable, cfg) {
    const groups = new Map();
    for (const session of sessions) {
        if (!session.customerId || !Number.isInteger(Number(session.streamLimit)) || Number(session.streamLimit) < 1) continue;
        if (!groups.has(session.customerId)) groups.set(session.customerId, []);
        groups.get(session.customerId).push(session);
    }

    const summary = { customers: groups.size, violations: 0, stopped: 0, skipped: 0 };
    for (const group of groups.values()) {
        const countable = group.filter(s => cfg.countPaused || !s.isPaused);
        const streamLimit = Math.min(...group.map(s => Number(s.streamLimit)).filter(Number.isFinite));
        if (countable.length <= streamLimit) {
            await query(`UPDATE active_playback_sessions SET over_limit_confirmations=0 WHERE customer_id=$1`, [group[0].customerId]);
            continue;
        }

        summary.violations += 1;
        const newestFirst = [...countable].sort((a, b) => new Date(b.firstSeenAt) - new Date(a.firstSeenAt));
        const overflowCount = countable.length - streamLimit;
        const overflow = newestFirst.slice(0, overflowCount);
        const overflowKeys = new Set(overflow.map(s => `${s.serverId}:${s.sessionId}`));

        for (const s of group) {
            if (!overflowKeys.has(`${s.serverId}:${s.sessionId}`)) {
                await query(`
                    UPDATE active_playback_sessions SET over_limit_confirmations=0
                    WHERE server_id=$1 AND jellyfin_session_id=$2
                `, [s.serverId, s.sessionId]);
            }
        }

        for (const candidate of overflow) {
            const updated = await query(`
                UPDATE active_playback_sessions
                SET over_limit_confirmations=over_limit_confirmations+1
                WHERE server_id=$1 AND jellyfin_session_id=$2
                RETURNING over_limit_confirmations,first_seen_at
            `, [candidate.serverId, candidate.sessionId]);
            if (!updated.rowCount) continue;
            candidate.confirmations = Number(updated.rows[0].over_limit_confirmations || 0);
            candidate.firstSeenAt = new Date(updated.rows[0].first_seen_at);
            const ageSeconds = (Date.now() - candidate.firstSeenAt.getTime()) / 1000;

            if (ageSeconds < cfg.graceSeconds) {
                await policyEvent({
                    session: candidate, mode: cfg.effectiveMode, decision: 'pending',
                    streamCount: countable.length, streamLimit, reason: 'grace_period',
                    detail: { ageSeconds: Math.floor(ageSeconds), graceSeconds: cfg.graceSeconds }
                });
                continue;
            }
            if (candidate.confirmations < cfg.confirmationsRequired) {
                await policyEvent({
                    session: candidate, mode: cfg.effectiveMode, decision: 'pending',
                    streamCount: countable.length, streamLimit, reason: 'confirmation_threshold',
                    detail: { confirmations: candidate.confirmations, required: cfg.confirmationsRequired }
                });
                continue;
            }
            if (!pollsReliable) {
                summary.skipped += 1;
                await policyEvent({
                    session: candidate, mode: cfg.effectiveMode, decision: 'skipped_safety',
                    streamCount: countable.length, streamLimit, reason: 'incomplete_server_snapshot'
                });
                continue;
            }
            if (cfg.effectiveMode !== 'enforce') {
                await policyEvent({
                    session: candidate, mode: 'observe', decision: 'would_stop',
                    streamCount: countable.length, streamLimit,
                    reason: cfg.requestedMode === 'enforce' && !cfg.acknowledged
                        ? 'enforcement_ack_missing'
                        : 'observe_only'
                });
                continue;
            }

            if (await stopSessionSafely(candidate, streamLimit, cfg)) summary.stopped += 1;
            else summary.skipped += 1;
        }
    }
    return summary;
}

let retentionCheckedAt = 0;
async function retentionCleanup(cfg, now = Date.now()) {
    // Clearing out rows that are years old does not need doing on every poll.
    if (now - retentionCheckedAt < RETENTION_INTERVAL_MS) return;
    retentionCheckedAt = now;
    await query(`DELETE FROM playback_history WHERE COALESCE(ended_at,last_seen_at) < NOW() - ($1::int * INTERVAL '1 day')`, [cfg.historyRetentionDays]);
    await query(`DELETE FROM stream_policy_events WHERE created_at < NOW() - ($1::int * INTERVAL '1 day')`, [cfg.eventRetentionDays]);
}

async function runActivityPolicyCycle() {
    const cfg = config();
    const pool = getPool();
    const lockClient = await pool.connect();
    let locked = false;
    try {
        const lock = await lockClient.query('SELECT pg_try_advisory_lock($1) AS locked', [ADVISORY_LOCK_ID]);
        locked = Boolean(lock.rows[0]?.locked);
        if (!locked) return { skipped: true, reason: 'another_monitor_is_running' };

        const entitlements = await activeEntitlements();
        const accountsByServer = await managedAccountsByServer();
        const observed = [];
        const failures = [];

        const polls = await mapServers(accountsByServer, async ([serverId, accounts]) => {
            try { return { sessions: await pollServer(serverId, accounts, entitlements, cfg) }; }
            catch (error) { return { failure: { serverId, error: error.message } }; }
        });
        for (const poll of polls) {
            if (poll.failure) failures.push(poll.failure);
            else observed.push(...poll.sessions);
        }

        const policy = await evaluatePolicies(observed, failures.length === 0, cfg);
        await retentionCleanup(cfg);
        return {
            skipped: false,
            mode: cfg.effectiveMode,
            requestedMode: cfg.requestedMode,
            observedStreams: observed.length,
            serverFailures: failures,
            ...policy
        };
    } finally {
        if (locked) {
            try { await lockClient.query('SELECT pg_advisory_unlock($1)', [ADVISORY_LOCK_ID]); } catch (_) {}
        }
        lockClient.release();
    }
}

module.exports = {
    ENFORCEMENT_ACK,
    config,
    effectiveStreamLimit,
    runActivityPolicyCycle,
    activeEntitlements
};