'use strict';

const { soft } = require('../platform/soft-failure');
const { query, transaction } = require('../db');
const planServers = require('./plan-servers');
const provisioning = require('./provisioning-helpers');
const reconciliationLock = require('./reconciliation-lock');
const customerServerChoice = require('./customer-server-choice');
const userCapacity = require('./user-capacity');

const RUNNING_STALE_MINUTES = 45;

class ServerMigrationError extends Error {
    constructor(code, message, stage = null) {
        super(message);
        this.name = 'ServerMigrationError';
        this.code = code;
        this.stage = stage;
    }
}

function accessKind(plan) {
    if (plan?.billing_interval === 'trial') return 'trial';
    return Number(plan?.price_minor || 0) === 0 ? 'free' : 'paid';
}
function same(a, b) { return String(a || '') === String(b || ''); }
function cleanError(error, max = 4000) { return String(error?.message || error || 'Migration failed').slice(0, max); }

async function primaryAccount(customerId) {
    const result = await query(`
        SELECT ja.*,js.name AS server_name,js.slug AS server_slug,js.server_class,
               js.enabled AS server_enabled,js.health_status AS server_health
        FROM jellyfin_accounts ja
        JOIN jellyfin_servers js ON js.id=ja.server_id
        WHERE ja.customer_id=$1 AND ja.account_purpose='jellyfin'
        ORDER BY ja.is_primary DESC,js.enabled DESC,COALESCE(ja.updated_at,ja.created_at) DESC
        LIMIT 1
    `, [customerId]);
    return result.rows[0] || null;
}

async function targetServerForPlan(plan, targetServerId) {
    const candidates = await planServers.eligibleServersForPlan(plan, { enabledOnly: true });
    return candidates.find(server => same(server.id, targetServerId)) || null;
}

// A move that never got going (the app restarted, or it could not get hold of the customer in time) is released the same way as
// one that stopped halfway: an open move blocks every later one for that customer.
async function recoverStaleMigrations(customerId = null) {
    const params = [RUNNING_STALE_MINUTES];
    let customerFilter = '';
    if (customerId) {
        params.push(customerId);
        customerFilter = 'AND customer_id=$2';
    }
    const result = await query(`
        UPDATE customer_server_migrations
        SET status='failed',
            failure_stage=CASE WHEN status='running' THEN 'stale_running_recovered' ELSE 'never_started' END,
            last_error=COALESCE(last_error,CASE WHEN status='running'
                THEN 'Migration worker stopped while the migration was running. The stale operation was released for a safe retry.'
                ELSE 'The move never started. Nothing was changed, so it can be requested again.' END),
            detail=COALESCE(detail,'{}'::jsonb)||jsonb_build_object('staleRunningRecovered',TRUE,'recoveredAt',NOW()),
            completed_at=COALESCE(completed_at,NOW()),
            updated_at=NOW()
        WHERE status IN ('pending','running')
          AND updated_at<NOW()-make_interval(mins=>$1)
          ${customerFilter}
        RETURNING id,customer_id
    `, params);
    for (const row of result.rows) {
        await query(`INSERT INTO audit_log(action,entity_type,entity_id,metadata)
                     VALUES('admin.customer.server_migration.stale_recovered','customer',$1,$2::jsonb)`,
        [row.customer_id, JSON.stringify({ migrationId: row.id, staleMinutes: RUNNING_STALE_MINUTES })]).catch(soft('jellyfin/server-migration audit_log'));
    }
    return result.rows;
}

async function migrationForId(migrationId) {
    const result = await query(`
        SELECT m.*,
               COALESCE(NULLIF(c.display_name,''),u.username,c.email,'Customer') AS customer_name,
               src.name AS source_server_name,src.slug AS source_server_slug,
               dst.name AS target_server_name,dst.slug AS target_server_slug,
               COALESCE(sa.jellyfin_username,m.detail->>'sourceUsername',m.detail->>'username') AS source_username,
               COALESCE(ta.jellyfin_username,m.detail->>'targetUsername') AS target_username,
               ta.password_setup_required AS target_password_reset_required
        FROM customer_server_migrations m
        JOIN customers c ON c.id=m.customer_id
        LEFT JOIN app_users u ON u.id=c.user_id
        JOIN jellyfin_servers src ON src.id=m.source_server_id
        JOIN jellyfin_servers dst ON dst.id=m.target_server_id
        LEFT JOIN jellyfin_accounts sa ON sa.id=m.source_account_id
        LEFT JOIN jellyfin_accounts ta ON ta.id=m.target_account_id
        WHERE m.id=$1
    `, [migrationId]);
    return result.rows[0] || null;
}

