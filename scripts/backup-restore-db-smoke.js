'use strict';

// A backup must be restorable over a newer version of the shop (that is when it is needed most), and a restore that cannot finish
// must leave the database exactly as it was.
require('dotenv').config();
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { Client } = require('pg');
const { skipIfNoDatabase } = require('./smoke-db');
const { unique, withEnv } = require('./test-fixture');
const { postgresProcessEnv } = require('../src/backup/postgres-env');
const { replaceDatabase } = require('./restore-db');

const SHAPE = `SELECT
    (SELECT COUNT(*)::int FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind='r') AS tables,
    (SELECT COUNT(*)::int FROM pg_constraint WHERE connamespace='public'::regnamespace AND contype='f') AS links,
    (SELECT COUNT(*)::int FROM pg_indexes WHERE schemaname='public') AS indexes,
    (SELECT COUNT(*)::int FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid WHERE c.relnamespace='public'::regnamespace AND NOT t.tgisinternal) AS triggers,
    (SELECT COUNT(*)::int FROM pg_proc WHERE pronamespace='public'::regnamespace) AS functions,
    (SELECT COUNT(*)::int FROM pg_type WHERE typnamespace='public'::regnamespace AND typtype='e') AS enums,
    (SELECT COUNT(*)::int FROM customers) AS customers,
    (SELECT string_agg(extname,',' ORDER BY extname) FROM pg_extension) AS extensions`;

async function main() {
    if (skipIfNoDatabase('backup restore')) return;
    const url = name => { const value = new URL(process.env.DATABASE_URL); value.pathname = `/${name}`; return value.toString(); };
    const client = async name => { const value = new Client({ connectionString: url(name) }); await value.connect(); return value; };
    const admin = new Client({ connectionString: process.env.DATABASE_URL });
    await admin.connect();
    const server = Math.floor(Number((await admin.query('SHOW server_version_num')).rows[0].server_version_num) / 10000);
    const tools = Number(execFileSync('pg_dump', ['--version'], { encoding: 'utf8' }).match(/(\d+)/)[1]);
    if (tools < server) {
        await admin.end();
        const message = `backup restore: pg_dump ${tools} cannot read PostgreSQL ${server}`;
        if (process.env.BACKUP_RESTORE_SMOKE_REQUIRED === '1') throw new Error(message);
        console.log(`${message}; skipped here, the production image runs this check with matching tools`);
        return;
    }
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'restore-smoke-')), backup = path.join(folder, 'backup.pgdump'), damaged = path.join(folder, 'damaged.pgdump');
    const database = unique('restore_smoke').replace(/-/g, '_');
    let live = null;
    const shape = async () => (await live.query(SHAPE)).rows[0];
    const restore = file => withEnv({ DATABASE_URL: url(database) }, () => replaceDatabase(file));
    try {
        const original = (await admin.query(SHAPE)).rows[0];
        execFileSync('pg_dump', ['--format=custom', '--no-owner', '--no-privileges', `--file=${backup}`], { env: postgresProcessEnv() });
        await admin.query(`CREATE DATABASE ${database}`);
        live = await client(database);
        await restore(backup);
        assert.deepStrictEqual(await shape(), original, 'a backup must load into an empty database');

        // What a later update of the shop could have added on top of the backup.
        await live.query(`
            CREATE TYPE newer_mood AS ENUM('good','bad');
            CREATE TABLE newer_feature(id BIGSERIAL PRIMARY KEY,customer_id UUID NOT NULL REFERENCES customers(id),mood newer_mood);
            ALTER TABLE customers ADD COLUMN newer_note TEXT;
            CREATE VIEW newer_view AS SELECT id,newer_note FROM customers;
            DO $$ BEGIN FOR n IN 1..80 LOOP EXECUTE format('CREATE VIEW newer_view_%s AS SELECT id FROM newer_feature',n); END LOOP; END $$;
            CREATE FUNCTION newer_rule() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
            CREATE TRIGGER newer_rule BEFORE UPDATE ON customers FOR EACH ROW EXECUTE FUNCTION newer_rule();
            INSERT INTO customers(display_name,email) VALUES('Newer customer','newer@example.invalid');
        `);
        const newer = await shape();
        const bytes = fs.readFileSync(backup);
        fs.writeFileSync(damaged, bytes.subarray(0, Math.floor(bytes.length * 0.7)));
        await assert.rejects(restore(damaged), /left exactly as it was/);
        assert.deepStrictEqual(await shape(), newer, 'a restore that cannot finish must change nothing');
        await withEnv({ PSQL_BIN: 'no-such-program' }, () => assert.rejects(restore(backup), /left exactly as it was/));

        await restore(backup);
        assert.deepStrictEqual(await shape(), original, 'a backup must replace a newer version completely');
        assert.strictEqual((await live.query("SELECT 1 FROM information_schema.columns WHERE column_name='newer_note'")).rowCount, 0);
    } finally {
        if (live) await live.end();
        await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
        await admin.end();
        fs.rmSync(folder, { recursive: true, force: true });
    }
    console.log('backup restore: ok');
}

main().catch(error => { console.error(error); process.exit(1); });
