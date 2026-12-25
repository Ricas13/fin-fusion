'use strict';

require('dotenv').config();
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { pipeline } = require('stream/promises');
const { createDecryptionContext, requireBackupKey } = require('../src/backup/encrypted-stream');
const { postgresProcessEnv } = require('../src/backup/postgres-env');
const { getPool } = require('../src/db');
const { RESTORE_MAINTENANCE_LOCK } = require('../src/db-locks');

const CONFIRMATION = 'RESTORE_CAPTAINFIN_DATABASE';

// The backup only knows the tables that existed when it was made. Anything newer still points at them and would stop the restore
// halfway, so everything is removed first. What extensions own is left to the backup's own commands.
const EMPTY_DATABASE = `
SET client_min_messages = warning;
SET lock_timeout = 0;
SET statement_timeout = 0;
DO $empty$
DECLARE commands TEXT[]; command TEXT;
BEGIN
  -- Collected first: dropping one object can take others with it, and those can no longer be looked up by then.
  SELECT array_agg(item ORDER BY step) INTO commands FROM (
    SELECT 1 AS step,format('DROP %s IF EXISTS public.%I CASCADE',
        CASE c.relkind WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW' WHEN 'S' THEN 'SEQUENCE' WHEN 'f' THEN 'FOREIGN TABLE' ELSE 'TABLE' END,c.relname) AS item
    FROM pg_class c
    WHERE c.relnamespace='public'::regnamespace AND c.relkind IN ('r','p','v','m','S','f')
      AND NOT EXISTS(SELECT 1 FROM pg_depend d WHERE d.classid='pg_class'::regclass AND d.objid=c.oid AND d.deptype IN ('e','i','a'))
    UNION ALL
    SELECT 2,format('DROP ROUTINE IF EXISTS %s CASCADE',p.oid::regprocedure) FROM pg_proc p
    WHERE p.pronamespace='public'::regnamespace
      AND NOT EXISTS(SELECT 1 FROM pg_depend d WHERE d.classid='pg_proc'::regclass AND d.objid=p.oid AND d.deptype='e')
    UNION ALL
    SELECT 3,format('DROP TYPE IF EXISTS public.%I CASCADE',t.typname) FROM pg_type t LEFT JOIN pg_class c ON c.oid=t.typrelid
    WHERE t.typnamespace='public'::regnamespace AND (t.typtype IN ('e','d','r') OR c.relkind='c')
      AND NOT EXISTS(SELECT 1 FROM pg_depend d WHERE d.classid='pg_type'::regclass AND d.objid=t.oid AND d.deptype='e')
  ) items;
  FOREACH command IN ARRAY COALESCE(commands,'{}') LOOP EXECUTE command; END LOOP;
END $empty$;
`;

function start(command, args, stdin) {
  const child = spawn(command, args, { env: postgresProcessEnv(), stdio: [stdin, 'pipe', 'pipe'] });
  const state = { child, errors: '' };
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => {
    state.errors = (state.errors + chunk).slice(-8000);
    process.stderr.write(chunk);
  });
  state.exit = new Promise(resolve => {
    child.once('error', error => { state.errors += error.message; resolve(-1); });
    child.once('close', code => resolve(code ?? -1));
  });
  return state;
}

// All or nothing: the old contents are removed and the backup is loaded in one transaction, which is only confirmed after the
// whole backup was read. If anything fails before that, PostgreSQL puts everything back as it was.
async function replaceDatabase(dumpPath) {
  const load = start(process.env.PSQL_BIN || 'psql', ['--no-psqlrc', '--quiet', '--set=ON_ERROR_STOP=1', '--file=-'], 'pipe');
  load.child.stdout.resume();
  load.child.stdin.on('error', () => {}); // psql stopped early; its exit code tells why
  load.child.stdin.write(`BEGIN;${EMPTY_DATABASE}`);
  const read = start(process.env.PG_RESTORE_BIN || 'pg_restore', ['--clean', '--if-exists', '--no-owner', '--no-privileges', '--exit-on-error', '--file=-', dumpPath], 'ignore');
  read.child.stdout.pipe(load.child.stdin, { end: false });
  load.exit.then(() => read.child.kill());

  const readCode = await read.exit;
  load.child.stdin.end(readCode === 0 ? '\nCOMMIT;\n' : '\nROLLBACK;\n');
  const loadCode = await load.exit;
  if (loadCode !== 0) throw new Error(`the backup could not be loaded, so the database was left exactly as it was (psql exit code ${loadCode}): ${load.errors.trim()}`);
  if (readCode !== 0) throw new Error(`the backup could not be read, so the database was left exactly as it was (pg_restore exit code ${readCode}): ${read.errors.trim()}`);
}

async function acquireMaintenanceLock() {
  const client = await getPool().connect();
  try {
    const result = await client.query(
      'SELECT pg_try_advisory_lock($1::bigint) AS acquired',
      [RESTORE_MAINTENANCE_LOCK]
    );
    if (result.rows[0]?.acquired !== true) {
      throw new Error('Restore/maintenance lock is busy. Drain active application requests and backup operations before retrying.');
    }
    return client;
  } catch (error) {
    client.release();
    throw error;
  }
}

async function releaseMaintenanceLock(client) {
  if (!client) return;
  try {
    await client.query('SELECT pg_advisory_unlock($1::bigint)', [RESTORE_MAINTENANCE_LOCK]);
  } finally {
    client.release();
  }
}

async function run() {
  if (process.env.RESTORE_CONFIRM !== CONFIRMATION) {
    throw new Error(`Refusing destructive restore. Set RESTORE_CONFIRM=${CONFIRMATION} explicitly.`);
  }
  requireBackupKey();
  const input = process.argv[2];
  if (!input) throw new Error('Usage: npm run db:restore -- /path/to/backup.pgdump.enc');
  const backupPath = path.resolve(input);
  const { metadata, decipher, payloadStart, payloadEnd } = createDecryptionContext(backupPath);

  const tmpRoot = path.resolve(process.env.BACKUP_RESTORE_TMPDIR || os.tmpdir());
  const tmpDir = fs.mkdtempSync(path.join(tmpRoot, 'captainfin-restore-'));
  fs.chmodSync(tmpDir, 0o700);
  const dumpPath = path.join(tmpDir, 'restore.pgdump');
  let maintenanceClient = null;

  try {
    const encrypted = fs.createReadStream(backupPath, { start: payloadStart, end: payloadEnd });
    const plaintext = fs.createWriteStream(dumpPath, { flags: 'wx', mode: 0o600 });
    await pipeline(encrypted, decipher, plaintext);
    console.log(`Backup authenticated successfully (created ${metadata.createdAt}).`);

    maintenanceClient = await acquireMaintenanceLock();
    console.log('Exclusive restore/maintenance lock acquired; application mutations and backup operations are blocked.');

    await replaceDatabase(dumpPath);
    console.log('Database restore completed successfully. Run migrations and the production readiness audit before starting application traffic.');
  } finally {
    await releaseMaintenanceLock(maintenanceClient).catch(error => console.warn(`Maintenance lock release failed: ${error.message}`));
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
    try { await getPool().end(); } catch (_) {}
  }
}

if (require.main === module) {
  run().catch(error => {
    console.error(`Restore failed: ${error.message}`);
    process.exit(1);
  });
}

module.exports = { replaceDatabase };
