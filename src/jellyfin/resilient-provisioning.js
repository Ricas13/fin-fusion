'use strict';

const { query } = require('../db');
const base = require('./provisioning-helpers');
const registry = require('./registry');
const control = require('./reconciliation-control');
const reconciliationLock = require('./reconciliation-lock');
const accessHolds = require('../entitlements/access-holds');
const inactivityHoldReconciliation = require('../entitlements/inactivity-hold-reconciliation');
const subscriptionState = require('../entitlements/subscription-state');
const subscriptionExpiry = require('../entitlements/subscription-expiry');
const desiredAccessState = require('../entitlements/customer-access-desired-state');
const libraryPolicy = require('./account-library-policy');
const discordRoles = require('../integrations/discord-roles');
const runHistory = require('./provisioning-run-history');
const mediaReconciliation = require('./media-service-reconciliation');
const planServers = require('./plan-servers');
const customerServerChoice = require('./customer-server-choice');

function serviceType(entitlement) {
    return String(entitlement?.service_type_snapshot || entitlement?.service_type || 'jellyfin');
}

function sameId(a, b) {
    return String(a || '') === String(b || '');
}

function accountMatchesEntitlementPlacement(account, entitlement) {
    const forcedServerId = entitlement?.admin_forced_server_id || null;
    if (forcedServerId) return sameId(account?.server_id, forcedServerId);
    if (entitlement?.media_server_id) return sameId(account?.server_id, entitlement.media_server_id);
    if (Array.isArray(entitlement?.eligible_server_ids)) return entitlement.eligible_server_ids.some(id => sameId(account?.server_id, id));
    return account?.server_class === entitlement?.server_class;
}

async function withPlanPlacement(entitlement) {
    if (!entitlement || entitlement.admin_forced_server_id || entitlement.media_server_id) return entitlement;
    const servers = await planServers.eligibleServersForPlan(entitlement, {enabledOnly:false, forPlacement:false});
    return {...entitlement, eligible_server_ids:servers.map(server => server.id)};
}

function unambiguousLegacyAccount(accounts, label = 'media') {
    const rows = Array.isArray(accounts) ? accounts : [];
    if (!rows.length) return null;
    const ready = rows.filter(account => !account.disabled && account.server_enabled);
    if (ready.length === 1) return ready[0];
    if (ready.length > 1) {
        const error = new Error(`Multiple enabled legacy ${label} accounts exist without a persisted server assignment. Administrator repair is required before reconciliation can choose a server safely.`);
        error.code = 'AMBIGUOUS_LEGACY_MEDIA_ASSIGNMENT';
        throw error;
    }
    const reachable = rows.filter(account => account.server_enabled);
    if (reachable.length === 1) return reachable[0];
    if (reachable.length > 1 || rows.length > 1) {
        const error = new Error(`Multiple legacy ${label} accounts exist without a persisted server assignment. Administrator repair is required before reconciliation can choose a server safely.`);
        error.code = 'AMBIGUOUS_LEGACY_MEDIA_ASSIGNMENT';
        throw error;
    }
    return rows[0];
}

function laneState(result) {
    return result ? {
        active: Boolean(result.active),
        blocked: Boolean(result.blocked),
        subscriptionId: result.entitlement?.subscription_id || null,
        planId: result.entitlement?.plan_id || null,
        planCode: result.entitlement?.contract_plan_code || result.entitlement?.code || null,
        accountId: result.account?.id || null,
        serverId: result.account?.server_id || null
    } : null;
}

