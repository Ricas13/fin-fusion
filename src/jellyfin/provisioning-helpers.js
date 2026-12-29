'use strict';

const core = require('./provisioning-engine');
const durableCreation = require('./durable-account-creation');
const recovery = require('./media-access-recovery');
const { query, transaction } = require('../db');
const subscriptionState = require('../entitlements/subscription-state');
const planServers = require('./plan-servers');
const placement = require('./placement');
const adminControl = require('./admin-control');
const userCapacity = require('./user-capacity');
const customerServerChoice = require('./customer-server-choice');

const PLACEMENT_LEASE_MINUTES = 10;

// This module is the dependency-safe helper surface used by the canonical
// multi-service reconciler. Jellyfin customer accounts have one invariant:
// present means enabled. When access is no longer entitled, remove the account
// instead of representing access loss as a disabled Jellyfin user.
const {
  discoverServerLibraries,
  libraryCatalogForServerClass,
  libraryCatalogForPlan,
  upsertReconciliationStatus,
  getPolicyOverride,
  setPolicyOverrideField,
  resetPolicyOverrideField,
  resetAllPolicyOverrides,
  getLibraryOverrides,
  setLibraryOverride,
  resetLibraryOverride,
  resetAllLibraryOverrides,
  getLibrarySelection,
  setLibrarySelection,
  effectivePolicyForCustomer,
  usernameAvailable,
  assertNoActivePlaybackBeforeDelete,
  markPrimaryAccount,
  renameJellyfinAccount
} = core;

function policyBody(effectiveTechnical, disabledOrLibraryAccess, maybeLibraryAccess) {
  const libraryAccess = maybeLibraryAccess || disabledOrLibraryAccess;
  return core.policyBody(effectiveTechnical, false, libraryAccess);
}

function resolveLibraryAccessForServer(serverId, unrestricted, visibleNames) {
  return core.resolveLibraryAccessForServer(serverId, unrestricted, visibleNames, false);
}

async function applyPolicy(account, effective) {
  return core.applyPolicy(account, effective, false);
}

async function deleteJellyfinAccount(account, options = {}) {
  const result = await core.deleteJellyfinAccount(account, options);
  if (result?.disabledInstead) {
    const error = new Error('Jellyfin account deletion fell back to a disabled state, which is forbidden.');
    error.code = 'JELLYFIN_DISABLED_STATE_FORBIDDEN';
    throw error;
  }
  // The DB trigger has already captured the deleted row at this point. Attach
  // the specific lifecycle reason afterwards so recovery history remains useful
  // without putting plaintext credentials or business state in audit metadata.
  await recovery.setRemovalReason(account.customer_id, account, options.reason).catch(error => {
    console.warn('Unable to annotate media access recovery reason.', {
      customerId: safeLog(account.customer_id, 100),
      accountId: safeLog(account.id, 100),
      error: safeLog(error?.message || error)
    });
  });
  return result;
}

// Compatibility name retained while callers are migrated. Its semantics are
// deliberately delete, never disable. This makes every legacy suspension path
// converge on the binary account-presence invariant.
async function disableJellyfinAccount(account, options = {}) {
  return deleteJellyfinAccount(account, {
    ...options,
    reason: options.reason || 'Jellyfin entitlement no longer grants access'
  });
}

function safeLog(value, max = 500) {
  return String(value == null ? '' : value).replace(/[\r\n\t\u2028\u2029]+/g, ' ').slice(0, max);
}

async function currentEntitlement(customerId) {
  return subscriptionState.effectiveSubscription(customerId);
}

async function markPasswordSetupRequired(accountId) {
  if (!accountId) return;
  await query(`
    UPDATE jellyfin_accounts
    SET password_setup_required=TRUE,password_reset_required=TRUE,updated_at=NOW()
    WHERE id=$1
  `, [accountId]);
}

