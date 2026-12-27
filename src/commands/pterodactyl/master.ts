import { SlashCommandBuilder, ChatInputCommandInteraction, Message, MessageFlags } from 'discord.js';
import RegisterServer from './register_server.js';
import ListServers from './list_servers.js';
import ServerStatus from './server_status.js';
import UpdateServer from './update_server.js';
import RemoveServer from './remove_server.js';
import DatabasePool from '../../services/database_pool.js';
import { StateManager } from './shared/state_manager.js';
import { Caller, LOGGER, onShutdown } from '@pookiesoft/bongbot-core';

const openPanels = new Set<() => Promise<void>>();
/** A panel is drawn by execute and then given its collector by setupCollector. */
const panels = new WeakMap<ChatInputCommandInteraction, ServerStatus>();
let closesOnShutdown = false;

export default {
    msgFlag: MessageFlags.Ephemeral,
    data: new SlashCommandBuilder()
        .setName('pterodactyl')
        .setDescription('Manage your Pterodactyl panel servers')
        .addSubcommand((subcommand) =>
            subcommand
                .setName('register')
                .setDescription('Register a new Pterodactyl server')
                .addStringOption((option) =>
                    option.setName('server_name').setDescription('A friendly name for this server').setRequired(true)
                )
                .addStringOption((option) =>
                    option.setName('server_url').setDescription('The URL of your Pterodactyl panel').setRequired(true)
                )
                // TODO: [EXTRAS 2.1] Accept API key via Modal instead of visible slash command option
                .addStringOption((option) =>
                    option.setName('api_key').setDescription('Your Pterodactyl API key').setRequired(true)
                )
        )
        .addSubcommand((subcommand) => subcommand.setName('list').setDescription('List all your registered servers'))
        .addSubcommand((subcommand) =>
            subcommand
                .setName('manage')
                .setDescription('View the status and manage your servers')
                .addStringOption((option) =>
                    option.setName('server_name').setDescription('The name of the server to manage').setRequired(false)
                )
        )
        .addSubcommand((subcommand) =>
            subcommand
                .setName('update')
                .setDescription('Update a server configuration')
                .addStringOption((option) =>
                    option.setName('server_name').setDescription('The name of the server to update').setRequired(true)
                )
                .addStringOption((option) =>
                    option
                        .setName('server_url')
                        .setDescription('The new URL of the pterodactyl panel')
                        .setRequired(false)
                )
                .addStringOption((option) =>
                    option.setName('api_key').setDescription('The new API key').setRequired(false)
                )
        )
        .addSubcommand((subcommand) =>
            subcommand
                .setName('remove')
                .setDescription('Remove a registered server')
                .addStringOption((option) =>
                    option.setName('server_name').setDescription('The name of the server to remove').setRequired(true)
                )
        ),

    // TODO: [SECURITY 2.1] Add per-user cooldown check before executing subcommands
    async execute(interaction: ChatInputCommandInteraction) {
        closeOnShutdown();
        const subcommand = interaction.options.getSubcommand();
        const db = DatabasePool.getInstance().getConnection();
        const caller = new Caller();
        switch (subcommand) {
            case 'register':
                return await new RegisterServer(db, caller).execute(interaction);
            case 'list':
                return await new ListServers(db).execute(interaction);
            case 'manage': {
                const panel = new ServerStatus(db, caller, LOGGER.default, new StateManager());
                panels.set(interaction, panel);
                return await panel.execute(interaction);
            }
            case 'update':
                return await new UpdateServer(db, caller).execute(interaction);
            case 'remove':
                return await new RemoveServer(db).execute(interaction);
            default:
                return {
                    content: 'Unknown subcommand',
                    ephemeral: true,
                };
        }
    },

    setupCollector: (interaction: ChatInputCommandInteraction, message: Message) => {
        return panels.get(interaction)?.setupCollector(interaction, message, openPanels);
    },

    close,

    fullDesc: {
        description:
            'Manage your Pterodactyl panel servers. Use subcommands to register, list, view status, update, or remove servers. View the full guide [here](https://docs.google.com/document/d/1Zp2gsq3bqzJwQ6OeA4nu_3XM3is3-TM8ynA1vWxIZL8/edit?tab=t.0&usp=sharing).',
        options: [
            {
                name: 'register',
                description: 'Register a new Pterodactyl server with the bot',
            },
            {
                name: 'list',
                description: 'List all your registered servers',
            },
            {
                name: 'manage',
                description: 'View the status and control your servers',
            },
            {
                name: 'update',
                description: 'Update server URL or API key',
            },
            {
                name: 'remove',
                description: 'Remove a registered server',
            },
        ],
    },
};

/** Waits for the first use, so that importing the command does not add signal handlers to the bot. */
function closeOnShutdown(): void {
    if (closesOnShutdown) return;
    closesOnShutdown = true;
    onShutdown('the pterodactyl command', close);
}

/** Waits until the buttons are gone from every open panel, then closes the database. */
async function close(): Promise<void> {
    await Promise.all([...openPanels].map((closePanel) => closePanel()));
    DatabasePool.getInstance().closeAll();
}