function stateDetail(primaryEntitlement, outcome) {
    const account = outcome?.account || outcome?.emby?.account || null;
    const discordStatus = outcome?.discord?.skipped
        ? `skipped:${outcome.discord.skipped}`
        : outcome?.discord
            ? 'synced'
            : null;
    return {
        subscriptionId: primaryEntitlement?.subscription_id
            || outcome?.free?.entitlement?.subscription_id
            || outcome?.stremio?.subscriptionId
            || outcome?.emby?.entitlement?.subscription_id
            || null,
        planId: primaryEntitlement?.plan_id
            || outcome?.free?.entitlement?.plan_id
            || outcome?.emby?.entitlement?.plan_id
            || null,
        accountId: account?.id || null,
        serverId: account?.server_id || outcome?.stremio?.serverId || null,
        serviceType: serviceType(primaryEntitlement || outcome?.emby?.entitlement),
        result: {
            active: Boolean(outcome?.active),
            status: outcome?.status || null,
            blockers: outcome?.blockers || [],
            planCode: primaryEntitlement?.contract_plan_code
                || primaryEntitlement?.code
                || outcome?.emby?.entitlement?.contract_plan_code
                || outcome?.emby?.entitlement?.code
                || null,
            jellyfinAccountId: outcome?.account?.id || null,
            embyAccountId: outcome?.emby?.account?.id || null,
            serverId: account?.server_id || outcome?.stremio?.serverId || null,
            primary: laneState(outcome?.primary),
            free: laneState(outcome?.free),
            emby: laneState(outcome?.emby),
            stremioStatus: outcome?.stremio?.status || null,
            discordStatus,
            reconciledAt: new Date().toISOString()
        }
    };
}

function assertDiscordSyncResult(result) {
    const errors = Array.isArray(result?.errors) ? result.errors.filter(Boolean) : [];
    if (errors.length) {
        const error = new Error(`Discord role synchronization failed: ${errors.join('; ').slice(0, 800)}`);
        error.code = 'DISCORD_ROLE_SYNC_FAILED';
        error.discordErrors = errors;
        throw error;
    }
    return result || { skipped: 'no_result' };
}

function assertLanePostcondition(name, entitlement, result) {
    if (!entitlement || entitlement.blocked) return;
    if (result?.active && result?.account && !result.account.disabled) {
        const forcedServerId = entitlement.admin_forced_server_id || null;
        if (!forcedServerId || sameId(result.account.server_id, forcedServerId)) return;
        const error = new Error(`${name} Jellyfin reconciliation did not converge to the administrator-forced server.`);
        error.code = 'RECONCILIATION_FORCED_SERVER_MISMATCH';
        error.lane = name.toLowerCase();
        error.expectedServerId = forcedServerId;
        error.actualServerId = result.account.server_id || null;
        throw error;
    }
    const error = new Error(`${name} Jellyfin reconciliation did not converge to an enabled account.`);
    error.code = 'RECONCILIATION_POSTCONDITION_FAILED';
    error.lane = name.toLowerCase();
    throw error;
}

function remoteUserMissing(error) {
    return Number(error?.status || 0) === 404 || /\b404\b|not found/i.test(String(error?.message || ''));
}

async function currentEntitlementTruth(customerId) {
    return subscriptionState.effectiveSubscription(customerId, { includeBlocked: true });
}

async function normalAccounts(customerId) {
    const rows = await query(`
        SELECT ja.*,js.enabled AS server_enabled,js.server_class,js.name AS server_name,js.public_url,js.location AS server_location
        FROM jellyfin_accounts ja
        JOIN jellyfin_servers js ON js.id=ja.server_id
        WHERE ja.customer_id=$1
          AND ja.account_purpose='jellyfin'
          AND COALESCE(js.media_server_type,'jellyfin')='jellyfin'
        ORDER BY ja.is_primary DESC,ja.disabled ASC,ja.created_at ASC
    `, [customerId]);
    return rows.rows;
}