function requestedAccessLane(plan) {
  return plan?.is_free_tier === true || String(plan?.server_class || '') === 'free' && Number(plan?.price_minor ?? plan?.contract_price_minor ?? 0) === 0
    ? 'free'
    : 'primary';
}

async function reservedServerForCustomer(customerId, available, lane) {
  const ids = (available || []).map(server => server.id).filter(Boolean);
  const wantedLane = lane === 'free' ? 'free' : 'primary';
  if (!customerId || !ids.length) return null;
  const found = await query(`
    WITH reservations AS (
      SELECT server_id,access_lane,0 AS kind_rank,updated_at
      FROM jellyfin_account_creation_intents
      WHERE customer_id=$1 AND server_id=ANY($2::uuid[])
      UNION ALL
      SELECT server_id,access_lane,1 AS kind_rank,updated_at
      FROM jellyfin_server_placement_leases
      WHERE customer_id=$1 AND server_id=ANY($2::uuid[]) AND expires_at>NOW()
    )
    SELECT server_id,access_lane
    FROM reservations
    WHERE access_lane=$3 OR access_lane IS NULL
    ORDER BY
      CASE WHEN access_lane=$3 THEN 0 ELSE 1 END,
      kind_rank ASC,
      updated_at DESC
    LIMIT 1
  `, [customerId, ids, wantedLane]);
  if (!found.rowCount) return null;
  const reservation = found.rows[0];
  if (!reservation.access_lane) {
    // Rolling-deploy compatibility: old code created lane-less reservations.
    // Reuse one only when current entitlement truth proves which lane owns it.
    const inferred = await durableCreation.inferUnambiguousLiveLane(customerId);
    if (inferred !== wantedLane) return null;
  }
  const server = available.find(candidate => String(candidate.id) === String(reservation.server_id));
  return server ? { ...server, requested_access_lane: wantedLane, placement_recovery: true } : null;
}

async function selectServerForPlan(plan) {
  // An explicit admin pin is an imperative command, not a placement hint.
  // Return the exact configured Jellyfin target before evaluating public
  // capacity, plan mappings, allow_new_users, health ranking or pool priority.
  const lane = requestedAccessLane(plan);
  const forced = await adminControl.forcedServerForPlan(plan);
  if (forced) return { ...forced, placement_forced: true, requested_access_lane: lane };

  const assigned = await customerServerChoice.assignedServer(plan, 'jellyfin');
  if (assigned) return { ...assigned, placement_assigned: true, requested_access_lane: lane };

  const accessKind = String(plan?.billing_interval || plan?.contract_billing_interval || '') === 'trial'
    ? 'trial'
    : Number(plan?.price_minor ?? plan?.contract_price_minor ?? 0) === 0
      ? 'free'
      : 'paid';
  const available = (await planServers.eligibleServersForPlan(plan, { enabledOnly: true, forPlacement: true }))
    .filter(server => customerServerChoice.matchesPreference(server, plan?.media_location_preference || null))
    .filter(server => Boolean(server.allow_new_users))
    .filter(server => accessKind === 'trial'
      ? Boolean(server.trial_enabled)
      : accessKind === 'paid'
        ? Boolean(server.paid_enabled)
        : true);
  if (!available.length) return null;

  // If this customer's earlier attempt already reserved a server or created a
  // durable creation intent there, retry that server first. Re-running load
  // balancing here could otherwise create a second remote account elsewhere.
  const recoveryServer = await reservedServerForCustomer(plan?.customer_id || null, available, lane);
  if (recoveryServer) return recoveryServer;

  // Server capacity includes durable accounts plus short-lived placement leases
  // and creation intents. A concurrent reconciler therefore sees a slot as used
  // before the corresponding remote Jellyfin account exists.
  const candidates = await userCapacity.decorateServers(available);
  const ids = candidates.map(server => server.id);
  const playback = await query(`
    SELECT server_id,COUNT(DISTINCT jellyfin_session_id)::int AS active_streams
    FROM active_playback_sessions
    WHERE server_id=ANY($1::uuid[])
    GROUP BY server_id
  `, [ids]);
  const streams = new Map(playback.rows.map(row => [String(row.server_id), Number(row.active_streams || 0)]));
  for (const server of candidates) server.active_streams = streams.get(String(server.id)) || 0;
  const selected = placement.selectServer(candidates, plan?.placement_strategy);
  return selected ? { ...selected, requested_access_lane: lane } : null;
}

