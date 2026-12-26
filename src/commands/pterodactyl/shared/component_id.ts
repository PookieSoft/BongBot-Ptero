import type { ButtonInteraction, StringSelectMenuInteraction } from 'discord.js';
import type { ActionType } from './state_manager.js';

const BUTTON_PREFIX = 'server_control:';

/**
 * Reads the request from a button's custom ID (`server_control:<dbServerId>:<identifier>:<action>`)
 * or a menu's selected value (the same without the prefix). Returns undefined if it is malformed.
 */
export function parseComponentInteraction(
    componentInteraction: ButtonInteraction | StringSelectMenuInteraction
): ComponentRequest | undefined {
    if (componentInteraction.isStringSelectMenu()) {
        return parseRequest(componentInteraction.values[0] ?? '');
    }
    const { customId } = componentInteraction;
    if (!customId.startsWith(BUTTON_PREFIX)) return undefined;
    return parseRequest(customId.slice(BUTTON_PREFIX.length));
}

function parseRequest(value: string): ComponentRequest | undefined {
    const parts = value.split(':');
    if (parts.length !== 3) return undefined;

    const [dbServerId, identifier, action] = parts;
    if (!identifier) return undefined;

    return { dbServerId, identifier, action: action as ActionType };
}

export interface ComponentRequest {
    dbServerId: string;
    identifier: string;
    action: ActionType;
}