async function applyPolicyIfChanged(account, effective, disabled = false) {
    const libraryAccess = await base.resolveLibraryAccessForServer(
        account.server_id,
        effective.unrestricted,
        effective.visibleNames,
        disabled
    );
    const desired = base.policyBody(effective.technical, disabled, libraryAccess);
    const desiredHash = control.policyHash(desired);
    let remote;
    try {
        remote = await registry.request(
            account.server_id,
            `/Users/${encodeURIComponent(account.jellyfin_user_id)}`,
            { method: 'GET', timeoutMs: 5000 }
        );
    } catch (error) {
        if (remoteUserMissing(error)) return { missing: [], unchanged: false, remoteMissing: true };
        throw error;
    }

    if (remote && typeof remote === 'object' && remote.Policy && control.policyMatches(remote, desired)) {
        if (libraryAccess.missing.length) {
            const message = `Missing on server: ${libraryAccess.missing.join(', ')}`;
            const error = new Error(`Jellyfin policy applied with a narrowed library set -- ${message}`);
            await control.markAccountFailure(account.id, account.customer_id, desiredHash, error).catch(markError => {
                console.warn('Unable to record Jellyfin reconciliation failure.', {
                    accountId: account.id,
                    customerId: account.customer_id,
                    error: markError.message
                });
            });
            throw error;
        }
        await query(`
            UPDATE jellyfin_accounts
            SET disabled=$1,last_policy_sync=NOW(),updated_at=NOW()
            WHERE id=$2
        `, [disabled, account.id]);
        await control.markAccountSuccess(account.id, account.customer_id, desiredHash, { verified: true });
        return { missing: [], unchanged: true };
    }
    return base.applyPolicy(account, effective, disabled);
}

async function disableAccounts(accounts) {
    for (const account of accounts) {
        if (!account.disabled && account.server_enabled) await base.disableJellyfinAccount(account);
    }
}

// Present or deleted, never lingering disabled. Used for the primary
// (paid) lane once entitlement is definitively gone (no valid entitlement
// at all, or an explicit admin removal) - an ambiguous/grace-window block
// (e.g. a still-retryable payment_delinquency hold on an otherwise-valid
// subscription, where `entitlement` is non-null) still only disables, same
// as before. Free Server keeps its own careful grace-period-then-delete
// lifecycle (customer-inactivity-scoped.js) rather than this immediate path.
async function retireAccounts(accounts, { deleteAccounts = false, reason = '' } = {}) {
    for (const account of accounts) {
        // Definitive entitlement removal must never silently keep a local
        // server assignment merely because the server is currently disabled.
        // Attempt deletion and surface the operational failure so repair keeps
        // retrying; blocked/reversible access may still skip an unavailable
        // server because the account is intentionally retained.
        if (deleteAccounts) {
            await base.deleteJellyfinAccount(account, { reason });
            continue;
        }
        if (!account.server_enabled) continue;
        if (!account.disabled) await base.disableJellyfinAccount(account);
    }
}

async function entitlementForAccount(customerId, account) {
    if (!account) return null;
    if (String(account.access_lane || 'primary') === 'free') {
        return subscriptionState.liveFreeJellyfinSubscription(customerId, { includeBlocked: true });
    }
    const current = await currentEntitlementTruth(customerId);
    return current && !current.is_free_tier ? current : null;
}

async function libraryPolicyForAccount(customerId, accountOrId, entitlementOverride = null) {
    let account = accountOrId;
    if (!account || typeof account !== 'object') {
        const found = await query(`
            SELECT ja.*,js.enabled AS server_enabled,js.server_class,js.name AS server_name,js.public_url
            FROM jellyfin_accounts ja
            JOIN jellyfin_servers js ON js.id=ja.server_id
            WHERE ja.id=$1 AND ja.customer_id=$2
              AND ja.account_purpose='jellyfin'
              AND COALESCE(js.media_server_type,'jellyfin')='jellyfin'
            LIMIT 1
        `, [accountOrId, customerId]);
        if (!found.rowCount) throw new Error('Jellyfin account not found');
        account = found.rows[0];
    }
    const entitlement = entitlementOverride || await entitlementForAccount(customerId, account);
    if (!entitlement) return { account, entitlement: null, effective: null };
    const effective = await libraryPolicy.effectiveForAccount(customerId, entitlement, account);
    return { account, entitlement, effective };
}

