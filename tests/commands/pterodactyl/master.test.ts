import { vi } from 'vitest';
import { ChatInputCommandInteraction, Message } from 'discord.js';

// Mock @pookiesoft/bongbot-core
vi.mock('@pookiesoft/bongbot-core', () => ({
    Caller: vi.fn().mockImplementation(function MockCaller() {
        return {};
    }),
    LOGGER: { default: { info: vi.fn(), debug: vi.fn(), error: vi.fn() } },
    buildError: vi.fn(),
}));

// Mock the database pool
const mockGetConnection = vi.fn().mockReturnValue({
    getServersByUserId: vi.fn(),
    getServerById: vi.fn(),
    addServer: vi.fn(),
    updateServer: vi.fn(),
    deleteServer: vi.fn(),
    close: vi.fn(),
});

const mockCloseAll = vi.fn();

vi.mock('../../../src/services/database_pool.js', () => ({
    default: {
        getInstance: vi.fn().mockReturnValue({
            getConnection: mockGetConnection,
            closeAll: mockCloseAll,
        }),
    },
}));

// Mock the subcommand modules as classes
const mockRegisterExecute = vi.fn<() => Promise<any>>();
const mockListExecute = vi.fn<() => Promise<any>>();
const mockServerStatusExecute = vi.fn<(...args: any[]) => Promise<any>>();
const mockUpdateExecute = vi.fn<() => Promise<any>>();
const mockRemoveExecute = vi.fn<() => Promise<any>>();
const mockSetupCollector = vi.fn<(...args: any[]) => Promise<any>>();
const usedStateManagers: unknown[] = [];

vi.mock('../../../src/commands/pterodactyl/register_server.js', () => ({
    default: class MockRegisterServer {
        execute = mockRegisterExecute;
    },
}));

vi.mock('../../../src/commands/pterodactyl/list_servers.js', () => ({
    default: class MockListServers {
        execute = mockListExecute;
    },
}));

vi.mock('../../../src/commands/pterodactyl/server_status.js', () => ({
    default: class MockServerStatus {
        constructor(
            _db: unknown,
            _caller: unknown,
            _logger: unknown,
            private stateManager: unknown
        ) {}
        execute(interaction: unknown) {
            usedStateManagers.push(this.stateManager);
            return mockServerStatusExecute(interaction);
        }
        setupCollector(...args: unknown[]) {
            usedStateManagers.push(this.stateManager);
            return mockSetupCollector(...args);
        }
    },
}));

vi.mock('../../../src/commands/pterodactyl/update_server.js', () => ({
    default: class MockUpdateServer {
        execute = mockUpdateExecute;
    },
}));

vi.mock('../../../src/commands/pterodactyl/remove_server.js', () => ({
    default: class MockRemoveServer {
        execute = mockRemoveExecute;
    },
}));

const masterModule = await import('../../../src/commands/pterodactyl/master.js');
const pterodactylCommand = masterModule.default;

