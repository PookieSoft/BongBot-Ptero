import { describe, it, expect } from 'vitest';
import { parseComponentInteraction } from '../../../../src/commands/pterodactyl/shared/component_id.js';
import type { ButtonInteraction, StringSelectMenuInteraction } from 'discord.js';

describe('parseComponentInteraction', () => {
    it.each(['start', 'stop', 'restart'])('should read a %s button', (action) => {
        expect(parseComponentInteraction(button(`server_control:1:server-123:${action}`))).toEqual({
            dbServerId: '1',
            identifier: 'server-123',
            action,
        });
    });

    it.each(['start', 'stop', 'restart'])('should read a %s menu option', (action) => {
        expect(parseComponentInteraction(menu([`12:server-123:${action}`]))).toEqual({
            dbServerId: '12',
            identifier: 'server-123',
            action,
        });
    });

    it('should read the stop button for all servers', () => {
        expect(parseComponentInteraction(button('server_control:1:all:stop'))).toEqual({
            dbServerId: '1',
            identifier: 'all',
            action: 'stop',
        });
    });
});

function button(customId: string): ButtonInteraction {
    return { isStringSelectMenu: () => false, customId } as unknown as ButtonInteraction;
}

function menu(values: string[]): StringSelectMenuInteraction {
    return { isStringSelectMenu: () => true, values } as unknown as StringSelectMenuInteraction;
}
