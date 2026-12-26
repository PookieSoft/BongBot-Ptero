import type { ButtonInteraction, StringSelectMenuInteraction } from 'discord.js';
import type { ActionType } from './state_manager.js';

const CONTROL_PATTERN = /^server_control:([1-9]\d*):([^:]+):(start|stop|restart)$/;

/** Returns undefined if the control is malformed. */
export function parseComponentInteraction(
    componentInteraction: ButtonInteraction | StringSelectMenuInteraction
): ComponentRequest | undefined {
    const match = CONTROL_PATTERN.exec(controlValue(componentInteraction));
    if (!match) return undefined;

    const [, dbServerId, identifier, action] = match;
    // The panel only offers stop for every server at once
    if (identifier === 'all' && action !== 'stop') return undefined;

    return { dbServerId: Number(dbServerId), identifier, action: action as ActionType };
}

/** Menu options omit the prefix that button IDs carry, so this adds it to give both one format. */
export function controlValue(componentInteraction: ButtonInteraction | StringSelectMenuInteraction): string {
    return componentInteraction.isStringSelectMenu()
        ? `server_control:${componentInteraction.values[0]}`
        : componentInteraction.customId;
}

export interface ComponentRequest {
    dbServerId: number;
    identifier: string;
    action: ActionType;
}