async function preflight(customerId, targetServerId, { expectedSourceAccountId = null, allowOverCapacity = false } = {}) {
    const entitlement = await provisioning.currentEntitlement(customerId);
    if (!entitlement) throw new ServerMigrationError('NO_ACTIVE_ENTITLEMENT', 'Customer has no active entitlement to migrate.', 'preflight');

    const source = await primaryAccount(customerId);
    if (!source) throw new ServerMigrationError('NO_SOURCE_ACCOUNT', 'Customer has no Jellyfin account to migrate.', 'preflight');
    if (source.disabled) throw new ServerMigrationError('SOURCE_ACCOUNT_DISABLED', 'A disabled Jellyfin identity cannot be migrated. Managed accounts must be enabled or absent.', 'preflight');
    if (!source.server_enabled) throw new ServerMigrationError('SOURCE_SERVER_DISABLED', 'The source Jellyfin server is disabled.', 'preflight');
    if (expectedSourceAccountId && !same(source.id, expectedSourceAccountId)) {
        throw new ServerMigrationError('SOURCE_CHANGED', 'The customer\'s current Jellyfin account changed after preview.', 'preflight');
    }
    if (same(source.server_id, targetServerId)) throw new ServerMigrationError('SAME_SERVER', 'Source and target Jellyfin server must be different.', 'preflight');

    const target = await targetServerForPlan(entitlement, targetServerId);
    if (!target) throw new ServerMigrationError('TARGET_NOT_ELIGIBLE', 'Target server is not in this plan\'s eligible server pool.', 'preflight');
    if (!target.allow_new_users) throw new ServerMigrationError('TARGET_CLOSED', 'Target server is closed to new users.', 'preflight');
    if (target.health_status === 'offline') throw new ServerMigrationError('TARGET_OFFLINE', 'Target Jellyfin server is offline.', 'preflight');
    // targetServerForPlan() is authoritative. An explicit plan-server pool
    // intentionally overrides legacy server_class grouping (PR #877), so do
    // not reject an explicitly eligible target just because its old class
    // label differs from the plan.
    const kind = accessKind(entitlement);
    if (kind === 'trial' && !target.trial_enabled) throw new ServerMigrationError('TARGET_TRIAL_DISABLED', 'Target server does not accept trial users.', 'preflight');
    if (kind === 'paid' && !target.paid_enabled) throw new ServerMigrationError('TARGET_PAID_DISABLED', 'Target server does not accept paid users.', 'preflight');

    const capacityState = await userCapacity.serverState(target.id);
    const assignedUsers = Number(capacityState?.capacity_users || 0);
    const maxUsers = Number(capacityState?.max_users || target.max_users || 0);
    const targetAtCapacity = maxUsers > 0 && assignedUsers >= maxUsers;
    if (targetAtCapacity && !allowOverCapacity) {
        throw new ServerMigrationError('TARGET_AT_CAPACITY', 'Target server has reached its configured user capacity.', 'preflight');
    }

    const alreadyRecorded = await query('SELECT id FROM jellyfin_accounts WHERE customer_id=$1 AND server_id=$2 LIMIT 1', [customerId, target.id]);
    if (alreadyRecorded.rowCount) throw new ServerMigrationError('TARGET_ACCOUNT_EXISTS', 'This customer already has a CAPTAiNFiN Jellyfin account on the target server.', 'preflight');
    if (!(await provisioning.usernameAvailable(target.id, source.jellyfin_username))) {
        throw new ServerMigrationError('TARGET_USERNAME_EXISTS', `Username ${source.jellyfin_username} already exists on target Jellyfin server.`, 'preflight');
    }

    // Migration preflight deliberately uses the full plan catalog, not only the target server.
    // That keeps missing-library detection fail-closed: a target cannot silently narrow libraries
    // the customer currently receives elsewhere in the eligible plan pool.
    const effective = await provisioning.effectivePolicyForCustomer(customerId, entitlement);
    let libraryAccess;
    try {
        libraryAccess = await provisioning.resolveLibraryAccessForServer(target.id, effective.unrestricted, effective.visibleNames, false);
    } catch (error) {
        throw new ServerMigrationError('TARGET_LIBRARY_DISCOVERY_FAILED', `Could not read target server libraries: ${error.message}`, 'preflight');
    }
    if (libraryAccess.missing.length) {
        throw new ServerMigrationError('TARGET_LIBRARIES_MISSING', `Target server is missing required libraries: ${libraryAccess.missing.join(', ')}`, 'preflight');
    }

    return {
        customerId, entitlement, source, target, effective, libraryAccess,
        allowOverCapacity: Boolean(allowOverCapacity),
        overCapacityOverride: targetAtCapacity && Boolean(allowOverCapacity),
        capacity: { assignedUsers, maxUsers: maxUsers || null, remaining: maxUsers > 0 ? Math.max(0, maxUsers - assignedUsers) : null }
    };
}

