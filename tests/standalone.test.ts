import { afterEach, describe, expect, it, vi } from 'vitest';
import { startWithFunctions } from '@pookiesoft/bongbot-core';

vi.mock('@pookiesoft/bongbot-core', () => ({
    startWithFunctions: vi.fn(),
}));

vi.mock('../src/commands/build_commands.js', () => ({
    default: vi.fn(),
}));

describe('Standalone Bot', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('starts through bongbot-core and leaves the stop signals to it', async () => {
        const once = vi.spyOn(process, 'once').mockReturnValue(process);

        await import('../src/standalone.js');

        expect(startWithFunctions).toHaveBeenCalledWith('PookieSoft', 'BongBot-Ptero', expect.any(Function), [
            'setupCollector',
        ]);
        expect(once).not.toHaveBeenCalled();
    });
});
