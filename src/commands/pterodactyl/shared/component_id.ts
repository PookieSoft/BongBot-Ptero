import type { ButtonInteraction, StringSelectMenuInteraction } from 'discord.js';
import type { ActionType } from './state_manager.js';

/** Reads the request from a button's custom ID or a menu's selected value. */
export function parseComponentInteraction(
    componentInteraction: ButtonInteraction | StringSelectMenuInteraction
): ComponentRequest {
    if (componentInteraction.isStringSelectMenu()) {
        const [dbServerId, identifier, action] = componentInteraction.values[0].split(':');
        return { dbServerId, identifier, action: action as ActionType };
    }
    const [, dbServerId, identifier, action] = componentInteraction.customId.split(':');
    return { dbServerId, identifier, action: action as ActionType };
}

export interface ComponentRequest {
    dbServerId: string;
    identifier: string;
    action: ActionType;
}