async function createMigration(customerId, targetServerId, actorUserId, { allowOverCapacity = false } = {}) {
    await recoverStaleMigrations(customerId);
    const check = await preflight(customerId, targetServerId, { allowOverCapacity });
    try {
        const result = await query(`
            INSERT INTO customer_server_migrations(
                customer_id,source_account_id,source_server_id,target_server_id,status,detail,requested_by
            ) VALUES($1,$2,$3,$4,'pending',$5::jsonb,$6)
            RETURNING *
        `, [customerId, check.source.id, check.source.server_id, check.target.id, JSON.stringify({
            planId: check.entitlement.plan_id,
            planCode: check.entitlement.code,
            username: check.source.jellyfin_username,
            sourceUsername: check.source.jellyfin_username,
            sourceJellyfinUserId: check.source.jellyfin_user_id,
            effectiveStreams: check.effective.technical.streams,
            visibleLibraryCount: check.effective.visibleNames.length,
            passwordSetupRequiredAfterMove: true,
            allowOverCapacity: Boolean(allowOverCapacity)
        }), actorUserId || null]);
        return result.rows[0];
    } catch (error) {
        if (error.code === '23505') throw new ServerMigrationError('MIGRATION_ALREADY_OPEN', 'This customer already has a pending or running server migration.');
        throw error;
    }
}

async function setRunning(migrationId) {
    return transaction(async client => {
        const locked = await client.query('SELECT * FROM customer_server_migrations WHERE id=$1 FOR UPDATE', [migrationId]);
        if (!locked.rowCount) throw new ServerMigrationError('MIGRATION_NOT_FOUND', 'Server migration not found.');
        if (locked.rows[0].status !== 'pending') throw new ServerMigrationError('MIGRATION_NOT_PENDING', `Migration is already ${locked.rows[0].status}.`);
        const result = await client.query(`
            UPDATE customer_server_migrations
            SET status='running',started_at=NOW(),failure_stage=NULL,last_error=NULL,updated_at=NOW()
            WHERE id=$1 RETURNING *
        `, [migrationId]);
        return result.rows[0];
    });
}

async function markProvisioningDue(customerId, accountId, serverId) {
    await query(`
        INSERT INTO customer_provisioning_state(customer_id,status,jellyfin_account_id,server_id,next_attempt_at,updated_at)
        VALUES($1,'pending',$2,$3,NOW(),NOW())
        ON CONFLICT(customer_id) DO UPDATE SET
            status='pending',jellyfin_account_id=EXCLUDED.jellyfin_account_id,server_id=EXCLUDED.server_id,
            next_attempt_at=NOW(),updated_at=NOW()
    `, [customerId, accountId || null, serverId || null]);
}

async function markFailed(migrationId, stage, error, cleanup) {
    await query(`
        UPDATE customer_server_migrations
        SET status='failed',failure_stage=$2,last_error=$3,
            detail=detail || $4::jsonb,completed_at=NOW(),updated_at=NOW()
        WHERE id=$1
    `, [migrationId, stage, cleanError(error), JSON.stringify({ cleanup })]);
}