async function reservePlacement(customerId, server, { allowOverCapacity = false, db: suppliedDb = null } = {}) {
  if (!customerId || !server?.id) throw new Error('Customer and Jellyfin server are required for placement reservation.');
  const accessLane = server.requested_access_lane === 'free' ? 'free' : 'primary';
  const work = async db => {
    const locked = await db.query(`SELECT id,max_users FROM jellyfin_servers WHERE id=$1 FOR UPDATE`, [server.id]);
    if (!locked.rowCount) throw new Error('Selected Jellyfin server no longer exists.');
    await db.query(`DELETE FROM jellyfin_server_placement_leases WHERE server_id=$1 AND expires_at<=NOW()`, [server.id]);

    const existing = await db.query(`SELECT id,access_lane FROM jellyfin_server_placement_leases
      WHERE customer_id=$1 AND server_id=$2 AND expires_at>NOW() LIMIT 1`, [customerId, server.id]);
    if (existing.rowCount) {
      let storedLane = String(existing.rows[0].access_lane || '').trim();
      if (!storedLane) {
        const inferred = await durableCreation.inferUnambiguousLiveLane(customerId);
        if (inferred !== accessLane) {
          const error = new Error('An older in-flight media placement on this server has ambiguous access-lane ownership. Retry after recovery completes.');
          error.code = 'JELLYFIN_PLACEMENT_LANE_CONFLICT';
          throw error;
        }
        storedLane = accessLane;
      }
      if (storedLane !== accessLane) {
        const error = new Error(`A ${storedLane} Jellyfin placement is already in progress on this server. Retry after it completes.`);
        error.code = 'JELLYFIN_PLACEMENT_LANE_CONFLICT';
        throw error;
      }
      const renewed = await db.query(`UPDATE jellyfin_server_placement_leases
        SET expires_at=NOW()+($2||' minutes')::interval,
            access_lane=COALESCE(access_lane,$3),
            updated_at=NOW()
        WHERE id=$1 RETURNING id`, [existing.rows[0].id, String(PLACEMENT_LEASE_MINUTES), accessLane]);
      return { ...server, placement_lease_id: renewed.rows[0].id };
    }

    if (server.placement_forced !== true && allowOverCapacity !== true) {
      const ownCapacity = await db.query(`SELECT EXISTS(
        SELECT 1
        FROM jellyfin_accounts
        WHERE customer_id=$1 AND server_id=$2
          AND disabled=FALSE AND account_purpose='jellyfin'
          AND COALESCE(access_lane,'primary')=$3
        UNION ALL
        SELECT 1
        FROM jellyfin_account_creation_intents
        WHERE customer_id=$1 AND server_id=$2
          AND (access_lane=$3 OR access_lane IS NULL)
        UNION ALL
        SELECT 1
        FROM subscriptions capacity_subscription
        JOIN plans capacity_plan ON capacity_plan.id=capacity_subscription.plan_id
        LEFT JOIN customer_service_admin_control capacity_admin
          ON capacity_admin.customer_id=capacity_subscription.customer_id
         AND capacity_admin.service='jellyfin'
        WHERE capacity_subscription.customer_id=$1
          AND COALESCE(
                CASE
                  WHEN COALESCE(NULLIF(capacity_subscription.service_type_snapshot,''),capacity_plan.service_type,'jellyfin') IN('jellyfin','bundle')
                   AND capacity_admin.mode='admin_server_pin'
                  THEN capacity_admin.server_id
                END,
                capacity_subscription.media_server_id
              )=$2
          AND (
            CASE
              WHEN COALESCE(NULLIF(capacity_subscription.service_type_snapshot,''),capacity_plan.service_type,'jellyfin') IN('jellyfin','bundle')
               AND COALESCE(capacity_plan.is_free_tier,FALSE)=TRUE
              THEN 'free'
              ELSE 'primary'
            END
          )=$3
          AND capacity_subscription.superseded_by IS NULL
          AND capacity_subscription.status IN('active','trialing','past_due','paused')
          AND capacity_subscription.starts_at<=NOW()
          AND capacity_subscription.current_period_end>NOW()
      ) yes`, [customerId, server.id, accessLane]);
      if (ownCapacity.rows[0]?.yes !== true) {
        const ownImmediateReservation = accessLane === 'primary'
          ? await db.query(`SELECT 1
              FROM provider_operations capacity_operation
              WHERE capacity_operation.owner_id=$1
                AND capacity_operation.provider='stripe'
                AND capacity_operation.scope='customer'
                AND capacity_operation.operation_type='plan_change_immediate'
                AND capacity_operation.state IN('planned','provider_applied','local_applied')
                AND COALESCE(capacity_operation.failure_kind,'') NOT IN('terminal','superseded')
                AND COALESCE(capacity_operation.provider_result->>'capacityReserved','false')='true'
                AND capacity_operation.request_snapshot->>'targetMediaServerId'=$2::text
              LIMIT 1`, [customerId, server.id])
          : { rowCount: 0 };
        const counts = await userCapacity.countsForServers([server.id], (sql, params) => db.query(sql, params));
        const used = Math.max(0,
          Number(counts.get(String(server.id)) || 0) - (ownImmediateReservation.rowCount ? 1 : 0)
        );
        const maxUsers = Number(locked.rows[0].max_users || 0);
        if (maxUsers > 0 && used >= maxUsers) {
          const error = new Error('Selected Jellyfin server became full before account creation. Provisioning will retry on another available server.');
          error.code = 'JELLYFIN_SERVER_CAPACITY_CHANGED';
          throw error;
        }
      }
    }

    const lease = await db.query(`INSERT INTO jellyfin_server_placement_leases(customer_id,server_id,expires_at,access_lane)
      VALUES($1,$2,NOW()+($3||' minutes')::interval,$4)
      ON CONFLICT(customer_id,server_id) DO UPDATE SET
        expires_at=EXCLUDED.expires_at,
        access_lane=CASE
          WHEN jellyfin_server_placement_leases.access_lane IS NULL THEN EXCLUDED.access_lane
          ELSE jellyfin_server_placement_leases.access_lane
        END,
        updated_at=NOW()
      RETURNING id`, [customerId, server.id, String(PLACEMENT_LEASE_MINUTES), accessLane]);
    return { ...server, placement_lease_id: lease.rows[0].id };
  };
  return suppliedDb ? work(suppliedDb) : transaction(work);
}