async function adoptExistingFreeAccount(customerId, accounts, freeEntitlement, primaryEntitlement) {
    if (!freeEntitlement?.is_free_tier || freeEntitlement.blocked || accounts.some(account => account.access_lane === 'free')) return accounts;
    freeEntitlement = await withPlanPlacement(freeEntitlement);
    primaryEntitlement = await withPlanPlacement(primaryEntitlement);
    const primaryStart = primaryEntitlement?.starts_at ? new Date(primaryEntitlement.starts_at).getTime() : null;
    const candidates = accounts.filter(account =>
        account.server_enabled
        && account.access_lane === 'primary'
        && accountMatchesEntitlementPlacement(account, freeEntitlement)
    );
    const outsidePrimary = candidates.filter(account => !primaryEntitlement || !accountMatchesEntitlementPlacement(account, primaryEntitlement));
    let candidate = outsidePrimary.length ? unambiguousLegacyAccount(outsidePrimary, 'Free-adoption') : null;
    if (!candidate && primaryStart) {
        const historical = candidates.filter(account => new Date(account.created_at || 0).getTime() < primaryStart);
        candidate = historical.length ? unambiguousLegacyAccount(historical, 'historical Free-adoption') : null;
    }
    if (!candidate && !primaryEntitlement) candidate = unambiguousLegacyAccount(candidates, 'Free-adoption');
    if (!candidate) return accounts;

    await query(`
        UPDATE jellyfin_accounts
        SET access_lane='free',
            is_primary=CASE WHEN $2::boolean THEN FALSE ELSE is_primary END,
            access_lane_changed_at=NOW(),
            inactivity_observation_reset_at=NULL,
            updated_at=NOW()
        WHERE id=$1
    `, [candidate.id, Boolean(primaryEntitlement)]);
    candidate.access_lane = 'free';
    if (primaryEntitlement) candidate.is_primary = false;
    return accounts;
}

async function createLaneAccount(customerId, entitlement, lane, makePrimary) {
    const server = await base.selectServerForPlan(entitlement);
    if (!server) {
        throw new Error(`No eligible Jellyfin server is currently available for plan ${entitlement.contract_plan_code || entitlement.code}`);
    }
    const effective = await libraryPolicy.effectiveForAccount(customerId, entitlement, { id: null, server_id: server.id });
    const account = await base.createJellyfinAccount(customerId, server, effective, { makePrimary });
    await customerServerChoice.persistAssignment(entitlement.subscription_id, server, { overwrite: Boolean(entitlement.admin_forced_server_id) });
    entitlement.media_server_id = server.id;
    entitlement.media_location_snapshot = customerServerChoice.locationLabel(server.location);
    await query(`UPDATE jellyfin_accounts SET access_lane=$2,updated_at=NOW() WHERE id=$1`, [account.id, lane]);
    account.access_lane = lane;
    account.server_name = server.name;
    account.public_url = server.public_url;
    void base.notifyNewJellyfinAccess(customerId, account);
    return { account, effective };
}

async function recoverMissingLaneAccount(customerId, entitlement, lane, staleAccount, makePrimary) {
    const stale = {
        id: staleAccount.id,
        serverId: staleAccount.server_id,
        jellyfinUserId: staleAccount.jellyfin_user_id,
        username: staleAccount.jellyfin_username
    };
    await base.deleteJellyfinAccount(staleAccount, { reason: 'Remote Jellyfin account was already missing during reconciliation' });
    staleAccount.disabled = true;
    staleAccount.server_enabled = false;
    const created = await createLaneAccount(customerId, entitlement, lane, makePrimary);
    await query(`
        INSERT INTO audit_log(action,entity_type,entity_id,metadata)
        VALUES('jellyfin.remote_missing.recreated','customer',$1,$2::jsonb)
    `, [customerId, JSON.stringify({
        lane,
        oldAccountId: stale.id,
        oldServerId: stale.serverId,
        oldJellyfinUserId: stale.jellyfinUserId,
        oldUsername: stale.username,
        newAccountId: created.account.id,
        newServerId: created.account.server_id,
        newJellyfinUserId: created.account.jellyfin_user_id,
        newUsername: created.account.jellyfin_username
    })]);
    return created;
}

