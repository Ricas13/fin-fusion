'use strict';

// Additive, idempotent schema transitions that are safe for the previous web
// generation during a rolling deployment. These files live beside normal
// migrations so clean installs and deploy tooling execute them, but they are
// deliberately NOT written to schema_migrations. Readiness therefore remains
// anchored to the latest versioned migration shared by N and N-1.
const REPEATABLE_COMPATIBILITY_MIGRATIONS = new Set([
  '20261003113000_customer_media_location_assignment.sql',
  '20261005151000_same_plan_access_extensions.sql',
  '20261007182500_stremio_install_token_aliases.sql',
  '20261007183000_stremio_retired_token_provider.sql',
  '20261007184500_restore_stremio_bounded_index_cadence.sql',
  '20261007190000_stremio_external_index_shadow.sql',
  '20261031230000_checkout_operator_resolution.sql',
  '20261031233000_playback_progress_reporting.sql',
  '20261105204500_native_playback_accounting_shadow.sql',
  '20261127150000_paid_time_survives_repurchase.sql',
  '20261128120000_carried_paid_time_on_auto_renewal.sql',
  '20261128134500_extension_discount_redemptions.sql',
  '20261128150000_independent_paid_extension_recovery.sql',
  '20261128153000_prepared_paid_value_transfer.sql',
  '20261128170000_retire_plisio_gateway.sql',
  '20261211120000_recurring_renewal_grace.sql',
  '20261225120000_one_time_payment_grace.sql',
  '20261225121000_one_time_winback_offers.sql',
  '20261225122000_free_server_waiting_list.sql',
  '20261225123000_keep_watch_history.sql',
  '20261225124000_watchdog_alerts.sql',
  '20261225125000_remove_retired_paypal_history_job.sql',
  '20261225126000_faster_customer_lookups.sql',
  '20261229123000_keep_recent_security_history.sql',
  '20261229123100_admin_sign_in_alerts.sql'
]);

// Database functions the application calls that only a repeatable migration
// installs. Keep in step with the grant lists in those migrations, in order.
const REQUIRED_FUNCTIONS = Object.freeze([
  'public.prepaid_access_covered(uuid,text,jsonb,integer,uuid)',
  'public.prepaid_lanes_overlap(text,text)',
  'public.prepaid_paid_time(uuid)',
  'public.prepaid_row_is_recurring(text,text,text)',
  'public.prepaid_stack_anchors(uuid,uuid,text,jsonb,integer,boolean)',
  'public.prepaid_row_is_queueable(text,text,text,jsonb)',
  'public.pull_prepaid_queue(uuid,text,timestamptz,numeric,uuid,timestamptz)',
  'public.shift_prepaid_queue_after_end_change(uuid,integer,timestamptz)',
  'public.carryable_paid_time(uuid,text,text,integer,integer,uuid)',
  'public.carry_candidates(uuid)',
  'public.carried_time_precheck(uuid,uuid,jsonb)',
  'public.carried_time_total_days(uuid,uuid,timestamptz,timestamptz,numeric)',
  'public.rebalance_carried_time(uuid)',
  'public.carry_paid_time(uuid,uuid,numeric,text)',
  'public.carry_all_paid_time(uuid,jsonb,text)',
  'public.apply_carried_change(uuid,integer)',
  'public.reverse_carried_paid_time(uuid,text)',
  'public.reverse_carried_paid_time_by_payment(text,text,boolean,text)',
  'public.reduce_carried_paid_time(uuid,numeric,boolean,text)',
  'public.return_carried_paid_time(uuid,text)',
  'public.subscription_access_blocked(uuid,text,text)',
  'public.recover_independent_paid_extensions(uuid)'
]);

function isRepeatableCompatibilityMigration(filename) {
  return REPEATABLE_COMPATIBILITY_MIGRATIONS.has(String(filename || ''));
}

function latestVersionedMigration(files) {
  return (Array.isArray(files) ? files : [])
    .filter(file => String(file).endsWith('.sql'))
    .filter(file => !isRepeatableCompatibilityMigration(file))
    .sort()
    .at(-1) || null;
}

module.exports = {
  REPEATABLE_COMPATIBILITY_MIGRATIONS,
  REQUIRED_FUNCTIONS,
  isRepeatableCompatibilityMigration,
  latestVersionedMigration
};