async function releaseDefinitivePlacementFailure(customerId, serverId, leaseId) {
  if (!leaseId) return;
  try {
    const intent = await query(`SELECT 1 FROM jellyfin_account_creation_intents
      WHERE customer_id=$1 AND server_id=$2 LIMIT 1`, [customerId, serverId]);
    if (!intent.rowCount) {
      await query(`DELETE FROM jellyfin_server_placement_leases
        WHERE id=$1 AND customer_id=$2 AND server_id=$3`, [leaseId, customerId, serverId]);
    }
  } catch (cleanupError) {
    console.warn('Unable to release failed Jellyfin placement lease.', {
      customerId: safeLog(customerId, 100),
      serverId: safeLog(serverId, 100),
      error: safeLog(cleanupError?.message || cleanupError)
    });
  }
}

async function notifyNewJellyfinAccess(customerId, account) {
  try {
    const notifications = require('../integrations/notification-dispatch');
    const runtimeSettings = require('../platform/runtime-settings');
    try {
      await runtimeSettings.ensureLoaded();
    } catch (settingsError) {
      console.warn('Runtime settings refresh failed before Jellyfin onboarding notification.', {
        customerId: safeLog(customerId, 100),
        error: safeLog(settingsError?.message || settingsError)
      });
    }
    const found = await query(`
      SELECT COALESCE(c.email,u.email) email,
             COALESCE(c.display_name,u.username,'Customer') customer_name,
             u.username portal_username,u.role user_role,c.registration_source,
             js.name server_name,js.public_url server_public_url
      FROM customers c
      LEFT JOIN app_users u ON u.id=c.user_id
      LEFT JOIN jellyfin_servers js ON js.id=$2
      WHERE c.id=$1
    `, [customerId, account.server_id || null]);
    if (!found.rowCount) return;

    const row = found.rows[0];
    const site = runtimeSettings.siteName();
    const serverUrl = String(account.public_url || row.server_public_url || '').trim();
    const serverName = String(account.server_name || row.server_name || '').trim();
    const username = account.jellyfin_username || row.portal_username || 'your Jellyfin username';
    const personalAdmin = row.user_role === 'admin' && row.registration_source === 'admin_personal';
    const passwordStep = account.password_setup_required
      ? personalAdmin
        ? `Set your Jellyfin password under Settings > My Profile in ${site} administration, then use that password in Jellyfin.`
        : `Sign in to your ${site} portal, open Jellyfin access and choose your Jellyfin password, then use that password in Jellyfin.`
      : personalAdmin
        ? `Use the Jellyfin password you set under Settings > My Profile in ${site} administration.`
        : `Use the password you set under Jellyfin access in your ${site} portal.`;
    const serverStep = serverUrl || `Open your ${site} portal to see the assigned Jellyfin server URL.`;
    const steps = `Your Jellyfin access has been created.\n\n1. Download an official Jellyfin client: https://jellyfin.org/downloads/\n2. Server URL: ${serverStep}\n3. Username: ${username}\n4. Password: ${passwordStep}\n\nThese same steps are shown in your ${site} account.`;
    await notifications.dispatch({
      eventType: 'customer.service.provisioned',
      to: row.email || null,
      customerId,
      subject: `Your ${site} Jellyfin access is ready`,
      text: steps,
      adminSubject: `${site}: Jellyfin access provisioned`,
      adminText: `${row.customer_name} (${row.email || customerId}) was provisioned as ${account.jellyfin_username || username}${serverUrl ? ` on ${serverUrl}` : ''}.`,
      templatePayload: {
        service: 'Jellyfin',
        serverName,
        serverUrl: serverUrl || serverStep,
        jellyfinUsername: username,
        passwordSetupRequired: Boolean(account.password_setup_required)
      },
      dedupeKey: `jellyfin-provisioned:${account.id}`,
      forceEmail: true
    });
  } catch (error) {
    console.warn('Jellyfin onboarding notification failed.', {
      customerId: safeLog(customerId, 100),
      error: safeLog(error?.message || error)
    });
  }
}

