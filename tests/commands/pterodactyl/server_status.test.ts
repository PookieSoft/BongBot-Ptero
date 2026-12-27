import { vi } from 'vitest';
import { createMockInteraction } from '../../utils/command_test_utils.js';
import { FakeSocket } from '../../mocks/fake_socket.js';

// Set allowed hosts for SSRF bypass
process.env.PTERODACTYL_ALLOWED_HOSTS = 'panel.example.com';

import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { Message } from 'discord.js';

const testServerUrl = 'https://panel.example.com';
const testApiKey = 'test-api-key';

const LOST_MESSAGE =
    '⚠️ Stopped watching because a server can no longer be read. Run `/pterodactyl manage` to check again.';

const mockLogger = {
    info: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
} as any;

const handlers = [
    http.get(`${testServerUrl}/api/client`, () => {
        return HttpResponse.json({
            data: [
                {
                    attributes: {
                        identifier: 'server-123',
                        name: 'Test Server 1',
                        description: 'Test description',
                    },
                },
            ],
        });
    }),
    http.get(`${testServerUrl}/api/client/servers/:identifier/resources`, () => {
        return HttpResponse.json({
            attributes: {
                current_state: 'running',
                resources: {
                    memory_bytes: 1073741824,
                    cpu_absolute: 50.5,
                    disk_bytes: 2147483648,
                    uptime: 3600000,
                },
            },
        });
    }),
    http.post(`${testServerUrl}/api/client/servers/:identifier/power`, () => {
        return HttpResponse.json({ success: true });
    }),
];

const server = setupServer(...handlers);

// Mock Database
const mockGetServersByUserId = vi.fn();
const mockGetServerById = vi.fn();
const mockDbClose = vi.fn();

const mockDb = {
    getServersByUserId: mockGetServersByUserId,
    getServerById: mockGetServerById,
    close: mockDbClose,
    addServer: vi.fn(),
};

// Mock @pookiesoft/bongbot-core
const mockBuildError = vi.fn<() => Promise<any>>();

// Mirrors Core's HttpError, which Caller throws for a non-2xx response
const { MockHttpError } = vi.hoisted(() => ({
    MockHttpError: class extends Error {
        constructor(
            readonly status: number,
            message: string,
            readonly retryAfterSeconds?: number
        ) {
            super(message);
        }
    },
}));

