'use strict';

require('dotenv').config();
const { getPool } = require('../src/db');

const RUNTIME_ROLES = Object.freeze(['steamfusion_app', 'steamfusion_automation']);
const AUTOMATION_NO_ACCESS_TABLES = Object.freeze(new Set([
    'auth_totp_enrollments',
    'auth_recovery_codes',
    'auth_sessions',
    'auth_events',
    'login_rate_limits',
    'schema_migrations',
    'user_sessions'
]));
// Security history can be added to and read by the runtimes, never changed or removed.
const HISTORY_TABLES = Object.freeze(new Set(['audit_log', 'auth_events']));
// Only the retention job, which runs in the automation worker, may expire history.
const APP_NO_EXECUTE_FUNCTIONS = Object.freeze(new Set(['run_data_retention_batch']));
const AUTOMATION_READ_ONLY_TABLES = Object.freeze(new Set(['app_users']));

function collectMissing(role, kind, rows, checks) {
    const missing = [];
    for (const row of rows) {
        for (const [column, privilege] of checks) {
            if (!row[column]) missing.push(`${role} missing ${privilege} on ${kind} ${row.object_name}`);
        }
    }
    return missing;
}

function tableChecksFor(role, row) {
    if (HISTORY_TABLES.has(String(row.table_name || ''))
        && !(role === 'steamfusion_automation' && AUTOMATION_NO_ACCESS_TABLES.has(String(row.table_name)))) {
        return [
            ['can_select', 'SELECT'],
            ['can_insert', 'INSERT']
        ];
    }
    if (role !== 'steamfusion_automation') {
        return [
            ['can_select', 'SELECT'],
            ['can_insert', 'INSERT'],
            ['can_update', 'UPDATE'],
            ['can_delete', 'DELETE']
        ];
    }

    const tableName = String(row.table_name || '');
    if (AUTOMATION_NO_ACCESS_TABLES.has(tableName)) return [];
    if (AUTOMATION_READ_ONLY_TABLES.has(tableName)) return [['can_select', 'SELECT']];
    return [
        ['can_select', 'SELECT'],
        ['can_insert', 'INSERT'],
        ['can_update', 'UPDATE'],
        ['can_delete', 'DELETE']
    ];
}

async function validateRuntimePrivileges(client) {
    const missing = [];

    for (const role of RUNTIME_ROLES) {
        const roleResult = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role]);
        if (!roleResult.rowCount) {
            missing.push(`${role} does not exist`);
            continue;
        }

        const schemaResult = await client.query(
            "SELECT has_schema_privilege($1, 'public', 'USAGE') AS can_usage, has_schema_privilege($1, 'public', 'CREATE') AS can_create",
            [role]
        );
        if (!schemaResult.rows[0]?.can_usage) missing.push(`${role} missing USAGE on schema public`);
        if (schemaResult.rows[0]?.can_create) missing.push(`${role} must not have CREATE on schema public`);

        const tableResult = await client.query(`
            SELECT
                c.relname AS table_name,
                format('%I.%I', n.nspname, c.relname) AS object_name,
                has_table_privilege($1, c.oid, 'SELECT') AS can_select,
                has_table_privilege($1, c.oid, 'INSERT') AS can_insert,
                has_table_privilege($1, c.oid, 'UPDATE') AS can_update,
                has_table_privilege($1, c.oid, 'DELETE') AS can_delete,
                has_table_privilege($1, c.oid, 'TRUNCATE') AS can_truncate
            FROM pg_class c
            JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public'
              AND c.relkind IN ('r', 'p')
            ORDER BY c.relname
        `, [role]);
        for (const row of tableResult.rows) {
            missing.push(...collectMissing(role, 'table', [row], tableChecksFor(role, row)));
            if (HISTORY_TABLES.has(row.table_name) && (row.can_update || row.can_delete || row.can_truncate)) {
                missing.push(`${role} must not change or remove rows in ${row.object_name}`);
            }
        }

        const sequenceResult = await client.query(`
            SELECT
                format('%I.%I', n.nspname, c.relname) AS object_name,
                has_sequence_privilege($1, c.oid, 'USAGE') AS can_usage,
                has_sequence_privilege($1, c.oid, 'SELECT') AS can_select,
                has_sequence_privilege($1, c.oid, 'UPDATE') AS can_update
            FROM pg_class c
            JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public'
              AND c.relkind = 'S'
            ORDER BY c.relname
        `, [role]);
        missing.push(...collectMissing(role, 'sequence', sequenceResult.rows, [
            ['can_usage', 'USAGE'],
            ['can_select', 'SELECT'],
            ['can_update', 'UPDATE']
        ]));

        const functionResult = await client.query(`
            SELECT
                p.proname AS function_name,
                format('%I.%I(%s)', n.nspname, p.proname, pg_get_function_identity_arguments(p.oid)) AS object_name,
                has_function_privilege($1, p.oid, 'EXECUTE') AS can_execute
            FROM pg_proc p
            JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname = 'public'
            ORDER BY p.proname, p.oid
        `, [role]);
        const reserved = row => role === 'steamfusion_app' && APP_NO_EXECUTE_FUNCTIONS.has(row.function_name);
        missing.push(...collectMissing(role, 'function', functionResult.rows.filter(row => !reserved(row)), [
            ['can_execute', 'EXECUTE']
        ]));
        for (const row of functionResult.rows) {
            if (reserved(row) && row.can_execute) missing.push(`${role} must not run ${row.object_name}`);
        }
    }

    if (missing.length) {
        throw new Error(`Runtime DB privilege validation failed:\n${missing.join('\n')}`);
    }

    return true;
}

async function main() {
    const pool = getPool();
    const client = await pool.connect();
    try {
        await validateRuntimePrivileges(client);
        console.log(`Runtime database privilege validation passed for ${RUNTIME_ROLES.join(', ')}`);
    } finally {
        client.release();
        await pool.end();
    }
}

if (require.main === module) {
    main().catch(error => {
        console.error(error.message);
        process.exit(1);
    });
}

module.exports = {
    RUNTIME_ROLES,
    AUTOMATION_NO_ACCESS_TABLES,
    AUTOMATION_READ_ONLY_TABLES,
    HISTORY_TABLES,
    APP_NO_EXECUTE_FUNCTIONS,
    collectMissing,
    tableChecksFor,
    validateRuntimePrivileges,
    main
};