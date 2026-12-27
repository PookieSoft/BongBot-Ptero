import { ChatInputCommandInteraction, ButtonInteraction, Message, StringSelectMenuInteraction } from 'discord.js';
import Database, { StoredPterodactylServer } from '../../helpers/database.js';
import { buildError, Caller } from '@pookiesoft/bongbot-core';
import {
    delay,
    fetchServers,
    fetchAllServerResources,
    fetchServerResources,
    mapInBatches,
    sendServerCommand,
    PterodactylServer,
    ResourceReading,
} from './shared/pterodactyl_api.js';
import { openServerSocket } from './shared/server_socket.js';
import { buildServerStatusEmbed } from './shared/server_status_embed.js';
import { buildServerControlComponents, disableAllComponents } from './shared/server_control_components.js';
import { controlValue, parseComponentInteraction } from './shared/component_id.js';
import { StateManager, ActionProgress, ActionType } from './shared/state_manager.js';
import type { Logger } from '@pookiesoft/bongbot-core';

/** Pterodactyl 1.12.0 allows 128 requests a minute by default, and this uses up to 120 of them. */
const ACTION_POLL_INTERVAL_MS = 500;
const ACTION_TIMEOUT_MS = 60000;
/** Shown when the watch ends. An action still pending by then has run out of time. */
const FINAL_PROGRESS_TO_LABEL: Record<ActionProgress, string> = {
    complete: '✅ Action complete.',
    lost: '⚠️ Stopped watching because a server can no longer be read. Run `/pterodactyl manage` to check again.',
    pending: `⚠️ Stopped watching after ${ACTION_TIMEOUT_MS / 1000} seconds. Run \`/pterodactyl manage\` to check again.`,
};
const INVALID_CONTROL_MESSAGE = '❌ That control is not valid. Run `/pterodactyl manage` to open a new panel.';

export default class ServerStatus {
    private db: Database;
    private caller: Caller;
    private _logger: Logger;
    private stateManager: StateManager;

    private cancelled: boolean = false;

    constructor(db: Database, caller: Caller, _logger: Logger, stateManager: StateManager) {
        this.db = db;
        this.caller = caller;
        this._logger = _logger;
        this.stateManager = stateManager;
    }

    async execute(interaction: ChatInputCommandInteraction) {
        try {
            const userServers = this.db.getServersByUserId(interaction.user.id);

            if (!userServers || userServers.length === 0) {
                throw new Error('You have no registered servers. Use `/pterodactyl register` to add one.');
            }

            const serverName = interaction.options.getString('server_name');
            if (userServers.length > 1 && !serverName) {
                const serverList = userServers.map((s) => `• ${s.serverName}`).join('\n');
                throw new Error(
                    `You have multiple registered servers. Please specify which one to query using the \`server_name\` option. Your registered servers:\n\n${serverList}`
                );
            }

            const selected =
                userServers.length === 1 ? userServers[0] : userServers.find((s) => s.serverName === serverName);
            const selectedServer = selected && this.db.getServerById(selected.id);

            if (!selectedServer) {
                const serverList = userServers.map((s) => `• ${s.serverName}`).join('\n');
                throw new Error(`No server found with name "${serverName}". Your registered servers:\n\n${serverList}`);
            }

            const { servers, resources } = await this.collectServerInfo(
                selectedServer.serverUrl,
                selectedServer.apiKey
            );

            const embed = buildServerStatusEmbed(servers, resources);
            const components = buildServerControlComponents(servers, resources, selectedServer.id);

            return {
                embeds: [embed],
                components: components,
            };
        } catch (error) {
            return await buildError(interaction, error);
        }
    }

    /** Adds a function to openPanels that closes this panel and waits until its buttons are gone. */
    async setupCollector(
        interaction: ChatInputCommandInteraction,
        message: Message,
        openPanels: Set<() => Promise<void>>
    ): Promise<void> {
        // TODO: [BUGS 4.2 / TECHNICAL_DEBT 3.1] Add idle timeout (e.g. idle: 300000) and extract 600000 to a named constant
        const collector = message.createMessageComponentCollector({ time: 600000 });

        collector.on('collect', async (componentInteraction: ButtonInteraction | StringSelectMenuInteraction) => {
            if (componentInteraction.user.id !== interaction.user.id) {
                await componentInteraction.reply({
                    content: '❌ You cannot control servers for another user.',
                    ephemeral: true,
                });
                return;
            }

            await componentInteraction.deferUpdate();

            const request = parseComponentInteraction(componentInteraction);
            if (!request) {
                const received = controlValue(componentInteraction);
                this._logger.error(new Error(`Invalid manage control: "${received}"`), interaction);
                await ephemeralFollowup(componentInteraction, INVALID_CONTROL_MESSAGE);
                return;
            }
            const { dbServerId, identifier, action } = request;

            await ephemeralFollowup(componentInteraction, this.getActionMessage(action, identifier));

            try {
                await componentInteraction.editReply({
                    components: disableAllComponents(message.components),
                });

                const dbServer = this.findOwnServer(componentInteraction, dbServerId);

                if (!dbServer) {
                    await ephemeralFollowup(componentInteraction, '❌ Server configuration not found.');
                    return;
                }

                await this.handleServerAction(componentInteraction, dbServer, identifier, action);
            } catch (error) {
                this._logger.error(error as Error, interaction);
                await ephemeralFollowup(componentInteraction, '❌ An error occurred processing your request.').catch(
                    () => {}
                ); // TODO: [BUGS 1.3] Log the error instead of silently swallowing

                await this.refreshStatus(componentInteraction, dbServerId);
            }
        });

        const closePanel = async () => {
            openPanels.delete(closePanel);
            this.cancelled = true;
            this.stateManager.flushState();
            // The panel is ephemeral, so Discord only accepts edits made through its interaction
            await interaction.editReply({ message, components: [] }).catch((error) => {
                this._logger.error(error, interaction);
            });
        };
        openPanels.add(closePanel);
        collector.on('end', closePanel);
    }