// A Free place whose only blocker is the inactivity hold has a removal that did not finish, for example because Jellyfin timed out.
// The inactivity job retries it after checking watch time and live playback again. Neither is checked here, so leave the account alone.
async function awaitingInactivityRetry(customerId, entitlement, lane, laneAccounts) {
    if (lane !== 'free' || !entitlement?.blocked || entitlement.admin_jellyfin_removed || entitlement.admin_jellyfin_suppressed_by_primary) return false;
    // Same scope as liveFreeJellyfinSubscription: a cleanup hold only blocks the Free lane on a server where it has an account.
    const blocking = (await accessHolds.activeHolds(customerId)).filter(hold => hold.hold_type !== 'payment_delinquency'
        && (hold.hold_type !== 'jellyfin_cleanup' || laneAccounts.some(account => hold.source_key === `server:${account.server_id}`)));
    return blocking.length > 0 && blocking.every(hold => hold.hold_type === inactivityHoldReconciliation.HOLD_TYPE);
}

async function reconcileLane(customerId, entitlement, lane, accounts, { makePrimary = false } = {}) {
    const laneAccounts = accounts.filter(account => account.access_lane === lane);
    if (!entitlement || entitlement.blocked) {
        if (await awaitingInactivityRetry(customerId, entitlement, lane, laneAccounts)) {
            return { active: false, blocked: true, entitlement, account: null };
        }
        // A lane with no entitlement must not leave a Jellyfin identity behind.
        // Blocked is different: the plan still exists, so we retain the mapping
        // disabled for a reversible hold. "No plan" always converges to
        // "no server account" for both primary and Free lanes.
        const definitivelyGone = !entitlement || entitlement.admin_jellyfin_removed === true;
        await retireAccounts(laneAccounts, {
            deleteAccounts: definitivelyGone,
            reason: entitlement?.admin_jellyfin_removed
                ? 'Jellyfin access removed by administrator'
                : lane === 'free'
                    ? 'No valid Free Server entitlement'
                    : 'No valid paid entitlement'
        });
        return { active: false, blocked: Boolean(entitlement?.blocked), entitlement: entitlement || null, account: null };
    }

    if (!entitlement.media_server_id && !entitlement.admin_forced_server_id) {
        let existing = unambiguousLegacyAccount(laneAccounts, `${lane} Jellyfin`);
        // An account is only adopted as the sticky assignment if its server can host the CURRENT plan. After an
        // administrator deliberately deferred placement (a plan change onto a full pool), re-adopting the previous
        // plan's server would undo that decision and leave the customer on a server the new plan cannot use.
        if (existing) {
            const eligible = await customerServerChoice.eligibleServers(entitlement);
            if (!eligible.some(server => String(server.id) === String(existing.server_id))) existing = null;
        }
        if (existing) {
            await customerServerChoice.persistAssignment(entitlement.subscription_id, existing);
            entitlement = { ...entitlement, media_server_id: existing.server_id, media_location_snapshot: customerServerChoice.locationLabel(existing.server_location) };
        }
    }
    entitlement = await withPlanPlacement(entitlement);
    const eligibleAccounts = laneAccounts.filter(account =>
        account.server_enabled && accountMatchesEntitlementPlacement(account, entitlement)
    );
    let account = eligibleAccounts.find(a => a.is_primary)
        || eligibleAccounts.find(a => !a.disabled)
        || eligibleAccounts[0];
    let effective;

    if (!account) {
        const created = await createLaneAccount(customerId, entitlement, lane, makePrimary);
        account = created.account;
        effective = created.effective;
        accounts.push(account);
    } else {
        effective = await libraryPolicy.effectiveForAccount(customerId, entitlement, account);
        const applied = await applyPolicyIfChanged(account, effective, false);
        if (applied?.remoteMissing) {
            const recovered = await recoverMissingLaneAccount(customerId, entitlement, lane, account, makePrimary);
            account = recovered.account;
            effective = recovered.effective;
            accounts.push(account);
        } else {
            account.disabled = false;
            if (makePrimary && !account.is_primary) {
                await base.markPrimaryAccount(customerId, account.id);
                for (const existing of accounts) existing.is_primary = existing.id === account.id;
                account.is_primary = true;
            }
        }
    }

    await disableAccounts(laneAccounts.filter(old => old.id !== account.id));
    // Recorded only when the outcome differs from the last one for this lane.
    await query(`
        INSERT INTO audit_log(action,entity_type,entity_id,metadata)
        SELECT 'entitlement.reconcile_lane','customer',$1::text,$2::jsonb
        WHERE $2::jsonb IS DISTINCT FROM (
            SELECT metadata FROM audit_log
            WHERE entity_type='customer' AND entity_id=$1::text
              AND action='entitlement.reconcile_lane' AND metadata->>'lane'=$3
            ORDER BY created_at DESC,id DESC LIMIT 1
        )
    `, [customerId, JSON.stringify({
        lane,
        subscriptionId: entitlement.subscription_id,
        planCode: entitlement.contract_plan_code || entitlement.code,
        serverId: account.server_id,
        forcedServerId: entitlement.admin_forced_server_id || null,
        jellyfinAccountId: account.id
    }), lane]);
    return { active: true, blocked: false, entitlement, account, effective };
}

