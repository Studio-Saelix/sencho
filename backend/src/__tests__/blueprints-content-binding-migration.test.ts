/**
 * Content-origin columns on blueprints.
 * Seeds a pre-binding schema with an enabled Blueprint and a live placement,
 * then opens production DatabaseService startup so migrateBlueprintContentBinding runs.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { once } from 'events';
import { Worker } from 'worker_threads';
import Database from 'better-sqlite3';
import { DatabaseService } from '../services/DatabaseService';

const LEGACY_BLUEPRINT = 'legacy-bound';

function resetDatabaseSingleton(): void {
    const holder = DatabaseService as unknown as { instance?: DatabaseService };
    const existing = holder.instance;
    if (existing) {
        try {
            existing.getDb().close();
        } catch {
            // already closed
        }
        holder.instance = undefined;
    }
}

function blueprintColumnNames(db: Database.Database): string[] {
    return (db.prepare('PRAGMA table_info(blueprints)').all() as Array<{ name: string }>).map(c => c.name);
}

function seedLegacyPreBindingSchema(dbPath: string, now: number): string[] {
    const seed = new Database(dbPath);
    try {
        seed.exec(`
            CREATE TABLE nodes (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL UNIQUE,
                type TEXT NOT NULL DEFAULT 'local',
                compose_dir TEXT NOT NULL DEFAULT '/app/compose',
                is_default INTEGER DEFAULT 0,
                status TEXT NOT NULL DEFAULT 'unknown',
                created_at INTEGER NOT NULL
            );
            INSERT INTO nodes (id, name, type, compose_dir, is_default, status, created_at)
                VALUES (1, 'legacy-local', 'local', '/tmp/compose', 1, 'online', ${now});

            CREATE TABLE blueprints (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL UNIQUE,
                description TEXT,
                compose_content TEXT NOT NULL,
                selector_json TEXT NOT NULL,
                drift_mode TEXT NOT NULL DEFAULT 'suggest',
                classification TEXT NOT NULL DEFAULT 'unknown',
                classification_reasons TEXT,
                enabled INTEGER NOT NULL DEFAULT 1,
                revision INTEGER NOT NULL DEFAULT 1,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                created_by TEXT,
                pinned_node_id INTEGER,
                approval_status TEXT NOT NULL DEFAULT 'pending',
                approved_intent_fingerprint TEXT,
                approved_blast_json TEXT,
                approved_at INTEGER,
                approved_by TEXT
            );
            INSERT INTO blueprints (
                name, description, compose_content, selector_json, drift_mode,
                classification, classification_reasons, enabled, revision,
                created_at, updated_at, created_by, approval_status
            ) VALUES (
                '${LEGACY_BLUEPRINT}',
                NULL,
                'services:\n  app:\n    image: nginx\n',
                '{"type":"nodes","ids":[1]}',
                'observe',
                'stateless',
                '[]',
                1,
                1,
                ${now},
                ${now},
                'admin',
                'pending'
            );

            CREATE TABLE blueprint_deployments (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                blueprint_id INTEGER NOT NULL,
                node_id INTEGER NOT NULL,
                status TEXT NOT NULL,
                applied_revision INTEGER,
                last_deployed_at INTEGER,
                last_checked_at INTEGER,
                last_drift_at INTEGER,
                drift_summary TEXT,
                last_error TEXT,
                UNIQUE(blueprint_id, node_id),
                FOREIGN KEY (blueprint_id) REFERENCES blueprints(id) ON DELETE CASCADE,
                FOREIGN KEY (node_id) REFERENCES nodes(id) ON DELETE CASCADE
            );
            INSERT INTO blueprint_deployments
                (blueprint_id, node_id, status, applied_revision, last_deployed_at)
                VALUES (1, 1, 'active', 1, ${now});
        `);
        return blueprintColumnNames(seed);
    } finally {
        seed.close();
    }
}

/** Open the database file directly, outside DatabaseService, for one read or edit. */
function withRawDb<T>(dbPath: string, fn: (db: Database.Database) => T): T {
    const raw = new Database(dbPath);
    try {
        return fn(raw);
    } finally {
        raw.close();
    }
}