    private findOwnServer(
        componentInteraction: ButtonInteraction | StringSelectMenuInteraction,
        dbServerId: number
    ): StoredPterodactylServer | undefined {
        const dbServer = this.db.getServerById(dbServerId);
        return dbServer?.userId === componentInteraction.user.id ? dbServer : undefined;
    }

    private getActionMessage(action: ActionType, identifier: string): string {
        if (action === 'stop') {
            return identifier === 'all'
                ? '⏹️ Stopping all servers... Status will update automatically.'
                : '⏹️ Stopping server... Status will update automatically.';
        }
        const actionText = action === 'start' ? '▶️ Starting' : '🔄 Restarting';
        return `${actionText} server... Status will update automatically.`;
    }

    private async handleServerAction(
        componentInteraction: ButtonInteraction | StringSelectMenuInteraction,
        dbServer: StoredPterodactylServer,
        identifier: string,
        action: ActionType
    ): Promise<void> {
        await this.baselineServers(dbServer, identifier);
        const results = await mapInBatches(this.stateManager.targets(identifier), async (server) => ({
            server,
            failure: await sendServerCommand(
                this.caller,
                server.attributes.identifier,
                action,
                dbServer.serverUrl,
                dbServer.apiKey
            ),
        }));

        // Tracked after the send, so the baseline is the reading from before the command. A server
        // whose command failed keeps its place on the panel, untracked.
        const failed: string[] = [];
        for (const { server, failure } of results) {
            if (!failure) {
                this.stateManager.trackState(server.attributes.identifier, action);
                continue;
            }
            failed.push(server.attributes.name);
            this._logger.debug(
                `Failed to ${action} server: ${server.attributes.identifier} (${server.attributes.name})`
            );
        }

        const retryAfterSeconds = Math.max(0, ...results.map(({ failure }) => failure?.retryAfterSeconds ?? 0));
        const failureMessage = buildFailureMessage(action, identifier, failed, retryAfterSeconds);
        if (failureMessage) {
            await ephemeralFollowup(componentInteraction, failureMessage);
        }

        if (failed.length === results.length) {
            // Refreshing would send more requests to a panel that is limiting them
            if (retryAfterSeconds > 0) await this.renderPanel(componentInteraction, dbServer.id, failureMessage);
            else await this.refreshStatus(componentInteraction, dbServer.id);
            return;
        }

        const watching = new AbortController();
        try {
            await this.watchUntilComplete(componentInteraction, dbServer, {
                action,
                identifier,
                failureMessage,
                followed: this.followServers(dbServer, watching.signal),
            });
        } finally {
            watching.abort();
            this.stateManager.clearActions(this.stateManager.targets(identifier));
        }
    }

    /** Opens a websocket for each commanded server. The returned set holds the servers now reporting over one. */
    private followServers(dbServer: StoredPterodactylServer, signal: AbortSignal): Set<string> {
        const followed = new Set<string>();
        void mapInBatches(this.stateManager.unfinishedServers(), async (server) => {
            const { identifier } = server.attributes;
            try {
                const socket = await openServerSocket(
                    this.caller,
                    identifier,
                    dbServer.serverUrl,
                    dbServer.apiKey,
                    signal,
                    (reading) => {
                        followed.add(identifier);
                        this.stateManager.observe(server, reading);
                    }
                );
                socket.addEventListener('close', () => followed.delete(identifier));
            } catch (error) {
                this._logger.debug(`No websocket for ${identifier}: ${(error as Error).message}`);
            }
        });
        return followed;
    }