function effectiveWithRecoveredLibraries(effective, saved) {
  if (!saved?.found || saved.serviceType !== 'jellyfin' || !Array.isArray(saved.selectedLibraryNames)) return effective;
  const wanted = new Set(saved.selectedLibraryNames.map(name => String(name || '').trim().toLowerCase()).filter(Boolean));
  const visibleNames = (effective?.entitlementRows || [])
    .filter(row => row?.effective && wanted.has(String(row.name || '').trim().toLowerCase()))
    .map(row => row.name);
  return {
    ...effective,
    selection: { selected_names: saved.selectedLibraryNames },
    visibleNames,
    unrestricted: false
  };
}

async function createJellyfinAccount(customerId, server, effective, options = {}) {
  const accessLane = options.accessLane || server.requested_access_lane || requestedAccessLane(effective);
  // Recovery is a hint for identity/settings only. Server selection and capacity
  // have already been decided by the canonical allocator before this point.
  const saved = await recovery.recoveryForCreation(customerId, server, accessLane);
  const recoveredManagedPasswordUsed = Boolean(saved.password && !options.bootstrapPassword);
  saved.passwordUsed = recoveredManagedPasswordUsed;
  const creationEffective = effectiveWithRecoveredLibraries(effective, saved);
  const reservedServer = await reservePlacement(customerId, server, { allowOverCapacity: Boolean(options.allowOverCapacity) });
  let account;
  try {
    account = await durableCreation.createJellyfinAccount(customerId, reservedServer, creationEffective, {
      ...options,
      preferredUsername: options.preferredUsername || saved.preferredUsername || undefined,
      bootstrapPassword: options.bootstrapPassword || saved.password || undefined,
      placementLeaseId: reservedServer.placement_lease_id,
      accessLane
    });
  } catch (error) {
    await releaseDefinitivePlacementFailure(customerId, reservedServer.id, reservedServer.placement_lease_id);
    throw error;
  }

  // A hidden internal account is not the customer coming back.
  if (saved.found && !options.internalAccount) {
    account.recovery_restored = Boolean(await recovery.markRestored(customerId, account, saved));
    account.recovery_had_managed_password = recoveredManagedPasswordUsed;
  }

  if (recoveredManagedPasswordUsed) {
    await query(`
      UPDATE jellyfin_accounts
      SET password_setup_required=FALSE,password_reset_required=FALSE,updated_at=NOW()
      WHERE id=$1
    `, [account.id]);
    account.password_setup_required = false;
    account.password_reset_required = false;
  } else if (options.passwordSetupRequired !== false) {
    await markPasswordSetupRequired(account.id);
    account.password_setup_required = true;
    account.password_reset_required = true;
  }
  return account;
}

