'use strict';

const { transaction } = require('../db');
const accounting = require('./playback-accounting-core');

let lastErrorWarningAt = 0;

// The observation ledger is the only source of paused-aware watch time that Free Server rules can trust, so it is on unless an
// operator explicitly opts out with PLAYBACK_ACCOUNTING_SHADOW_ENABLED=false.
function enabled() {
  return process.env.PLAYBACK_ACCOUNTING_SHADOW_ENABLED !== 'false';
}

// A session whose position never advanced (no progress reports) can only be estimated from wall-clock time, so it is capped.
function unreportedCapSeconds(env = process.env) {
  const parsed = Number.parseInt(env.STREAM_POLICY_UNREPORTED_CREDIT_MINUTES, 10);
  const minutes = Number.isFinite(parsed) ? Math.min(720, Math.max(5, parsed)) : 120;
  return minutes * 60;
}

/**
 * SQL for the seconds of one playback_history row that fall inside [windowStart, NOW()]. Single definition shared by Free Server
 * enforcement and customer display so the number a customer sees is the number the rules act on.
 * - Rows with an observation ledger use paused-aware observed watch time, prorated to the part of the session inside the window.
 * - Older rows without a ledger keep wall-clock time (never below what the ledger would give), capped when no progress was reported.
 */
function watchedSecondsInWindowSql(alias, windowStartSql) {
  const end = `LEAST(COALESCE(${alias}.ended_at,${alias}.last_seen_at),NOW())`;
  const clipped = `GREATEST(0,EXTRACT(EPOCH FROM (${end}-GREATEST(${alias}.started_at,${windowStartSql}))))`;
  const total = `GREATEST(0,EXTRACT(EPOCH FROM (${end}-${alias}.started_at)))`;
  const cap = Math.trunc(unreportedCapSeconds());
  return `CASE
    WHEN ${alias}.observed_last_at IS NOT NULL THEN
      CASE WHEN ${total}<=0 THEN 0
           ELSE LEAST(${clipped},LEAST(43200,GREATEST(0,COALESCE(${alias}.observed_watch_seconds,0)))*${clipped}/${total}) END
    WHEN ${alias}.progress_reported IS TRUE THEN LEAST(43200,${clipped})
    ELSE LEAST(${cap},${clipped})
  END`;
}

/**
 * Side-by-side observation ledger stored on the existing playback_history row.
 * This code never mutates started_at, ended_at, last_seen_at, entitlement
 * state, or the duration calculations used by the customer portal.
 */
async function record(input) {
  if (!enabled()) return { skipped: 'disabled' };
  if (!input?.serverId || !input?.playbackKey) return { skipped: 'no_identity' };
  const eventAt = new Date(input.at);
  if (!Number.isFinite(eventAt.getTime()) ||
      eventAt.getTime() > Date.now() + 120000) return { skipped: 'invalid_timestamp' };

  return transaction(async client => {
    const result = await client.query(`
      SELECT id,started_at,ended_at,
             observed_watch_seconds,observed_confirmed_seconds,
             observed_anchor_at,observed_last_at,
             observed_last_position_ticks,observed_last_paused,
             observed_sample_count,observed_last_source,observed_ended
      FROM playback_history
      WHERE server_id=$1 AND playback_key=$2
      FOR UPDATE
    `, [input.serverId, input.playbackKey]);
    if (!result.rowCount) return { skipped: 'history_not_found' };
    const row = result.rows[0];
    if (row.ended_at && input.event !== 'stop') return { skipped: 'already_ended' };

    const previous = row.observed_last_at ? {
      startedAt: row.observed_anchor_at,
      observedAt: row.observed_last_at,
      positionTicks: row.observed_last_position_ticks,
      isPaused: row.observed_last_paused,
      watchSeconds: row.observed_watch_seconds,
      confirmedSeconds: row.observed_confirmed_seconds,
      samples: row.observed_sample_count,
      lastSource: row.observed_last_source,
      ended: row.observed_ended
    } : null;
    const next = accounting.advance(previous, {
      ...input, at: eventAt, startedAt: row.started_at
    });
    if (!next || next === previous) return { skipped: 'out_of_order' };

    await client.query(`
      UPDATE playback_history SET
        observed_watch_seconds=$2,
        observed_confirmed_seconds=$3,
        observed_anchor_at=$4,
        observed_last_at=$5,
        observed_last_position_ticks=$6,
        observed_last_paused=$7,
        observed_sample_count=$8,
        observed_last_source=$9,
        observed_ended=$10
      WHERE id=$1
    `, [
      row.id, next.watchSeconds, next.confirmedSeconds,
      next.startedAt, next.observedAt, next.positionTicks,
      next.isPaused, next.samples, next.lastSource, next.ended
    ]);
    return {
      recorded: true,
      watchedSeconds: next.watchSeconds,
      confirmedSeconds: next.confirmedSeconds,
      observations: next.samples
    };
  });
}

// Shadow write failures must not break legacy playback capture or stream
// policies; report a bounded warning until an operator can investigate.
async function recordSafely(input) {
  if (!enabled()) return;
  try {
    await record(input);
  } catch (error) {
    if (Date.now() - lastErrorWarningAt > 60000) {
      lastErrorWarningAt = Date.now();
      console.warn('Native shadow playback accounting failed:', error.message);
    }
  }
}

module.exports = { enabled, record, recordSafely, unreportedCapSeconds, watchedSecondsInWindowSql };