vi.mock('@pookiesoft/bongbot-core', () => ({
    buildError: mockBuildError,
    HttpError: MockHttpError,
    Caller: class MockCaller {
        constructor(public allowedHosts: string[] = []) {}
        async validateServerSSRF(_url: string): Promise<void> {}
        async get(baseUrl: string, path: string, _?: null, headers?: Record<string, string>): Promise<any> {
            const response = await fetch(`${baseUrl}${path}`, { headers });
            if (!response.ok) throw new MockHttpError(response.status, 'Network response was not ok');
            return response.json();
        }
        async post(baseUrl: string, path: string, headers?: Record<string, string>, body?: any): Promise<any> {
            const response = await fetch(`${baseUrl}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
            if (!response.ok) throw new MockHttpError(response.status, 'Network response was not ok');
            return response.json();
        }
        async openWebSocket(..._args: Parameters<Caller['openWebSocket']>): Promise<WebSocket> {
            throw new Error('Could not open the websocket.');
        }
    },
}));

// Import after mocking and MSW setup
const { default: ServerStatus } = await import('../../../src/commands/pterodactyl/server_status.js');
const { StateManager } = await import('../../../src/commands/pterodactyl/shared/state_manager.js');
const { Caller } = await import('@pookiesoft/bongbot-core');

// Create instance with mock dependencies
const caller = new Caller();
let serverStatusExecute: ServerStatus['execute'];
let setupCollector: (interaction: any, message: any) => Promise<void>;
let openPanels: Set<() => Promise<void>>;

// MSW 3 resolves requests on real macrotasks, so one timer advance can finish before a
// request does. Keep advancing, giving real I/O a turn each time, until the action settles.
async function finishAction(action: Promise<void>): Promise<void> {
    let settled = false;
    const tracked = action.finally(() => {
        settled = true;
    });
    while (!settled) {
        await new Promise((resolve) => setImmediate(resolve));
        await vi.advanceTimersByTimeAsync(500);
    }
    await tracked;
}

// Consume observations once per resource request, independently of MSW's resolver lifecycle.
function serveObservations(observations: { state: string | null; uptime?: number; httpStatus?: number }[]) {
    let index = 0;
    const originalGet = caller.get.bind(caller);
    return vi.spyOn(caller, 'get').mockImplementation(async (...args: Parameters<Caller['get']>) => {
        if (!args[1].endsWith('/resources')) return originalGet(...args);
        const observation = observations[Math.min(index++, observations.length - 1)];
        if (observation.httpStatus) throw new MockHttpError(observation.httpStatus, 'Network response was not ok');
        if (observation.state === null) throw new Error('Panel unavailable');
        return {
            attributes: {
                current_state: observation.state,
                resources: {
                    memory_bytes: 0,
                    cpu_absolute: 0,
                    disk_bytes: 0,
                    uptime: observation.uptime ?? 0,
                },
            },
        };
    });
}

// Serves several servers, choosing each state from the server's name and how many times it has been read.
function serveServers(names: string[], stateOf: (name: string, read: number) => string) {
    const reads: { name: string; at: number }[] = [];
    vi.spyOn(caller, 'post').mockResolvedValue(null);
    vi.spyOn(caller, 'get').mockImplementation(async (_url, path) => {
        if (path === '/api/client') {
            return { data: names.map((name) => ({ attributes: { identifier: name, name, description: '' } })) };
        }
        const name = path!.split('/')[4];
        if (path!.endsWith('/websocket')) throw new MockHttpError(403, 'Network response was not ok');
        reads.push({ name, at: Date.now() });
        const current_state = stateOf(name, reads.filter((read) => read.name === name).length);
        return {
            attributes: {
                current_state,
                resources: { memory_bytes: 0, cpu_absolute: 0, disk_bytes: 0, uptime: 1000 },
            },
        };
    });
    return reads;
}

// Call after serveServers. Every server gets a socket, which follow can use to send stats.
function serveSockets(follow: (name: string, sendState: (state: string) => void, socket: FakeSocket) => void) {
    const get = vi.mocked(caller.get).getMockImplementation()!;
    vi.mocked(caller.get).mockImplementation(async (...args) => {
        const [name, resource] = args[1]!.split('/').slice(4);
        return resource === 'websocket' ? { data: { token: 'token', socket: name } } : get(...args);
    });
    vi.spyOn(caller, 'openWebSocket').mockImplementation(async (name) => {
        const socket = new FakeSocket();
        const usage = { memory_bytes: 0, cpu_absolute: 0, disk_bytes: 0, uptime: 1000 };
        follow(name, (state) => socket.receiveStats({ ...usage, state }), socket);
        return socket as unknown as WebSocket;
    });
}

describe('server_status command', () => {
    let mockInteraction: any;

    beforeAll(() => {
        server.listen({ onUnhandledFrame: 'bypass' });
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    });

    afterAll(() => {
        server.close();
        vi.useRealTimers();
    });

    afterEach(() => {
        server.resetHandlers(...handlers);
        vi.clearAllTimers();
        vi.restoreAllMocks();
    });

    beforeEach(() => {
        vi.clearAllMocks();

        openPanels = new Set();
        // One manager per test, so no test inherits another's servers.
        const instance = new ServerStatus(mockDb as any, caller as any, mockLogger, new StateManager());
        serverStatusExecute = instance.execute.bind(instance);
        setupCollector = (interaction, message) => instance.setupCollector(interaction, message, openPanels);

        vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.spyOn(console, 'log').mockImplementation(() => {});

        const baseInteraction = createMockInteraction({
            commandName: 'server_status',
        });

        mockInteraction = {
            ...baseInteraction,
            editReply: vi.fn<() => Promise<any>>().mockResolvedValue(undefined),
            user: {
                ...baseInteraction.user,
                id: 'test-user-123',
            },
            options: {
                getString: vi.fn((_key: string) => null),
            },
        };

        mockGetServersByUserId.mockReturnValue([
            {
                id: 1,
                userId: 'test-user-123',
                serverName: 'My Server',
                serverUrl: testServerUrl,
            },
        ]);

        mockGetServerById.mockReturnValue({
            id: 1,
            userId: 'test-user-123',
            serverName: 'My Server',
            serverUrl: testServerUrl,
            apiKey: testApiKey,
        });

        mockBuildError.mockResolvedValue({
            embeds: [],
            files: [],
            flags: 64,
            isError: true,
        });
    });

    // A panel attaches its servers when built, so collector tests open one first.
    async function openPanel(message: any): Promise<void> {
        await serverStatusExecute(mockInteraction);
        await setupCollector(mockInteraction, message);
    }

    describe('command methods', () => {
        it('should have a setupCollector method', () => {
            expect(setupCollector).toBeInstanceOf(Function);
        });
    });

    describe('execute method - single server users', () => {
        it('decrypts the API key of the chosen server only', async () => {
            mockGetServersByUserId.mockReturnValue([
                { id: 1, serverName: 'Other Server', serverUrl: testServerUrl },
                { id: 2, serverName: 'My Server', serverUrl: testServerUrl },
            ]);
            mockInteraction.options.getString.mockReturnValue('My Server');
            const get = vi.spyOn(caller, 'get');

            await serverStatusExecute(mockInteraction);

            expect(mockGetServerById.mock.calls).toEqual([[2]]);
            const headers = expect.objectContaining({ Authorization: `Bearer ${testApiKey}` });
            expect(get).toHaveBeenCalledWith(testServerUrl, '/api/client', null, headers);
        });

        it('should return error if user has no registered servers', async () => {
            mockGetServersByUserId.mockReturnValue([]);

            await serverStatusExecute(mockInteraction);

            expect(mockGetServersByUserId).toHaveBeenCalledWith('test-user-123');
            expect(mockBuildError).toHaveBeenCalledWith(
                mockInteraction,
                expect.objectContaining({
                    message: expect.stringContaining('no registered servers'),
                })
            );
        });

        it('should return error if servers is null', async () => {
            mockGetServersByUserId.mockReturnValue(null);

            await serverStatusExecute(mockInteraction);

            expect(mockBuildError).toHaveBeenCalledWith(
                mockInteraction,
                expect.objectContaining({
                    message: expect.stringContaining('no registered servers'),
                })
            );
        });

        it('should fetch and display server status for single server user', async () => {
            const result: any = await serverStatusExecute(mockInteraction);

            expect(mockGetServersByUserId).toHaveBeenCalledWith('test-user-123');
            expect(result.embeds).toBeDefined();
            expect(result.embeds.length).toBe(1);

            const embed = result.embeds[0];
            expect(embed.data.title).toBe('🎮 Game Server Status');
            expect(embed.data.fields).toBeDefined();
            expect(embed.data.fields.length).toBeGreaterThan(0);
        });

        it('should include control components in response', async () => {
            const result: any = await serverStatusExecute(mockInteraction);

            expect(result.components).toBeDefined();
            expect(result.components.length).toBeGreaterThan(0);
        });
    });

    describe('execute method - multiple server users', () => {
        beforeEach(() => {
            mockGetServersByUserId.mockReturnValue([
                {
                    id: 1,
                    userId: 'test-user-123',
                    serverName: 'Server 1',
                    serverUrl: testServerUrl,
                },
                {
                    id: 2,
                    userId: 'test-user-123',
                    serverName: 'Server 2',
                    serverUrl: testServerUrl,
                },
            ]);
        });

        it('should require server_name parameter when user has multiple servers', async () => {
            mockInteraction.options.getString.mockReturnValue(null);

            await serverStatusExecute(mockInteraction);

            expect(mockBuildError).toHaveBeenCalledWith(
                mockInteraction,
                expect.objectContaining({
                    message: expect.stringMatching(/multiple.*servers/),
                })
            );
        });

        it('should work with server_name parameter', async () => {
            mockInteraction.options.getString.mockReturnValue('Server 1');

            const result: any = await serverStatusExecute(mockInteraction);

            expect(result.embeds).toBeDefined();
            expect(result.embeds[0].data.fields.length).toBeGreaterThan(0);
        });

        it('should return error for invalid server_name', async () => {
            mockInteraction.options.getString.mockReturnValue('Invalid Server');

            await serverStatusExecute(mockInteraction);

            expect(mockBuildError).toHaveBeenCalledWith(
                mockInteraction,
                expect.objectContaining({
                    message: expect.stringContaining('No server found'),
                })
            );
        });
    });

    describe('server state display', () => {
        it('should display running server with resource info', async () => {
            const result: any = await serverStatusExecute(mockInteraction);

            const fieldValue = result.embeds[0].data.fields[0].value;
            expect(fieldValue).toContain('running');
            expect(fieldValue).toContain('Memory');
            expect(fieldValue).toContain('CPU');
            expect(fieldValue).toContain('Uptime');
        });

        it('should display offline server without resource info', async () => {
            server.use(
                http.get(`${testServerUrl}/api/client/servers/:identifier/resources`, () => {
                    return HttpResponse.json({
                        attributes: {
                            current_state: 'offline',
                            resources: {
                                memory_bytes: 0,
                                cpu_absolute: 0,
                                disk_bytes: 0,
                                uptime: 0,
                            },
                        },
                    });
                })
            );

            const result: any = await serverStatusExecute(mockInteraction);

            const fieldValue = result.embeds[0].data.fields[0].value;
            expect(fieldValue).toContain('offline');
            expect(fieldValue).not.toContain('Memory');
        });

        it('should handle unknown server state', async () => {
            server.use(
                http.get(`${testServerUrl}/api/client/servers/:identifier/resources`, () => {
                    return HttpResponse.error();
                })
            );

            const result: any = await serverStatusExecute(mockInteraction);

            const fieldValue = result.embeds[0].data.fields[0].value;
            expect(fieldValue).toContain('unknown');
        });
    });

    describe('error handling', () => {
        it('should handle database error', async () => {
            mockGetServersByUserId.mockImplementation(() => {
                throw new Error('Database error');
            });

            await serverStatusExecute(mockInteraction);

            expect(mockBuildError).toHaveBeenCalled();
        });

        it('should handle network errors', async () => {
            server.use(
                http.get(`${testServerUrl}/api/client`, () => {
                    return HttpResponse.error();
                })
            );

            await serverStatusExecute(mockInteraction);

            expect(mockBuildError).toHaveBeenCalled();
        });

        it('should handle empty server list', async () => {
            server.use(
                http.get(`${testServerUrl}/api/client`, () => {
                    return HttpResponse.json({ data: [] });
                })
            );

            const result: any = await serverStatusExecute(mockInteraction);

            expect(result.embeds).toBeDefined();
            const fields = result.embeds[0].data.fields;
            expect(fields === undefined || fields.length === 0).toBe(true);
        });
    });

    describe('setupCollector method', () => {
        let mockMessage: any;
        let collectorCallbacks: any;

        beforeEach(() => {
            collectorCallbacks = {};
            mockMessage = {
                createMessageComponentCollector: vi.fn().mockReturnValue({
                    on: vi.fn((event: string, callback: any) => {
                        collectorCallbacks[event] = callback;
                    }),
                }),
                components: [
                    {
                        components: [
                            {
                                type: 2,
                                customId: 'server_control:1:server-123:stop',
                            },
                        ],
                    },
                ],
            };
        });

        function actionInteraction(action: string) {
            return {
                user: { id: 'test-user-123' },
                isStringSelectMenu: () => false,
                customId: `server_control:1:server-123:${action}`,
                deferUpdate: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
                followUp: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
                editReply: vi.fn<(options: any) => Promise<void>>().mockResolvedValue(undefined),
            };
        }

        function renderedStates(component: ReturnType<typeof actionInteraction>) {
            return component.editReply.mock.calls
                .map(([options]: any[]) => options)
                .filter((options: any) => options.embeds)
                .map((options: any) => ({
                    state: options.embeds[0].data.fields[0].value.match(/Status:\*\* (\w+)/)[1],
                    description: options.embeds[0].data.description,
                }));
        }

        it('renders each observed transition while a start is in progress', async () => {
            // The first reading builds the panel, the second re-baselines the target just
            // before the power command, and the rest are polled.
            serveObservations([
                { state: 'offline' },
                { state: 'offline' },
                { state: 'offline' },
                { state: 'starting' },
                { state: 'running', uptime: 1000 },
            ]);
            await openPanel(mockMessage);
            const component = actionInteraction('start');

            await finishAction(collectorCallbacks['collect'](component));

            const renders = renderedStates(component);
            expect(renders.map((render) => render.state)).toEqual(['offline', 'starting', 'running']);
            expect(renders.at(-1)?.description).toBe('✅ Action complete.');
        });

        it('rebuilds the panel when it is holding no servers for the action', async () => {
            // A collector set up without the panel that built it: the action has to fetch the
            // servers back before it can command anything.
            serveObservations([
                { state: 'offline' },
                { state: 'offline' },
                { state: 'starting' },
                { state: 'running', uptime: 1000 },
            ]);
            await setupCollector(mockInteraction, mockMessage);
            const component = actionInteraction('start');

            await finishAction(collectorCallbacks['collect'](component));

            const renders = renderedStates(component);
            expect(renders.map((render) => render.state)).toEqual(['offline', 'starting', 'running']);
            expect(renders.at(-1)?.description).toBe('✅ Action complete.');
        });

        it('completes a restart detected by the state leaving running', async () => {
            // Uptime climbs throughout, so only the observed transition proves the restart.
            serveObservations([
                { state: 'running', uptime: 500000 },
                { state: 'running', uptime: 500250 },
                { state: 'running', uptime: 500500 },
                { state: 'stopping', uptime: 501000 },
                { state: 'running', uptime: 502000 },
            ]);
            await openPanel(mockMessage);
            const component = actionInteraction('restart');

            await finishAction(collectorCallbacks['collect'](component));

            const renders = renderedStates(component);
            expect(renders.map((render) => render.state)).toEqual(['running', 'stopping', 'running']);
            expect(renders.at(-1)?.description).toBe('✅ Action complete.');
        });

        it('completes a restart detected by the uptime resetting', async () => {
            // The server went down and came back between polls, so the status never changes.
            serveObservations([
                { state: 'running', uptime: 500000 },
                { state: 'running', uptime: 500500 },
                { state: 'running', uptime: 1200 },
            ]);
            await openPanel(mockMessage);
            const component = actionInteraction('restart');

            await finishAction(collectorCallbacks['collect'](component));

            expect(renderedStates(component).at(-1)?.description).toBe('✅ Action complete.');
        });

        it('does not let a previous restart complete the next one', async () => {
            // The second restart re-baselines against the low uptime the first one left behind, so
            // the first restart's evidence cannot carry the second.
            serveObservations([
                { state: 'running', uptime: 500000 },
                { state: 'running', uptime: 500500 },
                { state: 'stopping', uptime: 0 },
                { state: 'running', uptime: 2000 },
                { state: 'running', uptime: 2500 },
                { state: 'running', uptime: 3000 },
                { state: 'stopping', uptime: 0 },
                { state: 'running', uptime: 1000 },
            ]);
            await openPanel(mockMessage);

            const first = actionInteraction('restart');
            await finishAction(collectorCallbacks['collect'](first));
            expect(renderedStates(first).at(-1)?.description).toBe('✅ Action complete.');

            const second = actionInteraction('restart');
            await finishAction(collectorCallbacks['collect'](second));

            const renders = renderedStates(second);
            expect(renders[0].description).toContain('Restarting');
            expect(renders.map((render) => render.state)).toEqual(['running', 'stopping', 'running']);
            expect(renders.at(-1)?.description).toBe('✅ Action complete.');
        });

        it('stops watching after the deadline when no restart can be confirmed', async () => {
            serveObservations([
                { state: 'running', uptime: 500000 },
                { state: 'running', uptime: 500500 },
            ]);
            await openPanel(mockMessage);
            const component = actionInteraction('restart');

            await finishAction(collectorCallbacks['collect'](component));

            expect(renderedStates(component).at(-1)?.description).toContain('Stopped watching after 60 seconds');
            expect(vi.getTimerCount()).toBe(0);
        });

        it('re-enables controls only once the action is finished', async () => {
            serveObservations([
                { state: 'offline' },
                { state: 'offline' },
                { state: 'starting' },
                { state: 'running', uptime: 1000 },
            ]);
            await openPanel(mockMessage);
            const component = actionInteraction('start');

            await finishAction(collectorCallbacks['collect'](component));

            const updates = component.editReply.mock.calls
                .map(([options]: any[]) => options)
                .filter((options: any) => options.embeds);
            const disabledFlags = updates.map((options: any) =>
                options.components
                    .flatMap((row: any) => row.components)
                    .every((control: any) => control.data.disabled === true)
            );
            expect(disabledFlags.slice(0, -1).every(Boolean)).toBe(true);
            expect(disabledFlags.at(-1)).toBe(false);
        });

        it('restores the live status when an action fails part way through', async () => {
            await openPanel(mockMessage);
            mockGetServerById.mockImplementationOnce(() => {
                throw new Error('Database unavailable');
            });
            const component = actionInteraction('start');

            await finishAction(collectorCallbacks['collect'](component));

            expect(component.followUp).toHaveBeenCalledWith(
                expect.objectContaining({ content: '❌ An error occurred processing your request.' })
            );
            const recovery = component.editReply.mock.calls.at(-1)?.[0] as any;
            expect(recovery.embeds[0].data.description).toContain('Last updated');
            expect(
                recovery.components
                    .flatMap((row: any) => row.components)
                    .every((control: any) => control.data.disabled === true)
            ).toBe(false);
        });

        it('keeps polling through a failed resource read', async () => {
            serveObservations([
                { state: 'offline' },
                { state: 'offline' },
                { state: null },
                { state: 'running', uptime: 1000 },
            ]);
            await openPanel(mockMessage);
            const component = actionInteraction('start');

            await finishAction(collectorCallbacks['collect'](component));

            const renders = renderedStates(component);
            expect(renders.map((render) => render.state)).toEqual(['unknown', 'running']);
            expect(renders.at(-1)?.description).toBe('✅ Action complete.');
        });

        it.each([
            [401, 'The panel refused the API key.'],
            [404, 'The panel could not find this server.'],
        ])('stops watching at once when a read fails with %i', async (httpStatus, reason) => {
            const get = serveObservations([{ state: 'offline' }, { state: 'offline' }, { state: null, httpStatus }]);
            await openPanel(mockMessage);
            const component = actionInteraction('start');
            get.mockClear();

            await finishAction(collectorCallbacks['collect'](component));

            const panel = component.editReply.mock.calls.at(-1)?.[0].embeds[0].data;
            expect(panel.description).toBe(LOST_MESSAGE);
            expect(panel.fields[0].value).toContain(reason);
            // One read before the command and one after it
            expect(get.mock.calls.filter(([, path]) => path!.endsWith('/resources'))).toHaveLength(2);
        });

        it('keeps watching the other servers when one can no longer be read', async () => {
            const reads = serveServers(['gone', 'slow'], (name, read) => {
                if (name === 'gone' && read > 2) throw new MockHttpError(404, 'Network response was not ok');
                return name === 'slow' && read > 5 ? 'offline' : 'running';
            });
            await openPanel(mockMessage);
            const component = { ...actionInteraction('stop'), customId: 'server_control:1:all:stop' };

            await finishAction(collectorCallbacks['collect'](component));

            const panel = component.editReply.mock.calls.at(-1)?.[0].embeds[0].data;
            expect(panel.description).toBe(LOST_MESSAGE);
            expect(panel.fields[0].value).toContain('unknown');
            expect(panel.fields[1].value).toContain('offline');
            expect(reads.filter(({ name }) => name === 'slow')).toHaveLength(6);
        });

        it('reads several servers in turn, and stops reading each one once it finishes', async () => {
            // The first two reads of each server open the panel and take the baseline
            const reads = serveServers(['quick', 'slow'], (name, read) =>
                read > (name === 'quick' ? 2 : 5) ? 'offline' : 'running'
            );
            await openPanel(mockMessage);
            const component = { ...actionInteraction('stop'), customId: 'server_control:1:all:stop' };

            await finishAction(collectorCallbacks['collect'](component));

            const watched = reads.slice(4);
            expect(watched.map(({ name }) => name)).toEqual(['quick', 'slow', 'slow', 'slow', 'slow']);
            const gaps = watched.slice(1).map(({ at }, index) => at - watched[index].at);
            expect(gaps.every((gap) => gap >= 500)).toBe(true);
            const panels = component.editReply.mock.calls.map(([options]) => options).filter(({ embeds }) => embeds);
            const states = panels.map(({ embeds }) => embeds[0].data.fields.map((field: any) => field.value));
            expect(states[0]).toEqual([expect.stringContaining('offline'), expect.stringContaining('running')]);
            expect(panels.at(-1).embeds[0].data.description).toBe('✅ Action complete.');
        });

        it('sends requests in batches of five when many servers are read, commanded or followed', async () => {
            const names = Array.from({ length: 12 }, (_, index) => `server-${index}`);
            serveServers(names, (_name, read) => (read > 2 ? 'offline' : 'running'));
            const read = vi.mocked(caller.get).getMockImplementation()!;
            let active = 0;
            const peaks = { get: 0, post: 0 };
            const track = async (method: 'get' | 'post', send: () => Promise<any>) => {
                active++;
                peaks[method] = Math.max(peaks[method], active);
                await new Promise((resolve) => setImmediate(resolve));
                return send().finally(() => active--);
            };
            vi.mocked(caller.get).mockImplementation((...args) => track('get', () => read(...args)));
            const post = vi.spyOn(caller, 'post').mockImplementation(() => track('post', async () => null));
            await openPanel(mockMessage);
            const component = { ...actionInteraction('stop'), customId: 'server_control:1:all:stop' };

            await finishAction(collectorCallbacks['collect'](component));

            // Polling runs beside the websocket requests, one server at a time
            expect(peaks).toEqual({ get: 6, post: 5 });
            expect(post).toHaveBeenCalledTimes(12);
            expect(component.editReply.mock.calls.at(-1)?.[0].embeds[0].data.fields).toHaveLength(12);
        });

        it('shows what each websocket reports without polling those servers', async () => {
            const reads = serveServers(['quick', 'slow'], () => 'running');
            serveSockets((name, sendState) => {
                setTimeout(() => sendState('stopping'));
                setTimeout(() => sendState('offline'), name === 'quick' ? 2000 : 5000);
            });
            await openPanel(mockMessage);
            const component = { ...actionInteraction('stop'), customId: 'server_control:1:all:stop' };

            await finishAction(collectorCallbacks['collect'](component));

            const panels = component.editReply.mock.calls.map(([options]) => options).filter(({ embeds }) => embeds);
            const states = panels.map(({ embeds }) =>
                embeds[0].data.fields.map((field: any) => field.value.match(/Status:\*\* (\w+)/)[1])
            );
            expect(states.slice(-3)).toEqual([
                ['stopping', 'stopping'],
                ['offline', 'stopping'],
                ['offline', 'offline'],
            ]);
            // Two reads of each server open the panel and take the baseline, and one more starts the watch
            expect(reads.length).toBeLessThanOrEqual(5);
        });

        it('polls a server again when its websocket closes', async () => {
            const reads = serveServers(['dropped'], (_name, read) => (read > 3 ? 'offline' : 'running'));
            serveSockets((_name, sendState, socket) => {
                setTimeout(() => sendState('stopping'));
                setTimeout(() => socket.close(), 2000);
            });
            await openPanel(mockMessage);
            const component = { ...actionInteraction('stop'), customId: 'server_control:1:dropped:stop' };

            await finishAction(collectorCallbacks['collect'](component));

            expect(component.editReply.mock.calls.at(-1)?.[0].embeds[0].data.description).toBe('✅ Action complete.');
            expect(reads.at(-1)!.at - reads[0].at).toBeGreaterThanOrEqual(2000);
        });

        it('keeps the websocket reading when an older poll answers after it', async () => {
            serveServers(['busy'], (_name, read) => {
                // The first poll starts before the websocket connects
                if (read > 3) sendBusyState('offline');
                return 'running';
            });
            let sendBusyState = (_state: string) => {};
            serveSockets((_name, sendState) => (sendBusyState = sendState));
            await openPanel(mockMessage);
            const component = { ...actionInteraction('stop'), customId: 'server_control:1:busy:stop' };

            await finishAction(collectorCallbacks['collect'](component));

            expect(renderedStates(component).map(({ state }) => state)).toEqual(['running', 'offline']);
        });

        it('keeps showing websocket updates while the panel limits polling', async () => {
            serveServers(['limited', 'live'], (_name, read) => {
                if (read > 2) throw new MockHttpError(429, 'Network response was not ok', 30);
                return 'running';
            });
            const start = Date.now();
            serveSockets((name, sendState) => {
                setTimeout(() => sendState('offline'), name === 'live' ? 3000 : 20000);
            });
            await openPanel(mockMessage);
            const component = { ...actionInteraction('stop'), customId: 'server_control:1:all:stop' };

            await finishAction(collectorCallbacks['collect'](component));

            expect(component.editReply.mock.calls.at(-1)?.[0].embeds[0].data.description).toBe('✅ Action complete.');
            expect(Date.now() - start).toBeLessThan(22000);
        });

        it.each([
            ['the action completes', (sendState: (state: string) => void) => sendState('offline')],
            ['time runs out', () => {}],
            ['the panel closes', () => collectorCallbacks['end']()],
        ])('closes its websockets when %s', async (_label, finish) => {
            serveServers(['busy'], () => 'running');
            serveSockets((_name, sendState) => setTimeout(() => finish(sendState), 1000));
            await openPanel(mockMessage);
            const component = { ...actionInteraction('stop'), customId: 'server_control:1:busy:stop' };

            await finishAction(collectorCallbacks['collect'](component));

            const aborted = vi.mocked(caller.openWebSocket).mock.calls.map(([, , signal]) => signal!.aborted);
            expect(aborted).toEqual([true]);
        });

        it('waits as long as the panel asks before reading again', async () => {
            const reads = serveServers(['busy'], (_name, read) => {
                if (read === 3) throw new MockHttpError(429, 'Network response was not ok', 20);
                return read > 3 ? 'offline' : 'running';
            });
            await openPanel(mockMessage);
            const component = { ...actionInteraction('stop'), customId: 'server_control:1:busy:stop' };

            await finishAction(collectorCallbacks['collect'](component));

            expect(reads).toHaveLength(4);
            expect(reads[3].at - reads[2].at).toBeGreaterThanOrEqual(20000);
            expect(component.editReply.mock.calls.at(-1)?.[0].embeds[0].data.description).toBe('✅ Action complete.');
        });

        it('does not wait past the deadline when the panel asks for longer', async () => {
            const reads = serveServers(['busy'], (_name, read) => {
                if (read > 2) throw new MockHttpError(429, 'Network response was not ok', 300);
                return 'running';
            });
            await openPanel(mockMessage);
            const component = { ...actionInteraction('stop'), customId: 'server_control:1:busy:stop' };
            const start = Date.now();

            await finishAction(collectorCallbacks['collect'](component));

            const panel = component.editReply.mock.calls.at(-1)?.[0].embeds[0].data;
            expect(panel.description).toContain('Stopped watching after 60 seconds');
            expect(panel.fields[0].value).toContain('The panel is limiting requests.');
            expect(Date.now() - start).toBeLessThan(62000);
            expect(reads).toHaveLength(3);
        });

        it('sends a limited command again after the wait the panel asks for', async () => {
            serveServers(['busy'], (_name, read) => (read > 2 ? 'offline' : 'running'));
            const sentAt: number[] = [];
            vi.spyOn(caller, 'post').mockImplementation(async () => {
                sentAt.push(Date.now());
                if (sentAt.length === 1) throw new MockHttpError(429, 'Network response was not ok', 15);
            });
            await openPanel(mockMessage);
            const component = { ...actionInteraction('stop'), customId: 'server_control:1:busy:stop' };

            await finishAction(collectorCallbacks['collect'](component));

            expect(sentAt).toHaveLength(2);
            expect(sentAt[1] - sentAt[0]).toBeGreaterThanOrEqual(15000);
            expect(component.editReply.mock.calls.at(-1)?.[0].embeds[0].data.description).toBe('✅ Action complete.');
        });

        it.each([
            [
                'is too long',
                'busy',
                16,
                1,
                '❌ Failed to control server.\nThe panel is limiting requests. Try again in 16s.',
            ],
            [
                'does not help',
                'busy',
                2,
                2,
                '❌ Failed to control server.\nThe panel is limiting requests. Try again in 2s.',
            ],
            [
                'is too long for a bulk stop',
                'all',
                16,
                1,
                '⚠️ Failed to stop 1 server(s): busy\nThe panel is limiting requests. Try again in 16s.',
            ],
        ])('reports a limited command when the wait %s', async (_label, identifier, retryAfter, attempts, message) => {
            serveServers(['busy'], () => 'running');
            const post = vi
                .spyOn(caller, 'post')
                .mockRejectedValue(new MockHttpError(429, 'Network response was not ok', retryAfter));
            await openPanel(mockMessage);
            const component = { ...actionInteraction('stop'), customId: `server_control:1:${identifier}:stop` };

            await finishAction(collectorCallbacks['collect'](component));

            expect(post).toHaveBeenCalledTimes(attempts);
            expect(component.followUp).toHaveBeenLastCalledWith({ content: message, ephemeral: true });
        });

        it('leaves the controls usable without more requests when every command is limited', async () => {
            const reads = serveServers(['busy'], (_name, read) => {
                if (read > 2) throw new MockHttpError(429, 'Network response was not ok', 40);
                return 'running';
            });
            const limited = new MockHttpError(429, 'Network response was not ok', 40);
            vi.spyOn(caller, 'post').mockRejectedValue(limited);
            await openPanel(mockMessage);
            const component = { ...actionInteraction('stop'), customId: 'server_control:1:all:stop' };

            await finishAction(collectorCallbacks['collect'](component));

            expect(reads).toHaveLength(2);
            const panel = component.editReply.mock.calls.at(-1)?.[0];
            expect(panel.embeds[0].data.description).toContain('Try again in 40s.');
            const controls = panel.components.flatMap((row: any) => row.components);
            expect(controls.length).toBeGreaterThan(0);
            expect(controls.every((control: any) => control.data.disabled === false)).toBe(true);
        });

        it('should setup a collector with correct timeout', async () => {
            await openPanel(mockMessage);

            expect(mockMessage.createMessageComponentCollector).toHaveBeenCalledWith({
                time: 600000,
            });
        });

        it.each([
            ['a menu with no selected value', { isStringSelectMenu: () => true, values: [] }],
            ['a button with an unsupported action', { customId: 'server_control:1:server-123:kill' }],
        ])('should reject %s and leave the panel in place', async (_label, component) => {
            const post = vi.spyOn(caller, 'post');
            await openPanel(mockMessage);
            mockGetServerById.mockClear();
            const interaction = { ...actionInteraction('stop'), ...component };

            await finishAction(collectorCallbacks['collect'](interaction));

            expect(interaction.followUp.mock.calls).toEqual([
                [
                    {
                        content: '❌ That control is not valid. Run `/pterodactyl manage` to open a new panel.',
                        ephemeral: true,
                    },
                ],
            ]);
            expect(interaction.editReply).not.toHaveBeenCalled();
            expect(mockGetServerById).not.toHaveBeenCalled();
            expect(post).not.toHaveBeenCalled();
            expect(mockLogger.error).toHaveBeenCalledWith(
                expect.objectContaining({ message: expect.stringContaining('Invalid manage control') }),
                mockInteraction
            );
        });

        it('should reject interactions from different users', async () => {
            await openPanel(mockMessage);

            const mockComponentInteraction = {
                user: { id: 'different-user' },
                reply: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
            };

            await finishAction(collectorCallbacks['collect'](mockComponentInteraction));

            expect(mockComponentInteraction.reply).toHaveBeenCalledWith({
                content: '❌ You cannot control servers for another user.',
                ephemeral: true,
            });
        });

        it.each([
            ['start', 'server-123', '▶️ Starting server...'],
            ['restart', 'server-123', '🔄 Restarting server...'],
            ['stop', 'server-123', '⏹️ Stopping server...'],
            ['stop', 'all', '⏹️ Stopping all servers...'],
        ])('says on the panel that a %s of %s is in progress', async (action, identifier, text) => {
            serveObservations([{ state: 'starting' }]);
            await openPanel(mockMessage);
            const component = { ...actionInteraction(action), customId: `server_control:1:${identifier}:${action}` };

            await finishAction(collectorCallbacks['collect'](component));

            expect(renderedStates(component)[0].description).toBe(`${text} Status will update automatically.`);
        });

        it('should handle button interaction with stop action', async () => {
            serveObservations([{ state: 'running' }, { state: 'running' }, { state: 'offline' }]);
            await openPanel(mockMessage);

            const mockButtonInteraction = {
                user: { id: 'test-user-123' },
                isStringSelectMenu: () => false,
                customId: 'server_control:1:server-123:stop',
                deferUpdate: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
                followUp: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
                editReply: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
            };

            await finishAction(collectorCallbacks['collect'](mockButtonInteraction));

            expect(mockButtonInteraction.deferUpdate).toHaveBeenCalled();
            expect(mockButtonInteraction.followUp).toHaveBeenCalled();
            expect(renderedStates(mockButtonInteraction).at(-1)?.description).toBe('✅ Action complete.');
        });

        it('should handle select menu interaction with start action', async () => {
            await openPanel(mockMessage);

            const mockSelectInteraction = {
                user: { id: 'test-user-123' },
                isStringSelectMenu: () => true,
                values: ['1:server-123:start'],
                deferUpdate: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
                followUp: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
                editReply: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
            };

            await finishAction(collectorCallbacks['collect'](mockSelectInteraction));

            expect(mockSelectInteraction.deferUpdate).toHaveBeenCalled();
            expect(mockSelectInteraction.followUp).toHaveBeenCalledWith(
                expect.objectContaining({
                    content: expect.stringContaining('Starting'),
                })
            );
        });

        it('should handle restart action', async () => {
            serveObservations([
                { state: 'running', uptime: 1000 },
                { state: 'running', uptime: 1000 },
                { state: 'running', uptime: 100 },
            ]);
            await openPanel(mockMessage);

            const mockInteraction2 = {
                user: { id: 'test-user-123' },
                isStringSelectMenu: () => false,
                customId: 'server_control:1:server-123:restart',
                deferUpdate: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
                followUp: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
                editReply: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
            };

            await finishAction(collectorCallbacks['collect'](mockInteraction2));

            expect(renderedStates(mockInteraction2).at(-1)?.description).toBe('✅ Action complete.');
            expect(mockInteraction2.followUp).toHaveBeenCalledWith(
                expect.objectContaining({
                    content: expect.stringContaining('Restarting'),
                })
            );
        });

        it('should handle stop all action', async () => {
            serveObservations([{ state: 'running' }, { state: 'running' }, { state: 'offline' }]);
            await openPanel(mockMessage);

            const mockButtonInteraction = {
                user: { id: 'test-user-123' },
                isStringSelectMenu: () => false,
                customId: 'server_control:1:all:stop',
                deferUpdate: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
                followUp: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
                editReply: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
            };

            await finishAction(collectorCallbacks['collect'](mockButtonInteraction));

            expect(renderedStates(mockButtonInteraction).at(-1)?.description).toBe('✅ Action complete.');
            expect(mockButtonInteraction.followUp).toHaveBeenCalledWith(
                expect.objectContaining({
                    content: expect.stringContaining('Stopping all servers'),
                })
            );
        });

        it('should handle stop all with partial failures', async () => {
            server.use(
                http.get(`${testServerUrl}/api/client`, () => {
                    return HttpResponse.json({
                        data: [
                            { attributes: { identifier: 'server-1', name: 'Server 1', description: '' } },
                            { attributes: { identifier: 'server-2', name: 'Server 2', description: '' } },
                            { attributes: { identifier: 'server-3', name: 'Server 3', description: '' } },
                        ],
                    });
                })
            );

            server.use(
                http.post(`${testServerUrl}/api/client/servers/:identifier/power`, ({ params }) => {
                    if (params.identifier === 'server-2') {
                        return new HttpResponse(null, { status: 500 });
                    }
                    return HttpResponse.json({ success: true });
                })
            );

            serveObservations([
                ...Array.from({ length: 6 }, () => ({ state: 'running' })),
                { state: 'offline' },
                { state: 'running' },
                { state: 'offline' },
            ]);
            await openPanel(mockMessage);

            const mockButtonInteraction = {
                user: { id: 'test-user-123' },
                isStringSelectMenu: () => false,
                customId: 'server_control:1:all:stop',
                deferUpdate: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
                followUp: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
                editReply: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
            };

            await finishAction(collectorCallbacks['collect'](mockButtonInteraction));

            expect(mockButtonInteraction.followUp).toHaveBeenCalledWith(
                expect.objectContaining({
                    content: '⚠️ Failed to stop 1 server(s): Server 2',
                    ephemeral: true,
                })
            );
            expect(renderedStates(mockButtonInteraction).at(-1)?.description).toBe(
                '⚠️ Failed to stop 1 server(s): Server 2\n✅ Action complete.'
            );
        });

        it('should handle stop all when all servers fail', async () => {
            server.use(
                http.post(`${testServerUrl}/api/client/servers/:identifier/power`, () => {
                    return new HttpResponse(null, { status: 500 });
                })
            );

            await openPanel(mockMessage);

            const mockButtonInteraction = {
                user: { id: 'test-user-123' },
                isStringSelectMenu: () => false,
                customId: 'server_control:1:all:stop',
                deferUpdate: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
                followUp: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
                editReply: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
            };

            await finishAction(collectorCallbacks['collect'](mockButtonInteraction));

            expect(mockButtonInteraction.followUp).toHaveBeenCalledWith(
                expect.objectContaining({
                    content: expect.stringContaining('Failed to stop 1 server'),
                    ephemeral: true,
                })
            );
        });

        it('should handle server command failure', async () => {
            server.use(
                http.post(`${testServerUrl}/api/client/servers/:identifier/power`, () => {
                    return new HttpResponse(null, { status: 500 });
                })
            );

            await openPanel(mockMessage);

            const mockButtonInteraction = {
                user: { id: 'test-user-123' },
                isStringSelectMenu: () => false,
                customId: 'server_control:1:server-123:start',
                deferUpdate: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
                followUp: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
                editReply: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
            };

            await finishAction(collectorCallbacks['collect'](mockButtonInteraction));

            expect(mockButtonInteraction.followUp).toHaveBeenCalledWith(
                expect.objectContaining({
                    content: expect.stringContaining('Failed to control server'),
                })
            );
        });

        it('should handle database server not found', async () => {
            await openPanel(mockMessage);
            mockGetServerById.mockReturnValue(null);

            const mockButtonInteraction = {
                user: { id: 'test-user-123' },
                isStringSelectMenu: () => false,
                customId: 'server_control:999:server-123:start',
                deferUpdate: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
                followUp: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
                editReply: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
            };

            await finishAction(collectorCallbacks['collect'](mockButtonInteraction));

            expect(mockButtonInteraction.followUp).toHaveBeenCalledWith(
                expect.objectContaining({
                    content: '❌ Server configuration not found.',
                })
            );
        });

        describe('when the registration belongs to another user', () => {
            const otherUsersServer = {
                id: 2,
                userId: 'other-user',
                serverName: 'Other Server',
                serverUrl: testServerUrl,
                apiKey: 'other-api-key',
            };

            it('should report it as not found and send no command', async () => {
                const post = vi.spyOn(caller, 'post');
                await openPanel(mockMessage);
                mockGetServerById.mockReturnValue(otherUsersServer);
                const interaction = actionInteraction('stop');

                await finishAction(collectorCallbacks['collect'](interaction));

                expect(interaction.followUp).toHaveBeenLastCalledWith({
                    content: '❌ Server configuration not found.',
                    ephemeral: true,
                });
                expect(post).not.toHaveBeenCalled();
            });

            it('should not show its servers when refreshing after an error', async () => {
                await openPanel(mockMessage);
                mockGetServerById
                    .mockImplementationOnce(() => {
                        throw new Error('Database error');
                    })
                    .mockReturnValue(otherUsersServer);
                const get = vi.spyOn(caller, 'get');
                const interaction = actionInteraction('stop');

                await finishAction(collectorCallbacks['collect'](interaction));

                expect(get).not.toHaveBeenCalled();
                expect(renderedStates(interaction)).toEqual([]);
            });
        });

        it('should handle collector error gracefully', async () => {
            await openPanel(mockMessage);
            mockGetServerById.mockImplementation(() => {
                throw new Error('Database error');
            });

            const mockButtonInteraction = {
                user: { id: 'test-user-123' },
                isStringSelectMenu: () => false,
                customId: 'server_control:1:server-123:start',
                deferUpdate: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
                followUp: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
                editReply: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
            };

            await finishAction(collectorCallbacks['collect'](mockButtonInteraction));

            expect(mockButtonInteraction.followUp).toHaveBeenCalledWith(
                expect.objectContaining({
                    content: expect.stringContaining('error occurred'),
                })
            );
        });

        it('should clear components when collector ends', async () => {
            await openPanel(mockMessage);

            collectorCallbacks['end']();

            expect(mockInteraction.editReply).toHaveBeenCalledWith({ message: mockMessage, components: [] });
        });

        it('lets a shutdown close the panel and wait until its buttons are gone', async () => {
            await openPanel(mockMessage);
            let finishEdit = () => {};
            mockInteraction.editReply.mockReturnValue(new Promise<void>((resolve) => (finishEdit = resolve)));
            const closed = vi.fn();

            const closing = [...openPanels][0]().then(closed);
            await new Promise((resolve) => setImmediate(resolve));

            expect(mockInteraction.editReply).toHaveBeenCalledWith({ message: mockMessage, components: [] });
            expect(closed).not.toHaveBeenCalled();
            finishEdit();
            await closing;
            expect(openPanels.size).toBe(0);
        });

        it('does not redraw the panel if it closes during a status read', async () => {
            serveServers(['busy'], (_name, read) => {
                if (read === 3) collectorCallbacks['end']();
                return 'running';
            });
            await openPanel(mockMessage);
            const component = { ...actionInteraction('stop'), customId: 'server_control:1:busy:stop' };

            await finishAction(collectorCallbacks['collect'](component));

            expect(mockInteraction.editReply).toHaveBeenCalledWith({ message: mockMessage, components: [] });
            const redraws = component.editReply.mock.calls.filter(([options]) => options.embeds);
            expect(redraws).toHaveLength(0);
        });

        it.each([
            ['is refreshed after a failed command', 500, undefined],
            ['reports a limited command', 429, 40],
        ])('does not redraw the panel if it closes while it %s', async (_label, status, retryAfter) => {
            const reads = serveServers(['busy'], () => {
                if (status === 500 && reads.length === 3) collectorCallbacks['end']();
                return 'running';
            });
            vi.spyOn(caller, 'post').mockRejectedValue(new MockHttpError(status, 'Refused', retryAfter));
            await openPanel(mockMessage);
            const component = { ...actionInteraction('stop'), customId: 'server_control:1:busy:stop' };
            component.followUp.mockImplementation(async ({ content }: any) => {
                if (status === 429 && content.includes('Failed')) collectorCallbacks['end']();
            });

            await finishAction(collectorCallbacks['collect'](component));

            expect(mockInteraction.editReply).toHaveBeenCalledWith({ message: mockMessage, components: [] });
            const redraws = component.editReply.mock.calls.filter(([options]) => options.embeds);
            expect(redraws).toHaveLength(0);
        });

        it('logs an error when the buttons cannot be removed', async () => {
            const loggerSpy = vi.spyOn(mockLogger, 'error').mockImplementation(() => {});
            const editError = new Error('Failed to edit');
            mockInteraction.editReply.mockRejectedValue(editError);

            await openPanel(mockMessage);

            collectorCallbacks['end']();

            await vi.runAllTimersAsync();

            expect(loggerSpy).toHaveBeenCalledWith(editError, mockInteraction);
            loggerSpy.mockRestore();
        });

        it('should handle unknown component type when disabling components', async () => {
            serveObservations([{ state: 'running' }, { state: 'running' }, { state: 'offline' }]);
            mockGetServerById.mockReturnValue({
                id: 1,
                userId: 'test-user-123',
                serverName: 'Test Server',
                serverUrl: testServerUrl,
                apiKey: testApiKey,
            });

            const localCallbacks: any = {};
            const testMockMessage = {
                createMessageComponentCollector: vi.fn().mockReturnValue({
                    on: vi.fn((event: string, callback: any) => {
                        localCallbacks[event] = callback;
                    }),
                }),
                components: [
                    {
                        components: [
                            {
                                type: 2,
                                customId: 'server_control:1:server-123:stop',
                            },
                        ],
                    },
                    {
                        components: [
                            {
                                type: 99,
                                customId: 'unknown_component',
                            },
                        ],
                    },
                ],
            } as unknown as Message;

            await openPanel(testMockMessage);

            const mockButtonInteraction = {
                user: { id: 'test-user-123' },
                isStringSelectMenu: () => false,
                customId: 'server_control:1:server-123:stop',
                deferUpdate: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
                followUp: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
                editReply: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
            };

            await finishAction(localCallbacks['collect'](mockButtonInteraction));

            expect(mockButtonInteraction.editReply).toHaveBeenCalled();
        });
    });

    describe('dependency injection', () => {
        it('should use the injected database', async () => {
            await serverStatusExecute(mockInteraction);

            expect(mockGetServersByUserId).toHaveBeenCalledWith('test-user-123');
        });
    });

    describe('edge cases and error paths', () => {
        it('should handle fetchServers error when response not ok', async () => {
            server.use(
                http.get(`${testServerUrl}/api/client`, () => {
                    return new HttpResponse(null, { status: 500, statusText: 'Internal Server Error' });
                })
            );

            await serverStatusExecute(mockInteraction);

            expect(mockBuildError).toHaveBeenCalledWith(
                mockInteraction,
                expect.objectContaining({
                    message: expect.stringContaining('Network response was not ok'),
                })
            );
        });

        it('should handle fetchServerResources returning null when response not ok', async () => {
            server.use(
                http.get(`${testServerUrl}/api/client/servers/:identifier/resources`, () => {
                    return new HttpResponse(null, { status: 404 });
                })
            );

            const result: any = await serverStatusExecute(mockInteraction);

            expect(result.embeds).toBeDefined();
            expect(result.embeds[0].data.fields[0].value).toContain('unknown');
        });

        it('should handle sendServerCommand catch block', async () => {
            server.use(
                http.post(`${testServerUrl}/api/client/servers/:identifier/power`, () => {
                    return HttpResponse.error();
                })
            );

            const localCallbacks: any = {};
            const testMockMessage = {
                createMessageComponentCollector: vi.fn().mockReturnValue({
                    on: vi.fn((event: string, callback: any) => {
                        localCallbacks[event] = callback;
                    }),
                }),
                components: [
                    {
                        components: [
                            {
                                type: 2,
                                customId: 'server_control:1:server-123:stop',
                            },
                        ],
                    },
                ],
            } as unknown as Message;

            await openPanel(testMockMessage);

            const mockButtonInteraction = {
                user: { id: 'test-user-123' },
                isStringSelectMenu: () => false,
                customId: 'server_control:1:server-123:start',
                deferUpdate: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
                followUp: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
                editReply: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
            };

            await finishAction(localCallbacks['collect'](mockButtonInteraction));

            expect(mockButtonInteraction.followUp).toHaveBeenCalledWith(
                expect.objectContaining({
                    content: expect.stringContaining('Failed to control server'),
                })
            );
        });

        it('should handle StringSelectMenu when disabling components', async () => {
            serveObservations([{ state: 'running' }, { state: 'running' }, { state: 'offline' }]);
            const localCallbacks: any = {};
            const testMockMessage = {
                createMessageComponentCollector: vi.fn().mockReturnValue({
                    on: vi.fn((event: string, callback: any) => {
                        localCallbacks[event] = callback;
                    }),
                }),
                components: [
                    {
                        components: [
                            {
                                type: 3,
                                customId: 'server_control:1:menu0',
                            },
                        ],
                    },
                ],
            } as unknown as Message;

            await openPanel(testMockMessage);

            const mockButtonInteraction = {
                user: { id: 'test-user-123' },
                isStringSelectMenu: () => false,
                customId: 'server_control:1:server-123:stop',
                deferUpdate: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
                followUp: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
                editReply: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
            };

            await finishAction(localCallbacks['collect'](mockButtonInteraction));

            expect(mockButtonInteraction.editReply).toHaveBeenCalled();
        });

        it('should handle refreshStatus when dbServer is null', async () => {
            const localCallbacks: any = {};
            const testMockMessage = {
                createMessageComponentCollector: vi.fn().mockReturnValue({
                    on: vi.fn((event: string, callback: any) => {
                        localCallbacks[event] = callback;
                    }),
                }),
                components: [
                    {
                        components: [
                            {
                                type: 2,
                                customId: 'server_control:1:server-123:stop',
                            },
                        ],
                    },
                ],
            } as unknown as Message;

            await openPanel(testMockMessage);
            mockGetServerById.mockReturnValue(null);
            // The action fails, so recovery runs and finds the server no longer registered.
            mockGetServerById.mockImplementationOnce(() => {
                throw new Error('Database unavailable');
            });

            const mockButtonInteraction = {
                user: { id: 'test-user-123' },
                isStringSelectMenu: () => false,
                customId: 'server_control:1:server-123:stop',
                deferUpdate: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
                followUp: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
                editReply: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
            };

            await finishAction(localCallbacks['collect'](mockButtonInteraction));

            expect(mockButtonInteraction.deferUpdate).toHaveBeenCalled();
            expect(mockButtonInteraction.followUp).toHaveBeenCalledWith(
                expect.objectContaining({
                    content: expect.stringContaining('An error occurred'),
                })
            );
            // Recovery found no server row, so it returned without editing the message again.
            expect(mockButtonInteraction.editReply).toHaveBeenCalledTimes(1);
        });

        it('should poll until state changes with setInterval', async () => {
            let callCount = 0;
            server.use(
                http.get(`${testServerUrl}/api/client/servers/:identifier/resources`, () => {
                    callCount++;
                    if (callCount < 3) {
                        return HttpResponse.json({
                            attributes: {
                                current_state: 'starting',
                                resources: {
                                    memory_bytes: 512000000,
                                    cpu_absolute: 10.0,
                                    disk_bytes: 1000000000,
                                    uptime: 0,
                                },
                            },
                        });
                    }
                    return HttpResponse.json({
                        attributes: {
                            current_state: 'running',
                            resources: {
                                memory_bytes: 512000000,
                                cpu_absolute: 10.0,
                                disk_bytes: 1000000000,
                                uptime: 600000,
                            },
                        },
                    });
                })
            );

            const localCallbacks: any = {};
            const testMockMessage = {
                createMessageComponentCollector: vi.fn().mockReturnValue({
                    on: vi.fn((event: string, callback: any) => {
                        localCallbacks[event] = callback;
                    }),
                }),
                components: [
                    {
                        components: [
                            {
                                type: 2,
                                customId: 'server_control:1:server-123:stop',
                            },
                        ],
                    },
                ],
            } as unknown as Message;

            await openPanel(testMockMessage);

            const mockButtonInteraction = {
                user: { id: 'test-user-123' },
                isStringSelectMenu: () => false,
                customId: 'server_control:1:server-123:start',
                deferUpdate: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
                followUp: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
                editReply: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
            };

            const collectPromise = localCallbacks['collect'](mockButtonInteraction);

            await vi.advanceTimersByTimeAsync(500);
            await vi.advanceTimersByTimeAsync(500);
            await vi.advanceTimersByTimeAsync(500);

            await collectPromise;

            expect(mockButtonInteraction.editReply).toHaveBeenCalled();
        });

        it('should handle poll timeout (max attempts reached)', async () => {
            server.use(
                http.get(`${testServerUrl}/api/client/servers/:identifier/resources`, () => {
                    return HttpResponse.json({
                        attributes: {
                            current_state: 'starting',
                            resources: {
                                memory_bytes: 512000000,
                                cpu_absolute: 10.0,
                                disk_bytes: 1000000000,
                                uptime: 0,
                            },
                        },
                    });
                })
            );

            const localCallbacks: any = {};
            const testMockMessage = {
                createMessageComponentCollector: vi.fn().mockReturnValue({
                    on: vi.fn((event: string, callback: any) => {
                        localCallbacks[event] = callback;
                    }),
                }),
                components: [
                    {
                        components: [
                            {
                                type: 2,
                                customId: 'server_control:1:server-123:stop',
                            },
                        ],
                    },
                ],
            } as unknown as Message;

            await openPanel(testMockMessage);

            const mockButtonInteraction = {
                user: { id: 'test-user-123' },
                isStringSelectMenu: () => false,
                customId: 'server_control:1:server-123:start',
                deferUpdate: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
                followUp: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
                editReply: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
            };

            await finishAction(localCallbacks['collect'](mockButtonInteraction));

            expect(mockButtonInteraction.editReply).toHaveBeenCalled();
        });

        it('should handle poll with null resource response', async () => {
            let fetchCount = 0;
            server.use(
                http.get(`${testServerUrl}/api/client/servers/:identifier/resources`, () => {
                    fetchCount++;
                    if (fetchCount < 3) {
                        return HttpResponse.error();
                    }
                    return HttpResponse.json({
                        attributes: {
                            current_state: 'running',
                            resources: {
                                memory_bytes: 512000000,
                                cpu_absolute: 10.0,
                                disk_bytes: 1000000000,
                                uptime: 600000,
                            },
                        },
                    });
                })
            );

            const localCallbacks: any = {};
            const testMockMessage = {
                createMessageComponentCollector: vi.fn().mockReturnValue({
                    on: vi.fn((event: string, callback: any) => {
                        localCallbacks[event] = callback;
                    }),
                }),
                components: [
                    {
                        components: [
                            {
                                type: 2,
                                customId: 'server_control:1:server-123:stop',
                            },
                        ],
                    },
                ],
            } as unknown as Message;

            await openPanel(testMockMessage);

            const mockButtonInteraction = {
                user: { id: 'test-user-123' },
                isStringSelectMenu: () => false,
                customId: 'server_control:1:server-123:start',
                deferUpdate: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
                followUp: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
                editReply: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
            };

            const collectPromise = localCallbacks['collect'](mockButtonInteraction);

            await vi.advanceTimersByTimeAsync(500);
            await vi.advanceTimersByTimeAsync(500);
            await vi.advanceTimersByTimeAsync(500);

            await collectPromise;

            expect(mockButtonInteraction.editReply).toHaveBeenCalled();
        });

        it('should handle refreshStatus error in catch block', async () => {
            const loggerSpy = vi.spyOn(mockLogger, 'error').mockImplementation(() => {});

            const localCallbacks: any = {};
            const testMockMessage = {
                createMessageComponentCollector: vi.fn().mockReturnValue({
                    on: vi.fn((event: string, callback: any) => {
                        localCallbacks[event] = callback;
                    }),
                }),
                components: [
                    {
                        components: [
                            {
                                type: 2,
                                customId: 'server_control:1:server-123:stop',
                            },
                        ],
                    },
                ],
            } as unknown as Message;

            await openPanel(testMockMessage);

            // The action fails, and by the time recovery runs the panel is unreachable too.
            mockGetServerById.mockImplementationOnce(() => {
                throw new Error('Database unavailable');
            });
            server.use(
                http.get(`${testServerUrl}/api/client`, () => {
                    return HttpResponse.error();
                })
            );

            const mockButtonInteraction = {
                user: { id: 'test-user-123' },
                isStringSelectMenu: () => false,
                customId: 'server_control:1:server-123:start',
                deferUpdate: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
                followUp: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
                editReply: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
            };

            await finishAction(localCallbacks['collect'](mockButtonInteraction));

            expect(loggerSpy).toHaveBeenCalledWith(expect.any(Error));
            loggerSpy.mockRestore();
        });

        it('should handle followUp error in catch block silently', async () => {
            const localCallbacks: any = {};
            const testMockMessage = {
                createMessageComponentCollector: vi.fn().mockReturnValue({
                    on: vi.fn((event: string, callback: any) => {
                        localCallbacks[event] = callback;
                    }),
                }),
                components: [
                    {
                        components: [
                            {
                                type: 2,
                                customId: 'server_control:1:server-123:stop',
                            },
                        ],
                    },
                ],
            } as unknown as Message;

            await openPanel(testMockMessage);
            mockGetServerById.mockImplementation(() => {
                throw new Error('Database error');
            });

            const mockButtonInteraction = {
                user: { id: 'test-user-123' },
                isStringSelectMenu: () => false,
                customId: 'server_control:1:server-123:start',
                deferUpdate: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
                followUp: vi
                    .fn<() => Promise<any>>()
                    .mockResolvedValueOnce(undefined)
                    .mockRejectedValueOnce(new Error('followUp failed')),
                editReply: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
            };

            await expect(finishAction(localCallbacks['collect'](mockButtonInteraction))).resolves.not.toThrow();
        });

        it('should handle refreshStatus with running server and resource state', async () => {
            server.use(
                http.post(`${testServerUrl}/api/client/servers/:identifier/power`, () => {
                    return HttpResponse.error();
                }),
                http.get(`${testServerUrl}/api/client/servers/:identifier/resources`, () => {
                    return HttpResponse.json({
                        attributes: {
                            current_state: 'running',
                            resources: {
                                memory_bytes: 512000000,
                                cpu_absolute: 25.0,
                                disk_bytes: 1000000000,
                                uptime: 3600000,
                            },
                        },
                    });
                })
            );

            const localCallbacks: any = {};
            const testMockMessage = {
                createMessageComponentCollector: vi.fn().mockReturnValue({
                    on: vi.fn((event: string, callback: any) => {
                        localCallbacks[event] = callback;
                    }),
                }),
                components: [
                    {
                        components: [
                            {
                                type: 2,
                                customId: 'server_control:1:server-123:restart',
                            },
                        ],
                    },
                ],
            } as unknown as Message;

            await openPanel(testMockMessage);

            const mockButtonInteraction = {
                user: { id: 'test-user-123' },
                isStringSelectMenu: () => false,
                customId: 'server_control:1:server-123:restart',
                deferUpdate: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
                followUp: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
                editReply: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
            };

            await finishAction(localCallbacks['collect'](mockButtonInteraction));

            expect(mockButtonInteraction.editReply).toHaveBeenLastCalledWith(
                expect.objectContaining({
                    embeds: [
                        expect.objectContaining({
                            data: expect.objectContaining({
                                description: expect.stringContaining('Last updated'),
                                fields: [
                                    expect.objectContaining({ value: expect.stringContaining('**Status:** running') }),
                                ],
                            }),
                        }),
                    ],
                })
            );
        });

        it('should handle refreshStatus with non-running server state', async () => {
            server.use(
                http.post(`${testServerUrl}/api/client/servers/:identifier/power`, () => {
                    return HttpResponse.error();
                }),
                http.get(`${testServerUrl}/api/client/servers/:identifier/resources`, () => {
                    return HttpResponse.json({
                        attributes: {
                            current_state: 'offline',
                            resources: {
                                memory_bytes: 0,
                                cpu_absolute: 0,
                                disk_bytes: 0,
                                uptime: 0,
                            },
                        },
                    });
                })
            );

            const localCallbacks: any = {};
            const testMockMessage = {
                createMessageComponentCollector: vi.fn().mockReturnValue({
                    on: vi.fn((event: string, callback: any) => {
                        localCallbacks[event] = callback;
                    }),
                }),
                components: [
                    {
                        components: [
                            {
                                type: 2,
                                customId: 'server_control:1:server-123:stop',
                            },
                        ],
                    },
                ],
                edit: vi
                    .fn<() => Promise<Message<boolean>>>()
                    .mockResolvedValue(undefined as unknown as Message<boolean>),
            } as unknown as Message;

            await openPanel(testMockMessage);

            const mockButtonInteraction = {
                user: { id: 'test-user-123' },
                isStringSelectMenu: () => false,
                customId: 'server_control:1:server-123:stop',
                deferUpdate: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
                followUp: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
                editReply: vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
            };

            const collectPromise = localCallbacks['collect'](mockButtonInteraction);

            await vi.advanceTimersByTimeAsync(500);

            await collectPromise;

            expect(mockButtonInteraction.editReply).toHaveBeenLastCalledWith(
                expect.objectContaining({
                    embeds: [
                        expect.objectContaining({
                            data: expect.objectContaining({
                                description: expect.stringContaining('Last updated'),
                                fields: [
                                    expect.objectContaining({ value: expect.stringContaining('**Status:** offline') }),
                                ],
                            }),
                        }),
                    ],
                })
            );
        });
    });
});