describe('pterodactyl master command', () => {
    it('should export a command object', () => {
        expect(pterodactylCommand).toBeDefined();
        expect(typeof pterodactylCommand).toBe('object');
    });

    it('should have data property with SlashCommandBuilder', () => {
        expect(pterodactylCommand.data).toBeDefined();
        expect(pterodactylCommand.data.constructor.name).toBe('SlashCommandBuilder');
    });

    it('should have command name "pterodactyl"', () => {
        expect(pterodactylCommand.data.name).toBe('pterodactyl');
    });

    it('should have a description', () => {
        expect(pterodactylCommand.data.description).toBeTruthy();
        expect(pterodactylCommand.data.description).toContain('Pterodactyl');
    });

    it('should have execute method', () => {
        expect(pterodactylCommand.execute).toBeInstanceOf(Function);
    });

    it('should have setupCollector method', () => {
        expect(typeof pterodactylCommand.setupCollector).toBe('function');
    });

    it('should call setupCollector and delegate to ServerStatus', async () => {
        const mockInteraction = {
            options: {
                getSubcommand: vi.fn(() => 'manage'),
            },
        } as unknown as ChatInputCommandInteraction;
        const mockMessage = {
            createMessageComponentCollector: vi.fn().mockReturnValue({
                on: vi.fn(),
            }),
        } as unknown as Message;

        await pterodactylCommand.execute(mockInteraction);
        pterodactylCommand.setupCollector(mockInteraction, mockMessage);

        expect(mockSetupCollector).toHaveBeenCalledWith(mockInteraction, mockMessage, expect.any(Set));
    });

    it('sets up no collector for commands other than manage', async () => {
        const list = { options: { getSubcommand: () => 'list' } } as any;
        mockSetupCollector.mockClear();

        await pterodactylCommand.execute(list);
        await pterodactylCommand.setupCollector(list, {} as any);

        expect(mockSetupCollector).not.toHaveBeenCalled();
    });

    it('gives a panel one state manager across execute and setupCollector', async () => {
        usedStateManagers.length = 0;
        const panel = {
            options: { getSubcommand: vi.fn(() => 'manage') },
        } as unknown as ChatInputCommandInteraction;
        const mockMessage = {
            createMessageComponentCollector: vi.fn().mockReturnValue({ on: vi.fn() }),
        } as unknown as Message;

        await pterodactylCommand.execute(panel);
        pterodactylCommand.setupCollector(panel, mockMessage);

        expect(usedStateManagers[0]).toBe(usedStateManagers[1]);

        const otherPanel = {
            options: { getSubcommand: vi.fn(() => 'manage') },
        } as unknown as ChatInputCommandInteraction;
        await pterodactylCommand.execute(otherPanel);

        expect(usedStateManagers[2]).not.toBe(usedStateManagers[0]);
    });

    it('closes every open panel before the database, and can be closed again', async () => {
        const order: string[] = [];
        mockCloseAll.mockImplementation(() => order.push('database'));
        const panel = { options: { getSubcommand: () => 'manage' } } as any;
        await pterodactylCommand.execute(panel);
        pterodactylCommand.setupCollector(panel, {} as any);
        const openPanels = mockSetupCollector.mock.lastCall![2];
        for (const name of ['first panel', 'second panel']) {
            const closePanel = async () => {
                await new Promise((resolve) => setImmediate(resolve));
                openPanels.delete(closePanel);
                order.push(name);
            };
            openPanels.add(closePanel);
        }

        await pterodactylCommand.close();
        await pterodactylCommand.close();

        expect(order).toEqual(['first panel', 'second panel', 'database', 'database']);
    });

    it('should have fullDesc property', () => {
        expect(pterodactylCommand.fullDesc).toBeDefined();
        expect(pterodactylCommand.fullDesc.description).toBeTruthy();
        expect(pterodactylCommand.fullDesc.options).toBeDefined();
    });

    it('should have 5 subcommands', () => {
        const commandData = pterodactylCommand.data.toJSON();
        expect(commandData.options).toBeDefined();
        expect(commandData.options?.length).toBe(5);
    });

    it('should have register subcommand', () => {
        const commandData = pterodactylCommand.data.toJSON();
        const registerCmd = commandData.options?.find((opt: any) => opt.name === 'register');
        expect(registerCmd).toBeDefined();
        expect(registerCmd?.type).toBe(1);
    });

    it('should have list subcommand', () => {
        const commandData = pterodactylCommand.data.toJSON();
        const listCmd = commandData.options?.find((opt: any) => opt.name === 'list');
        expect(listCmd).toBeDefined();
        expect(listCmd?.type).toBe(1);
    });

    it('should have manage subcommand', () => {
        const commandData = pterodactylCommand.data.toJSON();
        const manageCmd = commandData.options?.find((opt: any) => opt.name === 'manage');
        expect(manageCmd).toBeDefined();
        expect(manageCmd?.type).toBe(1);
    });

    it('should have update subcommand', () => {
        const commandData = pterodactylCommand.data.toJSON();
        const updateCmd = commandData.options?.find((opt: any) => opt.name === 'update');
        expect(updateCmd).toBeDefined();
        expect(updateCmd?.type).toBe(1);
    });

    it('should have remove subcommand', () => {
        const commandData = pterodactylCommand.data.toJSON();
        const removeCmd = commandData.options?.find((opt: any) => opt.name === 'remove');
        expect(removeCmd).toBeDefined();
        expect(removeCmd?.type).toBe(1);
    });

    it('register subcommand should have required options', () => {
        const commandData = pterodactylCommand.data.toJSON();
        const registerCmd = commandData.options?.find((opt: any) => opt.name === 'register');
        if (!('options' in registerCmd!)) {
            fail('Expected register subcommand to have options');
        }
        expect(registerCmd.options!.length).toBe(3);

        const optionNames = registerCmd?.options?.map((opt: any) => opt.name);
        expect(optionNames).toContain('server_name');
        expect(optionNames).toContain('server_url');
        expect(optionNames).toContain('api_key');
    });

    it('update subcommand should have optional url and api_key options', () => {
        const commandData = pterodactylCommand.data.toJSON();
        const updateCmd = commandData.options?.find((opt: any) => opt.name === 'update');
        if (!('options' in updateCmd!)) {
            fail('Expected update subcommand to have options');
        }
        expect(updateCmd?.options).toBeDefined();
        expect(updateCmd?.options?.length).toBe(3);

        const serverNameOption = updateCmd?.options?.find((opt: any) => opt.name === 'server_name');
        expect(serverNameOption?.required).toBe(true);

        const serverUrlOption = updateCmd?.options?.find((opt: any) => opt.name === 'server_url');
        expect(serverUrlOption?.required).toBe(false);

        const apiKeyOption = updateCmd?.options?.find((opt: any) => opt.name === 'api_key');
        expect(apiKeyOption?.required).toBe(false);
    });

    describe('execute method', () => {
        let mockInteraction: any;

        beforeEach(() => {
            vi.clearAllMocks();
            mockInteraction = {
                options: {
                    getSubcommand: vi.fn(),
                },
            };
        });

        it('should call register_server execute for register subcommand', async () => {
            mockInteraction.options.getSubcommand.mockReturnValue('register');
            mockRegisterExecute.mockResolvedValue({ content: 'registered' });

            const result = await pterodactylCommand.execute(mockInteraction);

            expect(mockRegisterExecute).toHaveBeenCalledWith(mockInteraction);
            expect(result).toEqual({ content: 'registered' });
        });

        it('should call list_servers execute for list subcommand', async () => {
            mockInteraction.options.getSubcommand.mockReturnValue('list');
            mockListExecute.mockResolvedValue({ content: 'listed' });

            const result = await pterodactylCommand.execute(mockInteraction);

            expect(mockListExecute).toHaveBeenCalledWith(mockInteraction);
            expect(result).toEqual({ content: 'listed' });
        });

        it('should call server_status execute for manage subcommand', async () => {
            mockInteraction.options.getSubcommand.mockReturnValue('manage');
            mockServerStatusExecute.mockResolvedValue({ content: 'managed' });

            const result = await pterodactylCommand.execute(mockInteraction);

            expect(mockServerStatusExecute).toHaveBeenCalledWith(mockInteraction);
            expect(result).toEqual({ content: 'managed' });
        });

        it('should call update_server execute for update subcommand', async () => {
            mockInteraction.options.getSubcommand.mockReturnValue('update');
            mockUpdateExecute.mockResolvedValue({ content: 'updated' });

            const result = await pterodactylCommand.execute(mockInteraction);

            expect(mockUpdateExecute).toHaveBeenCalledWith(mockInteraction);
            expect(result).toEqual({ content: 'updated' });
        });

        it('should call remove_server execute for remove subcommand', async () => {
            mockInteraction.options.getSubcommand.mockReturnValue('remove');
            mockRemoveExecute.mockResolvedValue({ content: 'removed' });

            const result = await pterodactylCommand.execute(mockInteraction);

            expect(mockRemoveExecute).toHaveBeenCalledWith(mockInteraction);
            expect(result).toEqual({ content: 'removed' });
        });

        it('should return unknown subcommand message for invalid subcommand', async () => {
            mockInteraction.options.getSubcommand.mockReturnValue('invalid');

            const result = await pterodactylCommand.execute(mockInteraction);

            expect(result).toEqual({
                content: 'Unknown subcommand',
                ephemeral: true,
            });
        });
    });
});
