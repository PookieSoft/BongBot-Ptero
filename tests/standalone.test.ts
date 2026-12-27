import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import { startWithFunctions } from '@pookiesoft/bongbot-core';

const { order, bot, close } = vi.hoisted(() => {
    const order: string[] = [];
    return {
        order,
        bot: { destroy: vi.fn(async () => void order.push('disconnect')), logger: { error: vi.fn() } },
        close: vi.fn(async () => void order.push('close')),
    };
});

vi.mock('@pookiesoft/bongbot-core', () => ({
    startWithFunctions: vi.fn(async () => bot),
}));

vi.mock('../src/commands/pterodactyl/master.js', () => ({ default: { close } }));

vi.mock('../src/commands/build_commands.js', () => ({
    default: vi.fn(),
}));

describe('Standalone Bot', () => {
    // Spied on in every test, so the real test process never gets these handlers
    let once: MockInstance<typeof process.once>;

    beforeEach(() => {
        once = vi.spyOn(process, 'once').mockReturnValue(process);
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('should have called bongbot-core with the correct arguments', async () => {
        await import('../src/standalone.js');

        expect(startWithFunctions).toHaveBeenCalledWith('PookieSoft', 'BongBot-Ptero', expect.any(Function), [
            'setupCollector',
        ]);
    });

    it.each(['SIGINT', 'SIGTERM'])('closes the command, then disconnects and exits on %s', async (signal) => {
        order.length = 0;
        const exit = vi.spyOn(process, 'exit').mockImplementation((() => order.push('exit')) as any);
        vi.resetModules();
        await import('../src/standalone.js');
        const stop = once.mock.calls.find(([event]) => event === signal)?.[1];

        await stop?.();

        expect(order).toEqual(['close', 'disconnect', 'exit']);
        expect(exit).toHaveBeenCalledWith(0);
    });

    it.each([
        ['closing the command', close],
        ['disconnecting', bot.destroy],
    ])('still exits when %s fails', async (_label, step) => {
        const error = new Error('failed');
        step.mockRejectedValueOnce(error);
        const exit = vi.spyOn(process, 'exit').mockImplementation((() => {}) as any);
        vi.resetModules();
        await import('../src/standalone.js');

        await once.mock.calls.find(([event]) => event === 'SIGTERM')?.[1]();

        expect(bot.logger.error).toHaveBeenCalledWith(error);
        expect(bot.destroy).toHaveBeenCalled();
        expect(exit).toHaveBeenCalledWith(0);
    });
});
