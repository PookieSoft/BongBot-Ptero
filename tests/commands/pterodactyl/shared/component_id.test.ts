import { describe, it, expect } from 'vitest';
import { parseComponentInteraction } from '../../../../src/commands/pterodactyl/shared/component_id.js';
import type { ButtonInteraction, StringSelectMenuInteraction } from 'discord.js';

describe('parseComponentInteraction', () => {
    it.each(['start', 'stop', 'restart'])('should read a %s button', (action) => {
        expect(parseComponentInteraction(button(`server_control:1:server-123:${action}`))).toEqual({
            dbServerId: 1,
            identifier: 'server-123',
            action,
        });
    });

    it.each(['start', 'stop', 'restart'])('should read a %s menu option', (action) => {
        expect(parseComponentInteraction(menu([`12:server-123:${action}`]))).toEqual({
            dbServerId: 12,
            identifier: 'server-123',
            action,
        });
    });

    it('should read the stop button for all servers', () => {
        expect(parseComponentInteraction(button('server_control:1:all:stop'))).toEqual({
            dbServerId: 1,
            identifier: 'all',
            action: 'stop',
        });
    });

    it('should reject a menu with no selected value', () => {
        expect(parseComponentInteraction(menu([]))).toBeUndefined();
    });

    it.each([
        ['another prefix', 'other_control:1:server-123:stop'],
        ['no prefix', '1:server-123:stop'],
        ['no action', 'server_control:1:server-123'],
        ['an extra field', 'server_control:1:server-123:stop:now'],
        ['an empty identifier', 'server_control:1::stop'],
        ['an empty ID', ''],
    ])('should reject a button with %s', (_label, customId) => {
        expect(parseComponentInteraction(button(customId))).toBeUndefined();
    });

    it.each([
        ['no action', '1:server-123'],
        ['an extra field', '1:server-123:stop:now'],
        ['an empty identifier', '1::stop'],
        ['an empty value', ''],
    ])('should reject a menu option with %s', (_label, value) => {
        expect(parseComponentInteraction(menu([value]))).toBeUndefined();
    });

    it.each(['', 'abc', '1abc', '0', '-1', '1.5', ' 1', '9007199254740992'])(
        'should reject the database ID "%s"',
        (dbServerId) => {
            expect(parseComponentInteraction(menu([`${dbServerId}:server-123:stop`]))).toBeUndefined();
        }
    );

    it.each(['kill', 'STOP', 'toString', ''])('should reject the action "%s"', (action) => {
        expect(parseComponentInteraction(menu([`1:server-123:${action}`]))).toBeUndefined();
    });

    it.each(['start', 'restart'])('should reject %s for all servers', (action) => {
        expect(parseComponentInteraction(button(`server_control:1:all:${action}`))).toBeUndefined();
    });
});

function button(customId: string): ButtonInteraction {
    return { isStringSelectMenu: () => false, customId } as unknown as ButtonInteraction;
}

function menu(values: string[]): StringSelectMenuInteraction {
    return { isStringSelectMenu: () => true, values } as unknown as StringSelectMenuInteraction;
}