async function executeMigrationUnlocked(migrationId) {
    const migration = await setRunning(migrationId);
    let stage = 'preflight';
    let targetAccount = null;
    try {
        const allowOverCapacity = Boolean(migration.detail?.allowOverCapacity);
        const check = await preflight(migration.customer_id, migration.target_server_id, {
            expectedSourceAccountId: migration.source_account_id,
            allowOverCapacity
        });

        stage = 'create_target';
        targetAccount = await provisioning.createJellyfinAccount(migration.customer_id, check.target, check.effective, {
            preferredUsername: check.source.jellyfin_username,
            requireExactUsername: true,
            makePrimary: false,
            allowOverCapacity
        });
        await query(`UPDATE jellyfin_accounts SET password_setup_required=TRUE,updated_at=NOW() WHERE id=$1`, [targetAccount.id]);
        targetAccount.password_setup_required = true;
        await query(`
            UPDATE customer_server_migrations
            SET target_account_id=$2,detail=detail || $3::jsonb,updated_at=NOW()
            WHERE id=$1
        `, [migrationId, targetAccount.id, JSON.stringify({
            targetJellyfinUserId: targetAccount.jellyfin_user_id,
            targetUsername: targetAccount.jellyfin_username
        })]);

        stage = 'remove_source';
        await provisioning.deleteJellyfinAccount(check.source, { reason: 'Server migration cutover', actorUserId: migration.requested_by || null });

        stage = 'switch_primary';
        await provisioning.markPrimaryAccount(migration.customer_id, targetAccount.id);
        // An administrator-requested migration is one of the few flows allowed
        // to change a customer's sticky media assignment. Persist it explicitly
        // so later reconciliation follows the migrated account instead of an
        // older backfilled/source-server assignment.
        await customerServerChoice.persistAssignment(
            check.entitlement.subscription_id,
            { id: targetAccount.server_id, location: check.target.location },
            { overwrite: true }
        );

        await query(`
            UPDATE customer_server_migrations
            SET status='succeeded',failure_stage=NULL,last_error=NULL,
                detail=detail || $2::jsonb,completed_at=NOW(),updated_at=NOW()
            WHERE id=$1
        `, [migrationId, JSON.stringify({
            sourceUsername: check.source.jellyfin_username,
            sourceRemoved: true,
            targetUsername: targetAccount.jellyfin_username,
            primaryAccountId: targetAccount.id,
            passwordSetupRequired: true
        })]);
        await query(`
            INSERT INTO audit_log(actor_user_id,action,entity_type,entity_id,metadata)
            VALUES($1,'admin.customer.server_migration.succeeded','customer',$2,$3::jsonb)
        `, [migration.requested_by || null, migration.customer_id, JSON.stringify({
            migrationId,
            sourceServerId: migration.source_server_id,
            targetServerId: migration.target_server_id,
            sourceAccountId: migration.source_account_id,
            targetAccountId: targetAccount.id,
            username: targetAccount.jellyfin_username,
            allowOverCapacity
        })]);
        await markProvisioningDue(migration.customer_id, targetAccount.id, migration.target_server_id);
        return migrationForId(migrationId);
    } catch (error) {
        const cleanup = { targetRemoved: false, targetRemovalError: null };
        if (targetAccount) {
            try {
                await provisioning.deleteJellyfinAccount(targetAccount, { reason: 'Failed server migration cleanup', actorUserId: migration.requested_by || null });
                cleanup.targetRemoved = true;
            } catch (cleanupError) {
                cleanup.targetRemovalError = cleanError(cleanupError, 1000);
                console.error('Failed server migration cleanup left the target account for reconciliation.', {
                    migrationId,
                    customerId: migration.customer_id,
                    accountId: targetAccount.id,
                    error: cleanup.targetRemovalError
                });
            }
        }
        await markFailed(migrationId, stage, error, cleanup);
        const source = await primaryAccount(migration.customer_id);
        await markProvisioningDue(migration.customer_id, source?.id || null, source?.server_id || migration.source_server_id);
        throw error;
    }
}

async function executeMigration(migrationId) {
    const migration = await migrationForId(migrationId);
    if (!migration) throw new ServerMigrationError('MIGRATION_NOT_FOUND', 'Server migration not found.');
    try {
        return await reconciliationLock.withCustomerReconciliationLock(
            migration.customer_id,
            () => executeMigrationUnlocked(migrationId)
        );
    } catch (error) {
        // Still pending means it never started (the customer was busy). Close it, or no other move could ever be made.
        await query(`
            UPDATE customer_server_migrations
            SET status='failed',failure_stage='never_started',last_error=$2,completed_at=NOW(),updated_at=NOW()
            WHERE id=$1 AND status='pending'
        `, [migrationId, cleanError(error)]).catch(soft('jellyfin/server-migration close unstarted move'));
        throw error;
    }
}