async function setJellyfinPassword(customerId, accountId, newPassword) {
  // Validate the encryption key before changing the remote password. This avoids
  // creating a password we know we cannot escrow if secret configuration is bad.
  const encryptedPassword = recovery.encryptManagedPassword(newPassword);
  const result = await core.setJellyfinPassword(customerId, accountId, newPassword);
  try {
    await recovery.recordManagedPassword(customerId, accountId, encryptedPassword);
  } catch (error) {
    // The remote password has already changed successfully. Do not report the
    // whole password operation as failed just because recovery bookkeeping had
    // a transient/local failure; that would mislead the customer into retrying
    // an operation which already took effect remotely.
    console.warn('Media recovery credential bookkeeping failed after remote password update.', {
      customerId: safeLog(customerId, 100),
      accountId: safeLog(accountId, 100),
      error: safeLog(error?.message || error)
    });
  }
  await query(`
    UPDATE jellyfin_accounts
    SET password_setup_required=FALSE,password_reset_required=FALSE,updated_at=NOW()
    WHERE id=$1 AND customer_id=$2
  `, [accountId, customerId]);
  return result;
}

module.exports = {
  PLACEMENT_LEASE_MINUTES,
  discoverServerLibraries,
  libraryCatalogForServerClass,
  libraryCatalogForPlan,
  upsertReconciliationStatus,
  getPolicyOverride,
  setPolicyOverrideField,
  resetPolicyOverrideField,
  resetAllPolicyOverrides,
  getLibraryOverrides,
  setLibraryOverride,
  resetLibraryOverride,
  resetAllLibraryOverrides,
  getLibrarySelection,
  setLibrarySelection,
  effectivePolicyForCustomer,
  policyBody,
  resolveLibraryAccessForServer,
  usernameAvailable,
  applyPolicy,
  disableJellyfinAccount,
  assertNoActivePlaybackBeforeDelete,
  deleteJellyfinAccount,
  markPrimaryAccount,
  renameJellyfinAccount,
  currentEntitlement,
  requestedAccessLane,
  reservedServerForCustomer,
  selectServerForPlan,
  reservePlacement,
  releaseDefinitivePlacementFailure,
  notifyNewJellyfinAccess,
  createJellyfinAccount,
  setJellyfinPassword
};