async function recordRun(customerId, subscriptionId, fn) {
    const started = await query(`
        INSERT INTO provisioning_runs(customer_id,subscription_id,action,status,detail)
        VALUES($1,$2,'reconcile','started',$3::jsonb)
        RETURNING id
    `, [customerId, subscriptionId || null, JSON.stringify({ mode: 'multi_access' })]);
    const id = started.rows[0].id;
    try {
        const value = await fn();
        await query(`UPDATE provisioning_runs SET status='succeeded',completed_at=NOW() WHERE id=$1`, [id]);
        await runHistory.collapseRoutineSuccess(id);
        return value;
    } catch (error) {
        await query(`
            UPDATE provisioning_runs
            SET status='failed',
                detail=COALESCE(detail,'{}'::jsonb)||$2::jsonb,
                completed_at=NOW()
            WHERE id=$1
        `, [id, JSON.stringify({ error: error.message, errorCode: error.code || null })]);
        throw error;
    }
}

async function activeDiscordPlanIds(customerId) {
    const [effectiveJellyfin, freeEntitlement, stremioEntitlement, embyEntitlement] = await Promise.all([
        currentEntitlementTruth(customerId),
        subscriptionState.liveFreeJellyfinSubscription(customerId, { includeBlocked: true }),
        require('../stremio/entitlements').entitledSubscription(customerId),
        subscriptionState.effectiveEmbySubscription(customerId, { includeBlocked: true })
    ]);
    return desiredAccessState.deriveCustomerAccessDesiredState({
        effectiveJellyfin,
        freeEntitlement,
        stremioEntitlement,
        embyEntitlement
    }).activePlanIds;
}

async function reconcileDiscordRoles(customerId, { discordExtraManagedRoleIds = [] } = {}) {
    return reconciliationLock.withCustomerReconciliationLock(customerId, async () => {
        const activePlanIds = await activeDiscordPlanIds(customerId);
        return assertDiscordSyncResult(await discordRoles.syncRoleForCustomer(customerId, activePlanIds, {
            extraManagedRoleIds: discordExtraManagedRoleIds
        }));
    });
}

