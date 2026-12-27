import { describe, expect, it, vi } from 'vitest';
import { startWithFunctions } from '@pookiesoft/bongbot-core';

vi.mock('@pookiesoft/bongbot-core', () => ({
    startWithFunctions: vi.fn(),
}));

vi.mock('../src/commands/build_commands.js', () => ({
    default: vi.fn(),
}));

describe('Standalone Bot', () => {
    it('starts through bongbot-core and leaves the stop signals to it', async () => {
        const countHandlers = () => ['SIGINT', 'SIGTERM'].map((signal) => process.listenerCount(signal));
        const before = countHandlers();

        await import('../src/standalone.js');

        expect(startWithFunctions).toHaveBeenCalledWith('PookieSoft', 'BongBot-Ptero', expect.any(Function), [
            'setupCollector',
        ]);
        expect(countHandlers()).toEqual(before);
    });
});