async function rollbackMigrationUnlocked(migrationId, actorUserId) {
    const migration = await migrationForId(migrationId);
    if (!migration) throw new ServerMigrationError('MIGRATION_NOT_FOUND', 'Server migration not found.');
    if (migration.status !== 'succeeded') throw new ServerMigrationError('ROLLBACK_NOT_AVAILABLE', 'Only a successful migration can be rolled back.');
    if (!migration.target_account_id) throw new ServerMigrationError('ROLLBACK_TARGET_MISSING', 'Migration has no target account to roll back from.');

    const current = await primaryAccount(migration.customer_id);
    if (!current || !same(current.id, migration.target_account_id)) {
        throw new ServerMigrationError('ROLLBACK_SUPERSEDED', 'The customer has moved again since this migration; this older migration cannot be rolled back safely.');
    }

    const entitlement = await provisioning.currentEntitlement(migration.customer_id);
    if (!entitlement) throw new ServerMigrationError('ROLLBACK_NO_ENTITLEMENT', 'Customer has no active entitlement to restore.');
    const sourceServer = await targetServerForPlan(entitlement, migration.source_server_id);
    if (!sourceServer || sourceServer.health_status === 'offline') {
        throw new ServerMigrationError('ROLLBACK_SOURCE_NOT_ELIGIBLE', 'Original source server is no longer eligible/available for this plan.');
    }

    const username = String(migration.source_username || migration.detail?.sourceUsername || migration.detail?.username || '').trim();
    if (!username) throw new ServerMigrationError('ROLLBACK_SOURCE_IDENTITY_MISSING', 'Migration history does not contain the original Jellyfin username.');
    if (!(await provisioning.usernameAvailable(sourceServer.id, username))) {
        throw new ServerMigrationError('ROLLBACK_SOURCE_USERNAME_EXISTS', `Username ${username} already exists on the original Jellyfin server.`, 'preflight');
    }

    const effective = await provisioning.effectivePolicyForCustomer(migration.customer_id, entitlement);
    const sourceLibraries = await provisioning.resolveLibraryAccessForServer(sourceServer.id, effective.unrestricted, effective.visibleNames, false);
    if (sourceLibraries.missing.length) {
        throw new ServerMigrationError('ROLLBACK_LIBRARIES_MISSING', `Original server is missing required libraries: ${sourceLibraries.missing.join(', ')}`, 'preflight');
    }

    let restoredSource = null;
    try {
        restoredSource = await provisioning.createJellyfinAccount(migration.customer_id, sourceServer, effective, {
            preferredUsername: username,
            requireExactUsername: true,
            makePrimary: false
        });
        await query(`UPDATE jellyfin_accounts SET password_setup_required=TRUE,updated_at=NOW() WHERE id=$1`, [restoredSource.id]);

        await provisioning.deleteJellyfinAccount(current, { reason: 'Server migration rollback', actorUserId: actorUserId || null });
        await provisioning.markPrimaryAccount(migration.customer_id, restoredSource.id);
        // Rollback is also an explicit reassignment. Restore the subscription's
        // sticky server/location together with the recreated source identity.
        await customerServerChoice.persistAssignment(
            entitlement.subscription_id,
            { id: restoredSource.server_id, location: sourceServer.location },
            { overwrite: true }
        );

        await query(`
            UPDATE customer_server_migrations
            SET status='rolled_back',failure_stage=NULL,last_error=NULL,rolled_back_at=NOW(),updated_at=NOW(),
                source_account_id=$2,
                detail=detail || $3::jsonb
            WHERE id=$1
        `, [migrationId, restoredSource.id, JSON.stringify({
            rollbackActorUserId: actorUserId || null,
            rollbackSourceAccountId: restoredSource.id,
            rollbackSourceJellyfinUserId: restoredSource.jellyfin_user_id,
            targetRemovedOnRollback: true,
            passwordSetupRequiredAfterRollback: true
        })]);
        await query(`
            INSERT INTO audit_log(actor_user_id,action,entity_type,entity_id,metadata)
            VALUES($1,'admin.customer.server_migration.rolled_back','customer',$2,$3::jsonb)
        `, [actorUserId || null, migration.customer_id, JSON.stringify({ migrationId, restoredSourceAccountId: restoredSource.id })]);
        await markProvisioningDue(migration.customer_id, restoredSource.id, restoredSource.server_id);
        return migrationForId(migrationId);
    } catch (error) {
        let cleanupErrorMessage = null;
        if (restoredSource) {
            try {
                await provisioning.deleteJellyfinAccount(restoredSource, { reason: 'Failed migration rollback cleanup', actorUserId: actorUserId || null });
            } catch (cleanupError) {
                cleanupErrorMessage = cleanError(cleanupError, 1000);
                console.error('Failed migration rollback cleanup left the restored source account for reconciliation.', {
                    migrationId,
                    customerId: migration.customer_id,
                    accountId: restoredSource.id,
                    error: cleanupErrorMessage
                });
            }
        }
        await query(`
            UPDATE customer_server_migrations
            SET status='rollback_failed',failure_stage='rollback',last_error=$2,
                detail=detail||$3::jsonb,updated_at=NOW()
            WHERE id=$1
        `, [migrationId, cleanError(error), JSON.stringify({ rollbackCleanupError: cleanupErrorMessage })]);
        throw error;
    }
}