    /**
     * Polls the servers that no websocket is reporting on, one at a time, so the request rate stays the same
     * however many are watched. Renders every change until each commanded server completes or is lost, or the
     * deadline passes.
     */
    private async watchUntilComplete(
        componentInteraction: ButtonInteraction | StringSelectMenuInteraction,
        dbServer: StoredPterodactylServer,
        context: { action: ActionType; identifier: string; failureMessage: string; followed: Set<string> }
    ): Promise<void> {
        const deadline = Date.now() + ACTION_TIMEOUT_MS;
        const servers = this.stateManager.targets(context.identifier);
        const { followed } = context;
        let turn = 0;
        let nextPollAt = 0;
        let lastStates: string[] = [];
        let lastDescription = '';

        while (!this.cancelled) {
            const unfollowed = this.stateManager
                .unfinishedServers()
                .filter(({ attributes }) => !followed.has(attributes.identifier));
            if (unfollowed.length > 0 && Date.now() >= nextPollAt && Date.now() < deadline) {
                nextPollAt = await this.readServer(dbServer, unfollowed[turn++ % unfollowed.length], followed);
            }

            const progress = this.stateManager.progress();
            const pending = progress === 'pending' && Date.now() < deadline;
            const status = pending
                ? this.getActionMessage(context.action, context.identifier)
                : FINAL_PROGRESS_TO_LABEL[progress];

            const description = [context.failureMessage, status].filter(Boolean).join('\n');
            const states = this.stateManager.currentStates(servers);
            const hasChanged =
                description !== lastDescription || states.some((state, index) => state !== lastStates[index]);
            if (hasChanged) {
                await this.renderPanel(componentInteraction, dbServer.id, description, pending);
                lastStates = states;
                lastDescription = description;
            }

            if (!pending) return;
            await delay(Math.min(ACTION_POLL_INTERVAL_MS, deadline - Date.now()));
        }
    }

    /** Shows the last reading of every server, without contacting the panel. */
    private async renderPanel(
        componentInteraction: ButtonInteraction | StringSelectMenuInteraction,
        dbServerId: number,
        description: string,
        disabled: boolean = false
    ): Promise<void> {
        if (this.cancelled) return;
        const servers = this.stateManager.managedServers();
        const resources = this.stateManager.currentResources();
        await componentInteraction.editReply({
            embeds: [buildServerStatusEmbed(servers, resources, description)],
            components: buildServerControlComponents(servers, resources, dbServerId, disabled),
        });
    }

    /** Returns the earliest time for the next read, which is later if the panel is limiting requests. */
    private async readServer(
        dbServer: StoredPterodactylServer,
        server: PterodactylServer,
        followed: Set<string>
    ): Promise<number> {
        const { identifier } = server.attributes;
        const reading = await fetchServerResources(this.caller, identifier, dbServer.serverUrl, dbServer.apiKey);
        // The panel can repeat a reading for 20 seconds, so one from the websocket is newer
        if (!followed.has(identifier)) this.stateManager.observe(server, reading);
        const retryAfterSeconds = 'failure' in reading ? (reading.retryAfterSeconds ?? 0) : 0;
        return Date.now() + retryAfterSeconds * 1000;
    }

    private async baselineServers(dbServer: StoredPterodactylServer, identifier: string): Promise<void> {
        if (this.stateManager.managedServers().length === 0) {
            await this.collectServerInfo(dbServer.serverUrl, dbServer.apiKey);
            return;
        }
        const servers = this.stateManager.targets(identifier);
        await this.fetchResources(servers, dbServer.serverUrl, dbServer.apiKey);
    }

    private async collectServerInfo(url: string, apiKey: string): Promise<ServerSnapshot> {
        const servers = await fetchServers(this.caller, url, apiKey);
        const resources = await this.fetchResources(servers, url, apiKey);
        return { servers, resources };
    }

    private async fetchResources(
        servers: PterodactylServer[],
        url: string,
        apiKey: string
    ): Promise<ResourceReading[]> {
        const resources = await fetchAllServerResources(this.caller, servers, url, apiKey);
        servers.forEach((server, index) => this.stateManager.attachState(server, resources[index]));
        return resources;
    }

    private async refreshStatus(
        componentInteraction: ButtonInteraction | StringSelectMenuInteraction,
        dbServerId: number
    ): Promise<void> {
        try {
            const dbServer = this.findOwnServer(componentInteraction, dbServerId);

            if (!dbServer) {
                return;
            }
            const { servers, resources } = await this.collectServerInfo(dbServer.serverUrl, dbServer.apiKey);
            if (this.cancelled) return;

            const embed = buildServerStatusEmbed(
                servers,
                resources,
                '*Last updated: ' + new Date().toLocaleTimeString() + '*'
            );
            const components = buildServerControlComponents(servers, resources, dbServer.id);

            await componentInteraction.editReply({
                embeds: [embed],
                components: components,
            });
        } catch (error) {
            this._logger.error(error as Error); // TODO: [EXTRAS 4.5] Pass interaction for request correlation
        }
    }
}

function buildFailureMessage(
    action: ActionType,
    identifier: string,
    names: string[],
    retryAfterSeconds: number
): string {
    if (names.length === 0) return '';
    const message =
        identifier === 'all'
            ? `⚠️ Failed to ${action} ${names.length} server(s): ${names.join(', ')}`
            : '❌ Failed to control server.';
    if (retryAfterSeconds === 0) return message;
    return `${message}\nThe panel is limiting requests. Try again in ${retryAfterSeconds}s.`;
}

async function ephemeralFollowup(
    componentInteraction: ButtonInteraction | StringSelectMenuInteraction,
    content: string
): Promise<void> {
    await componentInteraction.followUp({
        content: content,
        ephemeral: true,
    });
}

interface ServerSnapshot {
    servers: PterodactylServer[];
    resources: ResourceReading[];
}