async function reconcileCustomerUnlocked(customerId) {
    // Only automatic inactivity holds are released here, and only when the
    // inactivity owner proves they are obsolete. Other active holds remain
    // blockers; they no longer erase the customer's commercial entitlement.
    await inactivityHoldReconciliation.releaseObsoleteForCustomer(customerId);
    await accessHolds.syncLegacySummary(customerId);

    const [effectiveJellyfin, freeEntitlement, stremioEntitlement, embyEntitlement, holds] = await Promise.all([
        currentEntitlementTruth(customerId),
        subscriptionState.liveFreeJellyfinSubscription(customerId, { includeBlocked: true }),
        require('../stremio/entitlements').entitledSubscription(customerId),
        subscriptionState.effectiveEmbySubscription(customerId, { includeBlocked: true }),
        accessHolds.activeHolds(customerId)
    ]);
    const desiredState = desiredAccessState.deriveCustomerAccessDesiredState({
        effectiveJellyfin,
        freeEntitlement,
        stremioEntitlement,
        embyEntitlement,
        holds
    });
    const {
        primaryEntitlement,
        controlEntitlement,
        activePlanIds,
        blockers,
        desired,
        jellyfinRemovedByAdmin
    } = desiredState;
    const freeLaneEntitlement = jellyfinRemovedByAdmin && freeEntitlement
        ? { ...freeEntitlement, blocked: true, admin_jellyfin_suppressed_by_primary: true }
        : freeEntitlement;

    await control.markCustomerRunning(customerId, controlEntitlement);
    try {
        const outcome = await recordRun(customerId, controlEntitlement?.subscription_id || null, async () => {
            // Stremio's private install credential is local control-plane state.
            // Attempt it before any remote Jellyfin/Emby/Discord work so an
            // unrelated service failure can never strand a live Stremio
            // entitlement without its installation link.
            const stremio = require('../stremio/entitlements');
            let stremioOutcome = null;
            let stremioError = null;
            try {
                if (stremioEntitlement) {
                    stremioOutcome = await stremio.reconcileForCustomer(customerId, stremioEntitlement);
                } else {
                    await stremio.suspend(customerId, 'No current Stremio subscription.');
                }
            } catch (error) {
                stremioError = error;
                console.warn('Independent Stremio reconciliation failed before other service lanes.', {
                    customerId,
                    error: error.message
                });
            }

            let accounts = await normalAccounts(customerId);
            accounts = await adoptExistingFreeAccount(customerId, accounts, freeLaneEntitlement, primaryEntitlement);
            const primary = await reconcileLane(customerId, primaryEntitlement, 'primary', accounts, {
                makePrimary: Boolean(primaryEntitlement)
            });
            const free = await reconcileLane(customerId, freeLaneEntitlement, 'free', accounts, {
                makePrimary: !primaryEntitlement && desired.freeJellyfin
            });
            if (!primaryEntitlement && !free.active) {
                // primary/free lanes above already retired their own accounts
                // (disable or, for a definitively-ended primary lane, delete);
                // this only catches accounts tagged to neither lane so a
                // stray/mis-tagged row doesn't operate on an id retireAccounts
                // may have just deleted.
                const stray = accounts.filter(account => !['primary', 'free'].includes(account.access_lane));
                if (stray.length) {
                    await retireAccounts(stray, {
                        deleteAccounts: !primaryEntitlement && !freeLaneEntitlement,
                        reason: 'No valid Jellyfin entitlement for unassigned account lane'
                    });
                }
            }

            const emby = await mediaReconciliation.reconcileCustomer(customerId, 'emby');
            const discord = assertDiscordSyncResult(await discordRoles.syncRoleForCustomer(customerId, activePlanIds));
            const account = primary.account || free.account || null;
            const result = {
                status: blockers.length ? 'blocked' : 'converged',
                blockers,
                active: Boolean(primary.active || free.active || stremioOutcome?.status === 'active' || emby.active),
                account,
                primary,
                free,
                stremio: stremioOutcome,
                emby,
                discord
            };
            assertLanePostcondition('Primary', primaryEntitlement, primary);
            assertLanePostcondition('Free', freeLaneEntitlement, free);
            if(stremioError)throw stremioError;
            return result;
        });
        await control.markCustomerHealthy(customerId, stateDetail(controlEntitlement, outcome));
        return outcome;
    } catch (error) {
        const classified = control.classifyError(error);
        await control.markCustomerProblem(customerId, classified.status, error, stateDetail(controlEntitlement, null));
        throw error;
    }
}

async function reconcileCustomer(customerId) {
    return reconciliationLock.withCustomerReconciliationLock(customerId, () => reconcileCustomerUnlocked(customerId));
}