async function rollbackMigration(migrationId, actorUserId) {
    const migration = await migrationForId(migrationId);
    if (!migration) throw new ServerMigrationError('MIGRATION_NOT_FOUND', 'Server migration not found.');
    return reconciliationLock.withCustomerReconciliationLock(
        migration.customer_id,
        () => rollbackMigrationUnlocked(migrationId, actorUserId)
    );
}

async function listMigrations(limit = 100) {
    const n = Math.max(1, Math.min(500, Number(limit) || 100));
    const result = await query(`
        SELECT m.*,
               COALESCE(NULLIF(c.display_name,''),u.username,c.email,'Customer') AS customer_name,
               src.name AS source_server_name,src.slug AS source_server_slug,
               dst.name AS target_server_name,dst.slug AS target_server_slug,
               COALESCE(sa.jellyfin_username,m.detail->>'sourceUsername',m.detail->>'username') AS source_username,
               COALESCE(ta.jellyfin_username,m.detail->>'targetUsername') AS target_username,
               ta.password_setup_required AS target_password_reset_required
        FROM customer_server_migrations m
        JOIN customers c ON c.id=m.customer_id
        LEFT JOIN app_users u ON u.id=c.user_id
        JOIN jellyfin_servers src ON src.id=m.source_server_id
        JOIN jellyfin_servers dst ON dst.id=m.target_server_id
        LEFT JOIN jellyfin_accounts sa ON sa.id=m.source_account_id
        LEFT JOIN jellyfin_accounts ta ON ta.id=m.target_account_id
        ORDER BY m.requested_at DESC
        LIMIT $1
    `, [n]);
    return result.rows;
}

async function migrationCandidates(limit = 500) {
    await recoverStaleMigrations();
    const n = Math.max(1, Math.min(1000, Number(limit) || 500));
    const result = await query(`
        WITH active AS (
            SELECT DISTINCT ON (s.customer_id)
                   s.customer_id,p.id AS plan_id,p.code AS plan_code,p.name AS plan_name,
                   p.server_class,p.billing_interval,s.current_period_end
            FROM subscriptions s
            JOIN plans p ON p.id=s.plan_id
            WHERE s.status IN ('active','trialing','past_due')
              AND s.current_period_end>NOW() AND p.active=TRUE
            ORDER BY s.customer_id,s.current_period_end DESC,s.created_at DESC
        )
        SELECT c.id AS customer_id,
               COALESCE(NULLIF(c.display_name,''),u.username,c.email,'Customer') AS customer_name,
               a.plan_id,a.plan_code,a.plan_name,a.server_class,a.billing_interval,a.current_period_end,
               ja.id AS source_account_id,ja.jellyfin_username,
               js.id AS source_server_id,js.name AS source_server_name,js.slug AS source_server_slug
        FROM active a
        JOIN customers c ON c.id=a.customer_id
        LEFT JOIN app_users u ON u.id=c.user_id
        JOIN LATERAL (
            SELECT account.* FROM jellyfin_accounts account
            WHERE account.customer_id=c.id AND account.account_purpose='jellyfin'
            ORDER BY account.is_primary DESC,account.updated_at DESC
            LIMIT 1
        ) ja ON TRUE
        JOIN jellyfin_servers js ON js.id=ja.server_id
        WHERE NOT EXISTS (
            SELECT 1 FROM customer_server_migrations m
            WHERE m.customer_id=c.id AND m.status IN ('pending','running')
        )
        ORDER BY customer_name
        LIMIT $1
    `, [n]);
    return result.rows;
}

async function enabledServers() {
    const result = await query(`
        SELECT id,name,slug,server_class,health_status,allow_new_users,max_users,trial_enabled,paid_enabled
        FROM jellyfin_servers WHERE enabled=TRUE ORDER BY server_class,priority,name
    `);
    return result.rows;
}

module.exports = {
    RUNNING_STALE_MINUTES,
    ServerMigrationError,
    primaryAccount,
    preflight,
    createMigration,
    executeMigration,
    executeMigrationUnlocked,
    rollbackMigration,
    rollbackMigrationUnlocked,
    recoverStaleMigrations,
    listMigrations,
    migrationForId,
    migrationCandidates,
    enabledServers
};