/** A second node and Blueprint, so the upgrade carries several full deployment rows. */
function seedMoreDeployments(dbPath: string, now: number): void {
    withRawDb(dbPath, raw => raw.exec(`
        INSERT INTO nodes (id, name, created_at) VALUES (2, 'legacy-second', ${now});
        INSERT INTO blueprints (
            id, name, description, compose_content, selector_json, drift_mode,
            classification, classification_reasons, enabled, revision,
            created_at, updated_at, created_by, pinned_node_id, approval_status,
            approved_intent_fingerprint, approved_blast_json, approved_at, approved_by
        ) VALUES (
            7, 'legacy-other', 'Second stack', 'services: {}', '{"type":"nodes","ids":[1,2]}', 'enforce',
            'stateful', '["named volume"]', 0, 3,
            ${now - 20}, ${now - 10}, 'editor', 2, 'approved',
            'fingerprint-7', '{"nodes":[2]}', ${now - 9}, 'approver'
        );
        INSERT INTO blueprint_deployments (
            blueprint_id, node_id, status, applied_revision, last_deployed_at,
            last_checked_at, last_drift_at, drift_summary, last_error
        ) VALUES
            (1, 2, 'failed', 3, ${now - 5}, ${now - 4}, NULL, NULL, 'pull failed'),
            (7, 1, 'drifted', 2, ${now - 3}, ${now - 2}, ${now - 1}, 'image changed', NULL),
            (7, 2, 'withdrawn', NULL, NULL, NULL, NULL, NULL, NULL);
    `));
}

function readDeployments(db: Database.Database): unknown[] {
    return db.prepare('SELECT * FROM blueprint_deployments ORDER BY id').all();
}

/** Schema and rows of both tables, to compare a database before and after a failed upgrade. */
function readBlueprintState(db: Database.Database): unknown {
    return {
        schema: db.prepare(
            "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name LIKE 'blueprint%' ORDER BY name",
        ).all(),
        blueprints: db.prepare('SELECT * FROM blueprints ORDER BY id').all(),
        deployments: readDeployments(db),
    };
}

/** The columns a Blueprint had before the upgrade. */
function readLegacyBlueprintColumns(db: Database.Database, columns: string[]): unknown[] {
    return db.prepare(`SELECT ${columns.join(', ')} FROM blueprints ORDER BY id`).all();
}

/** Overwrite the root page of a table, so any read of its rows fails. */
function damageTable(dbPath: string, table: string): void {
    const { offset, pageSize } = withRawDb(dbPath, raw => {
        const { rootpage } = raw.prepare('SELECT rootpage FROM sqlite_master WHERE name = ?').get(table) as { rootpage: number };
        const size = raw.pragma('page_size', { simple: true }) as number;
        return { offset: (rootpage - 1) * size, pageSize: size };
    });
    const fd = fs.openSync(dbPath, 'r+');
    try {
        fs.writeSync(fd, Buffer.alloc(pageSize, 0xff), 0, pageSize, offset);
    } finally {
        fs.closeSync(fd);
    }
}

type RebuildHelper = { rebuildReferencedTable(table: string, rebuild: () => void): void };

function bootDatabaseService(scratchDir: string): DatabaseService {
    process.env.DATA_DIR = scratchDir;
    process.env.COMPOSE_DIR = path.join(scratchDir, 'compose');
    fs.mkdirSync(process.env.COMPOSE_DIR, { recursive: true });
    resetDatabaseSingleton();
    return DatabaseService.getInstance();
}

