import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';

// tests/setup.ts mocks fs (which also covers node:fs), so take the real one for the temp folder
const { mkdirSync, mkdtempSync, rmSync, existsSync } = await vi.importActual<typeof import('node:fs')>('node:fs');
const { default: Database } = await import('../../src/helpers/database.js');

const TEST_DB_FILE = 'test-pterodactyl.db';
const SERVER = {
    userId: 'user123',
    serverName: 'Test Server',
    serverUrl: 'https://panel.example.com',
    apiKey: 'test-api-key',
};
// SERVER.apiKey as stored before the switch to openSqliteDatabase, encrypted with the key set in beforeEach
const STORED_API_KEY = '8096a4d19bae4edce9ee4677f66878e2:a556f108914d3ef6155ca5072fc28841:7af39c619bda43bd32ddddbe';

let tempDir: string;
let db: InstanceType<typeof Database>;

describe('Database class', () => {
    beforeEach(() => {
        process.env.ENCRYPTION_KEY = 'a'.repeat(64);
        tempDir = mkdtempSync(path.join(tmpdir(), 'ptero-db-'));
        mkdirSync(path.join(tempDir, 'data'));
        vi.spyOn(process, 'cwd').mockReturnValue(tempDir);
        db = new Database(TEST_DB_FILE);
    });

    afterEach(() => {
        db.close();
        vi.restoreAllMocks();
        rmSync(tempDir, { recursive: true, force: true });
    });

    describe('constructor', () => {
        it('should create the database file under the data folder of the working directory', () => {
            expect(existsSync(path.join(tempDir, 'data', TEST_DB_FILE))).toBe(true);
        });

        it('should create the pterodactyl_servers table', () => {
            const table = readRaw('SELECT name FROM sqlite_master WHERE type = ? AND name = ?', [
                'table',
                'pterodactyl_servers',
            ]);

            expect(table).toEqual([{ name: 'pterodactyl_servers' }]);
        });

        it('should keep existing rows when reopening the same file', () => {
            db.addServer(SERVER);
            db.close();

            db = new Database(TEST_DB_FILE);

            expect(db.getServersByUserId(SERVER.userId)).toHaveLength(1);
        });

        it('should read servers and decrypt API keys stored by an earlier release', () => {
            const id = insertRaw({ ...SERVER, apiKey: STORED_API_KEY });
            db.close();

            db = new Database(TEST_DB_FILE);

            expect(db.getServerById(id)).toEqual({ id, ...SERVER, createdAt: expect.any(String) });
        });

        it('should create the data folder when it is missing', () => {
            const emptyDir = path.join(tempDir, 'empty');
            vi.mocked(process.cwd).mockReturnValue(emptyDir);

            new Database(TEST_DB_FILE).close();

            expect(existsSync(path.join(emptyDir, 'data', TEST_DB_FILE))).toBe(true);
        });

        it('should name the path and keep the original error when the file cannot be opened', () => {
            const folderPath = path.join(tempDir, 'data', 'folder.db');
            mkdirSync(folderPath);

            const error = captureError(() => new Database('folder.db'));

            expect(error.message).toContain(folderPath);
            expect(error.cause).toMatchObject({ code: 'ERR_SQLITE_ERROR' });
        });
    });

    describe('when another program holds the lock', () => {
        it('should wait for the lock to be released', async () => {
            const lock = await holdLock(300);

            const id = db.addServer(SERVER);

            await lock.released;
            expect(db.getServerById(id)).toMatchObject(SERVER);
        });
    });

    describe('addServer', () => {
        it('should insert the server and return its new id', () => {
            const id = db.addServer(SERVER);

            expect(id).toBe(1);
            expect(db.getServerById(id)).toMatchObject({ id, ...SERVER });
        });

        it('should store the API key encrypted rather than in plain text', () => {
            const id = db.addServer(SERVER);

            const [row] = readRaw('SELECT apiKey FROM pterodactyl_servers WHERE id = ?', [id]);

            expect(row.apiKey).not.toBe(SERVER.apiKey);
            expect(String(row.apiKey).split(':')).toHaveLength(3);
        });

        it('should return increasing ids for each new server', () => {
            const first = db.addServer(SERVER);
            const second = db.addServer({ ...SERVER, serverName: 'Second', serverUrl: 'https://two.example.com' });

            expect(second).toBe(first + 1);
        });

        it('should throw when the user already has a server with the same name', () => {
            db.addServer(SERVER);

            expect(() => db.addServer({ ...SERVER, serverUrl: 'https://other.example.com' })).toThrow(
                'This server is already registered for this user.'
            );
        });

        it('should throw when the user already has a server with the same URL', () => {
            db.addServer(SERVER);

            expect(() => db.addServer({ ...SERVER, serverName: 'Other Name' })).toThrow(
                'This server is already registered for this user.'
            );
        });

        it('should allow a different user to register the same name and URL', () => {
            db.addServer(SERVER);

            expect(() => db.addServer({ ...SERVER, userId: 'user456' })).not.toThrow();
        });
    });

    describe('getServerById', () => {
        it('should return the server with its API key decrypted', () => {
            const id = db.addServer(SERVER);

            expect(db.getServerById(id)).toEqual({ id, ...SERVER, createdAt: expect.any(String) });
        });

        it('should return undefined when no server has that id', () => {
            expect(db.getServerById(999)).toBeUndefined();
        });
    });

    describe('getServersByUserId', () => {
        it('should return every server for the user without its API key, even if a key cannot be decrypted', () => {
            const { userId, serverName, serverUrl } = SERVER;
            const id = db.addServer(SERVER);
            const broken = { userId, serverName: 'Broken', serverUrl: 'https://broken.example.com' };
            const brokenId = insertRaw({ ...broken, apiKey: 'bad' });

            expect(db.getServersByUserId(userId)).toEqual([
                { id, userId, serverName, serverUrl },
                { id: brokenId, ...broken },
            ]);
        });

        it('should not return servers that belong to other users', () => {
            db.addServer(SERVER);
            db.addServer({ ...SERVER, userId: 'user456' });

            const servers = db.getServersByUserId(SERVER.userId);

            expect(servers).toHaveLength(1);
            expect(servers[0].userId).toBe(SERVER.userId);
        });

        it('should return an empty array when the user has no servers', () => {
            expect(db.getServersByUserId('user999')).toEqual([]);
        });
    });

    describe('getServerByName', () => {
        it("should return the user's server with that name and its API key decrypted", () => {
            const id = db.addServer(SERVER);

            expect(db.getServerByName(SERVER.userId, SERVER.serverName)).toEqual({
                id,
                ...SERVER,
                createdAt: expect.any(String),
            });
        });

        it('should return undefined when the user has no server with that name', () => {
            db.addServer(SERVER);

            expect(db.getServerByName(SERVER.userId, 'Missing')).toBeUndefined();
        });

        it("should not return another user's server with the same name", () => {
            db.addServer({ ...SERVER, userId: 'user456' });

            expect(db.getServerByName(SERVER.userId, SERVER.serverName)).toBeUndefined();
        });

        it("should not decrypt the user's other API keys", () => {
            db.addServer(SERVER);
            insertRaw({ ...SERVER, serverName: 'Broken', serverUrl: 'https://broken.example.com', apiKey: 'bad' });

            expect(db.getServerByName(SERVER.userId, SERVER.serverName)?.apiKey).toBe(SERVER.apiKey);
        });
    });

    describe('updateServer', () => {
        beforeEach(() => {
            db.addServer(SERVER);
        });

        it('should update the server URL', () => {
            db.updateServer(SERVER.userId, SERVER.serverName, { serverUrl: 'https://new.example.com' });

            const server = db.getServerByName(SERVER.userId, SERVER.serverName)!;
            expect(server.serverUrl).toBe('https://new.example.com');
            expect(server.apiKey).toBe(SERVER.apiKey);
        });

        it('should update the API key and keep it encrypted', () => {
            db.updateServer(SERVER.userId, SERVER.serverName, { apiKey: 'new-api-key' });

            const server = db.getServerByName(SERVER.userId, SERVER.serverName)!;
            const [row] = readRaw('SELECT apiKey FROM pterodactyl_servers WHERE id = ?', [server.id]);
            expect(server.apiKey).toBe('new-api-key');
            expect(row.apiKey).not.toBe('new-api-key');
        });

        it('should update both the URL and the API key', () => {
            db.updateServer(SERVER.userId, SERVER.serverName, {
                serverUrl: 'https://new.example.com',
                apiKey: 'new-api-key',
            });

            const server = db.getServerByName(SERVER.userId, SERVER.serverName)!;
            expect(server).toMatchObject({ serverUrl: 'https://new.example.com', apiKey: 'new-api-key' });
        });

        it("should not change another user's server with the same name", () => {
            db.addServer({ ...SERVER, userId: 'user456' });

            db.updateServer(SERVER.userId, SERVER.serverName, { serverUrl: 'https://new.example.com' });

            expect(db.getServersByUserId('user456')[0].serverUrl).toBe(SERVER.serverUrl);
        });

        it('should throw when the user has no server with that name', () => {
            expect(() => db.updateServer(SERVER.userId, 'Missing', { serverUrl: 'https://new.example.com' })).toThrow(
                'Server "Missing" not found for this user.'
            );
        });

        it('should throw when no fields are given', () => {
            expect(() => db.updateServer(SERVER.userId, SERVER.serverName, {})).toThrow(
                'No fields to update. Please provide at least one field (server_url or api_key).'
            );
        });
    });

    describe('deleteServer', () => {
        it('should remove the named server for the user', () => {
            db.addServer(SERVER);

            db.deleteServer(SERVER.userId, SERVER.serverName);

            expect(db.getServersByUserId(SERVER.userId)).toEqual([]);
        });

        it("should leave another user's server with the same name in place", () => {
            db.addServer(SERVER);
            db.addServer({ ...SERVER, userId: 'user456' });

            db.deleteServer(SERVER.userId, SERVER.serverName);

            expect(db.getServersByUserId('user456')).toHaveLength(1);
        });

        it('should do nothing when the server does not exist', () => {
            db.addServer(SERVER);

            expect(() => db.deleteServer('user999', 'NonExistent Server')).not.toThrow();
            expect(db.getServersByUserId(SERVER.userId)).toHaveLength(1);
        });
    });

    describe('close', () => {
        it('should close the connection so further queries fail', () => {
            db.close();

            expect(() => db.getServersByUserId(SERVER.userId)).toThrow();

            db = new Database(TEST_DB_FILE);
        });
    });

    describe('decryption error handling', () => {
        it.each([
            ['two parts', 'invalid:format'],
            ['one part', 'onlyonepart'],
            ['four parts', 'part1:part2:part3:part4'],
        ])('should throw for ciphertext with %s', (_label, apiKey) => {
            const id = insertRaw({ ...SERVER, apiKey });

            expect(() => db.getServerById(id)).toThrow('Invalid ciphertext format');
        });
    });
});

