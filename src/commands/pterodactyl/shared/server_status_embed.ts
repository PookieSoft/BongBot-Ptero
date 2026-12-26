import { EmbedBuilder } from 'discord.js';
import { resourcesFrom, FailureReason, PterodactylServer, ResourceReading } from './pterodactyl_api.js';
import { STATES } from './state_manager.js';

const FAILURE_REASON_TO_LABEL: Record<FailureReason, string> = {
    unauthorized: 'The panel refused the API key.',
    not_found: 'The panel could not find this server.',
    address_rejected: "The panel's address was rejected or could not be found.",
    network: 'Could not reach the panel.',
    rate_limited: 'The panel is limiting requests.',
    unknown: 'The panel did not return a usable status.',
};

export function buildServerStatusEmbed(
    servers: PterodactylServer[],
    resources: ResourceReading[],
    description?: string
): EmbedBuilder {
    const embed = new EmbedBuilder()
        .setColor('#0099ff') // TODO: [TECHNICAL_DEBT 3.3] Extract to shared EMBED_COLORS constant (duplicated in list_servers.ts)
        .setTitle('🎮 Game Server Status')
        .setTimestamp();

    if (description) {
        embed.setDescription(description);
    }

    servers.forEach((server, index) => {
        embed.addFields({
            name: server.attributes.name,
            value: formatServerField(resources[index]),
            inline: false,
        });
    });

    return embed;
}

function formatServerField(reading: ResourceReading): string {
    const resource = resourcesFrom(reading);
    const state = resource?.attributes.current_state || 'unknown';
    const statusEmoji = getStatusEmoji(state);

    let value = `${statusEmoji} **Status:** ${state}`;

    if (resource && state === 'running') {
        const res = resource.attributes.resources;
        const memoryMB = formatBytes(res.memory_bytes);
        const cpuPercent = res.cpu_absolute.toFixed(1);
        const uptime = formatUptime(res.uptime);

        value += `\n💾 **Memory:** ${memoryMB} MB`;
        value += `\n⚡ **CPU:** ${cpuPercent}%`;
        value += `\n⏱️ **Uptime:** ${uptime}`;
    }

    if ('failure' in reading) {
        value += `\n⚠️ ${FAILURE_REASON_TO_LABEL[reading.failure]}`;
    }

    return value;
}

// TODO: [TECHNICAL_DEBT 3.7] Extract state strings to a shared SERVER_STATES constant with a ServerState type
function getStatusEmoji(state: string): string {
    switch (state) {
        case STATES.running:
            return '🟢';
        case STATES.starting:
            return '🟡';
        case STATES.stopping:
            return '🟠';
        case STATES.offline:
            return '🔴';
        default:
            return '⚪';
    }
}

function formatBytes(bytes: number): string {
    return (bytes / 1024 / 1024).toFixed(0);
}

function formatUptime(milliseconds: number): string {
    const minutes = Math.floor(milliseconds / 60000);
    const hours = Math.floor(minutes / 60);

    if (hours > 0) {
        return `${hours}h ${minutes % 60}m`;
    }
    return `${minutes}m`;
}