async function reconcileAccount(accountId) {
    const result = await query('SELECT customer_id FROM jellyfin_accounts WHERE id=$1', [accountId]);
    if (!result.rowCount) throw new Error('Media server account not found');
    return reconcileCustomer(result.rows[0].customer_id);
}

function adminHoldType(reason) {
    if (reason === 'disabled') return 'admin_disabled';
    if (reason === 'suspended') return 'admin_suspended';
    return 'admin_hold';
}

async function holdAccess(customerId, reason = 'suspended', actorUserId = null) {
    const type = adminHoldType(String(reason || 'suspended'));
    await accessHolds.addHold({
        customerId,
        type,
        sourceKey: 'admin',
        reason: String(reason || type).slice(0, 500),
        actorUserId
    });
    return reconcileCustomer(customerId);
}

async function releaseAccess(customerId, actorUserId = null) {
    await accessHolds.releaseAllAdminHolds(customerId, actorUserId);
    return reconcileCustomer(customerId);
}

async function setJellyfinPassword(customerId, accountId, newPassword, options = {}) {
    const account = await query(`
        SELECT account_purpose FROM jellyfin_accounts
        WHERE id=$1 AND customer_id=$2
    `, [accountId, customerId]);
    if (account.rows[0]?.account_purpose === 'stremio_internal') {
        throw new Error('Internal Stremio Jellyfin credentials cannot be changed through customer password controls.');
    }
    const result = await base.setJellyfinPassword(customerId, accountId, newPassword);
    const clearSetupRequired = options.clearSetupRequired === true;
    const clearResetRequired = options.clearResetRequired === true;
    if (clearSetupRequired || clearResetRequired) {
        await query(`
            UPDATE jellyfin_accounts
            SET password_setup_required=CASE WHEN $3::boolean THEN FALSE ELSE password_setup_required END,
                password_reset_required=CASE WHEN $4::boolean THEN FALSE ELSE password_reset_required END,
                updated_at=NOW()
            WHERE id=$1 AND customer_id=$2
        `, [accountId, customerId, clearSetupRequired, clearResetRequired]);
    }
    return result;
}

async function renameJellyfinAccount(customerId, accountId, newUsername, options = {}) {
    const account = await query(`
        SELECT account_purpose FROM jellyfin_accounts
        WHERE id=$1 AND customer_id=$2
    `, [accountId, customerId]);
    if (account.rows[0]?.account_purpose === 'stremio_internal') {
        throw new Error('Internal Stremio Jellyfin credentials cannot be renamed through customer controls.');
    }
    return base.renameJellyfinAccount(customerId, accountId, newUsername, options);
}

async function maybeAutoDowngrade(customerId) {
    const lifecycle = require('../payments/lifecycle');
    try {
        return await lifecycle.autoDowngradeEligibleCustomer(customerId);
    } catch (error) {
        console.error('Automatic free-tier downgrade failed.', {
            customerId,
            error: error.message
        });
        throw error;
    }
}

async function expireSubscriptionsAndReconcile() {
    return subscriptionExpiry.expireAndReconcile({
        reconcileCustomer,
        autoDowngrade: maybeAutoDowngrade,
        onReconcileError: (customerId, error) => console.error('Entitlement reconcile failed.', {
            customerId,
            error: error.message
        }),
        detail: true
    });
}

module.exports = {
    ...base,
    currentEntitlementTruth,
    reconcileCustomer,
    reconcileDiscordRoles,
    activeDiscordPlanIds,
    reconcileAccount,
    holdAccess,
    releaseAccess,
    setJellyfinPassword,
    renameJellyfinAccount,
    expireSubscriptionsAndReconcile,
    normalAccounts,
    applyPolicyIfChanged,
    reconcileLane,
    adoptExistingFreeAccount,
    recoverMissingLaneAccount,
    remoteUserMissing,
    control,
    libraryPolicyForAccount,
    reconciliationLock,
    assertDiscordSyncResult,
    assertLanePostcondition,
    accountMatchesEntitlementPlacement,
    unambiguousLegacyAccount
};