function openRaw(): DatabaseSync {
    return new DatabaseSync(path.join(tempDir, 'data', TEST_DB_FILE));
}

function readRaw(sql: string, params: (string | number)[]): Record<string, unknown>[] {
    const raw = openRaw();
    try {
        return raw
            .prepare(sql)
            .all(...params)
            .map((row) => ({ ...row }));
    } finally {
        raw.close();
    }
}

function insertRaw(server: typeof SERVER): number {
    const raw = openRaw();
    try {
        const result = raw
            .prepare('INSERT INTO pterodactyl_servers (userId, serverName, serverUrl, apiKey) VALUES (?, ?, ?, ?)')
            .run(server.userId, server.serverName, server.serverUrl, server.apiKey);
        return Number(result.lastInsertRowid);
    } finally {
        raw.close();
    }
}

function captureError(action: () => unknown): Error {
    try {
        action();
    } catch (error) {
        return error as Error;
    }
    throw new Error('Expected the action to throw');
}

/** Locks the test database from a worker thread, because waiting for the lock blocks this one. */
async function holdLock(durationMs: number): Promise<{ released: Promise<unknown> }> {
    const worker = new Worker(
        `
            const { parentPort, workerData } = require('node:worker_threads');
            const { DatabaseSync } = require('node:sqlite');
            const database = new DatabaseSync(workerData.dbPath);
            database.exec('BEGIN EXCLUSIVE');
            parentPort.postMessage('locked');
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, workerData.durationMs);
            database.exec('COMMIT');
            database.close();
        `,
        { eval: true, workerData: { dbPath: path.join(tempDir, 'data', TEST_DB_FILE), durationMs } }
    );
    const released = once(worker, 'exit');
    await once(worker, 'message');
    return { released };
}
