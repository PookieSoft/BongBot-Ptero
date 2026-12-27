import { ChatInputCommandInteraction } from 'discord.js';
import { buildError, Caller } from '@pookiesoft/bongbot-core';
import Database from '../../helpers/database.js';
import { fetchPermissions, fetchServers, mapInBatches, PterodactylServer } from './shared/pterodactyl_api.js';

const NEEDED_PERMISSIONS = ['websocket.connect', 'control.start', 'control.stop', 'control.restart'];
const PERMISSION_WARNING =
    "⚠️ You are missing permissions on some servers. Without `websocket.connect`, status updates are slower. Without a `control` permission, that button will not work. Ask the server's owner to grant:";
/** Discord rejects longer messages. */
const MAX_MESSAGE_LENGTH = 2000;

export default class RegisterServer {
    private db: Database;
    private caller: Caller;
    constructor(db: Database, caller: Caller) {
        this.db = db;
        this.caller = caller;
    }
    async execute(interaction: ChatInputCommandInteraction) {
        try {
            let serverUrl = interaction.options.getString('server_url', true).trim();
            const apiKey = interaction.options.getString('api_key', true).trim();
            const serverName = interaction.options.getString('server_name', true).trim();
            const userId = interaction.user.id;

            if (!serverName) {
                throw new Error('Server name cannot be empty or whitespace.');
            }

            if (serverUrl.endsWith('/')) {
                serverUrl = serverUrl.slice(0, -1);
            }

            let servers: PterodactylServer[];
            try {
                servers = await fetchServers(this.caller, serverUrl, apiKey);
            } catch (error) {
                throw new Error(
                    'Failed to connect to the Pterodactyl panel. Please check the URL and API key are valid.'
                );
            }

            this.db.addServer({ userId, serverName, serverUrl, apiKey });

            const warning = await this.buildPermissionWarning(servers, serverUrl, apiKey);
            return {
                content: `Successfully registered server **${serverName}**!${warning}`.slice(0, MAX_MESSAGE_LENGTH),
                ephemeral: true,
            };
        } catch (error) {
            return await buildError(interaction, error);
        }
    }

    /** Returns an empty string if nothing is missing. A server that cannot be checked is left out. */
    private async buildPermissionWarning(
        servers: PterodactylServer[],
        serverUrl: string,
        apiKey: string
    ): Promise<string> {
        const shared = servers.filter(({ attributes }) => !attributes.server_owner);
        const lines = await mapInBatches(shared, async ({ attributes: { identifier, name } }) => {
            const granted = await fetchPermissions(this.caller, identifier, serverUrl, apiKey).catch(() => ['*']);
            if (granted.includes('*')) return '';
            const missing = NEEDED_PERMISSIONS.filter((permission) => !granted.includes(permission));
            return missing.length > 0
                ? `\n• ${name}: ${missing.map((permission) => `\`${permission}\``).join(', ')}`
                : '';
        });
        const list = lines.join('');
        return list && `\n\n${PERMISSION_WARNING}${list}`;
    }
}