describe('blueprint content binding column migration', () => {
    let scratchDir: string | null = null;

    afterEach(() => {
        vi.restoreAllMocks();
        resetDatabaseSingleton();
        if (scratchDir) {
            try {
                fs.rmSync(scratchDir, { recursive: true, force: true });
            } catch {
                // best-effort
            }
            scratchDir = null;
        }
    });

    it('migrates a pre-binding enabled blueprint to Inline and keeps its deployment', () => {
        scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sencho-bp-binding-mig-'));
        const now = Date.now();
        const colNamesBefore = seedLegacyPreBindingSchema(path.join(scratchDir, 'sencho.db'), now);
        expect(colNamesBefore).not.toContain('content_origin');
        expect(colNamesBefore).not.toContain('application_id');

        const db = bootDatabaseService(scratchDir);
        const cols = blueprintColumnNames(db.getDb());
        expect(cols).toContain('content_origin');
        expect(cols).toContain('application_id');

        const raw = db.getDb().prepare(
            'SELECT content_origin, application_id, compose_content, approval_status FROM blueprints WHERE name = ?',
        ).get(LEGACY_BLUEPRINT) as {
            content_origin: string;
            application_id: string | null;
            compose_content: string;
            approval_status: string;
        };
        expect(raw).toEqual({
            content_origin: 'inline',
            application_id: null,
            compose_content: 'services:\n  app:\n    image: nginx\n',
            approval_status: 'pending',
        });

        const row = db.getBlueprintByName(LEGACY_BLUEPRINT);
        expect(row).toMatchObject({
            id: 1,
            content_origin: 'inline',
            application_id: null,
        });
        expect(db.listDeployments(1).some(d => d.node_id === 1 && d.status === 'active')).toBe(true);

        expect(() => db.getDb().prepare(
            "UPDATE blueprints SET content_origin = 'git' WHERE id = 1",
        ).run()).toThrow(/CHECK/);

        resetDatabaseSingleton();
        process.env.DATA_DIR = scratchDir;
        const db2 = DatabaseService.getInstance();
        expect(blueprintColumnNames(db2.getDb()).filter(name => name === 'content_origin')).toHaveLength(1);
        expect(db2.getBlueprintByName(LEGACY_BLUEPRINT)).toMatchObject({
            content_origin: 'inline',
            application_id: null,
        });
        expect(db2.listDeployments(1)).toHaveLength(1);
    });

    function seedLegacyDatabase(): string {
        scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sencho-bp-binding-mig-'));
        const dbPath = path.join(scratchDir, 'sencho.db');
        const now = Date.now();
        seedLegacyPreBindingSchema(dbPath, now);
        seedMoreDeployments(dbPath, now);
        return dbPath;
    }

    it('keeps every deployment row and Blueprint value unchanged through the upgrade', () => {
        const dbPath = seedLegacyDatabase();
        const { before, columns, blueprints } = withRawDb(dbPath, raw => {
            const legacyColumns = blueprintColumnNames(raw);
            return {
                before: readDeployments(raw),
                columns: legacyColumns,
                blueprints: readLegacyBlueprintColumns(raw, legacyColumns),
            };
        });
        expect(before).toHaveLength(4);
        expect(blueprints[1]).toMatchObject({ enabled: 0, revision: 3, pinned_node_id: 2, approval_status: 'approved' });

        const db = bootDatabaseService(scratchDir!).getDb();
        expect(readDeployments(db)).toEqual(before);
        expect(readLegacyBlueprintColumns(db, columns)).toEqual(blueprints);

        // The upgraded database still enforces the relationship.
        expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
        expect(db.pragma('foreign_key_check')).toEqual([]);
        db.prepare('DELETE FROM blueprints WHERE id = 7').run();
        expect(readDeployments(db)).toEqual(before.slice(0, 2));
    });

    it('starts and upgrades when a deployment already points at a missing blueprint', () => {
        const dbPath = seedLegacyDatabase();
        const before = withRawDb(dbPath, raw => {
            raw.pragma('foreign_keys = OFF');
            raw.exec("INSERT INTO blueprint_deployments (blueprint_id, node_id, status) VALUES (99, 1, 'active')");
            return readDeployments(raw);
        });
        expect(before).toHaveLength(5);

        const db = bootDatabaseService(scratchDir!).getDb();
        expect(blueprintColumnNames(db)).toContain('content_origin');
        expect(readDeployments(db)).toEqual(before);
    });

    it('leaves the database as it was when the rebuild fails, and upgrades on the next start', () => {
        const dbPath = seedLegacyDatabase();
        // A table holding the index name makes the last step of the rebuild
        // fail, after the old table was dropped and the new one renamed.
        const before = withRawDb(dbPath, raw => {
            raw.exec('CREATE TABLE idx_blueprints_active_application (x)');
            return readBlueprintState(raw);
        });
        const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        expect(() => bootDatabaseService(scratchDir!)).toThrow(/idx_blueprints_active_application/);
        expect(logged).toHaveBeenCalledWith(
            expect.stringMatching(/Upgrading the %s table failed.*next start will try again/),
            'blueprints',
            expect.objectContaining({ message: expect.stringContaining('idx_blueprints_active_application') }),
        );
        withRawDb(dbPath, raw => {
            expect(readBlueprintState(raw)).toEqual(before);
            raw.exec('DROP TABLE idx_blueprints_active_application');
        });

        const db = bootDatabaseService(scratchDir!).getDb();
        expect(blueprintColumnNames(db)).toContain('content_origin');
        expect(readDeployments(db)).toHaveLength(4);
    });

    it('rolls back when the rebuild would leave a deployment without its blueprint', () => {
        const dbPath = seedLegacyDatabase();
        // A child table this version does not know about must be checked too.
        const before = withRawDb(dbPath, raw => {
            raw.exec(`
                CREATE TABLE later_child (blueprint_id INTEGER REFERENCES Blueprints(id) ON DELETE CASCADE);
                INSERT INTO later_child VALUES (7);
            `);
            return readBlueprintState(raw);
        });
        const proto = DatabaseService.prototype as unknown as {
            db: Database.Database;
            ensureBlueprintsApplicationIndex(): void;
        };
        const loseBlueprint = vi.spyOn(proto, 'ensureBlueprintsApplicationIndex')
            .mockImplementation(function (this: typeof proto) {
                if (this.db.inTransaction) this.db.exec('DELETE FROM blueprints WHERE id = 7');
            });
        expect(() => bootDatabaseService(scratchDir!)).toThrow(
            /Rebuilding blueprints would leave rows without their parent in: (blueprint_deployments, later_child|later_child, blueprint_deployments)$/,
        );
        expect(withRawDb(dbPath, readBlueprintState)).toEqual(before);

        loseBlueprint.mockRestore();
        const db = bootDatabaseService(scratchDir!).getDb();
        expect(readDeployments(db)).toHaveLength(4);
    });

    it('starts and upgrades when an unrelated table is damaged', () => {
        const dbPath = seedLegacyDatabase();
        withRawDb(dbPath, raw => raw.exec(`
            CREATE TABLE fleet_snapshots (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                description TEXT NOT NULL DEFAULT '',
                created_by TEXT NOT NULL,
                node_count INTEGER NOT NULL,
                stack_count INTEGER NOT NULL,
                skipped_nodes TEXT NOT NULL DEFAULT '[]',
                created_at INTEGER NOT NULL
            );
            CREATE TABLE fleet_snapshot_files (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                snapshot_id INTEGER NOT NULL,
                node_id INTEGER NOT NULL,
                node_name TEXT NOT NULL,
                stack_name TEXT NOT NULL,
                filename TEXT NOT NULL,
                content TEXT NOT NULL,
                FOREIGN KEY(snapshot_id) REFERENCES fleet_snapshots(id) ON DELETE CASCADE
            );
            CREATE INDEX idx_snapshot_files_snapshot ON fleet_snapshot_files(snapshot_id);
            CREATE INDEX idx_snapshot_files_node_stack ON fleet_snapshot_files(node_id, stack_name);
        `));
        const before = withRawDb(dbPath, readDeployments);
        damageTable(dbPath, 'fleet_snapshot_files');
        // The recovery tables have their own check, which reports the damage and carries on.
        vi.spyOn(console, 'error').mockImplementation(() => undefined);

        const db = bootDatabaseService(scratchDir!).getDb();
        expect(() => db.pragma('foreign_key_check')).toThrow(/malformed/);
        expect(blueprintColumnNames(db)).toContain('content_origin');
        expect(readDeployments(db)).toEqual(before);
    });

    it('refuses to rebuild inside an open transaction, where foreign keys cannot be switched off', () => {
        seedLegacyDatabase();
        const service = bootDatabaseService(scratchDir!);
        const helper = service as unknown as RebuildHelper;
        const rebuild = vi.fn();
        vi.spyOn(console, 'error').mockImplementation(() => undefined);

        expect(() => service.getDb().transaction(() => helper.rebuildReferencedTable('blueprints', rebuild))())
            .toThrow(/could not be switched off/);
        expect(rebuild).not.toHaveBeenCalled();
        expect(readDeployments(service.getDb())).toHaveLength(4);
    });

    it('waits for another writer instead of failing', async () => {
        const dbPath = seedLegacyDatabase();
        const service = bootDatabaseService(scratchDir!);
        const helper = service as unknown as RebuildHelper;
        const writer = new Worker(`
            const { parentPort, workerData } = require('worker_threads');
            const db = new (require(workerData.driver))(workerData.dbPath);
            db.exec('BEGIN IMMEDIATE');
            parentPort.postMessage('locked');
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
            db.exec('COMMIT');
            db.close();
        `, { eval: true, workerData: { driver: require.resolve('better-sqlite3'), dbPath } });
        const exited = once(writer, 'exit');
        await once(writer, 'message');

        helper.rebuildReferencedTable('blueprints', () => {
            service.getDb().exec("UPDATE blueprints SET description = 'after the wait' WHERE id = 7");
        });
        expect(service.getBlueprintByName('legacy-other')?.description).toBe('after the wait');
        await exited;
    });
});
