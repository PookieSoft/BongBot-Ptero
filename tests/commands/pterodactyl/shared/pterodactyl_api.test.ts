import { vi, describe, it, expect, beforeEach } from 'vitest';
import { HttpError } from '@pookiesoft/bongbot-core';
import { fetchServerResources } from '../../../../src/commands/pterodactyl/shared/pterodactyl_api.js';
import type { Caller } from '@pookiesoft/bongbot-core';
import type { ServerResources } from '../../../../src/commands/pterodactyl/shared/pterodactyl_api.js';

const SERVER_URL = 'https://panel.example.com';
const API_KEY = 'secret-api-key';
const RESOURCES: ServerResources = {
    attributes: {
        current_state: 'running',
        resources: { memory_bytes: 0, cpu_absolute: 0, disk_bytes: 0, uptime: 0 },
    },
};

const validateServerSSRF = vi.fn();
const get = vi.fn();
const caller = { validateServerSSRF, get } as unknown as Caller;

describe('fetchServerResources', () => {
    beforeEach(() => {
        validateServerSSRF.mockReset().mockResolvedValue(undefined);
        get.mockReset().mockResolvedValue(RESOURCES);
    });

    it('should return the resources the panel sends', async () => {
        expect(await fetchResources()).toEqual(RESOURCES);
    });

    it.each([
        ['unauthorized', 'a 401 response', new HttpError(401, `Unauthenticated ${API_KEY}`)],
        ['unauthorized', 'a 403 response', new HttpError(403, 'Forbidden')],
        ['not_found', 'a 404 response', new HttpError(404, 'Not Found')],
        ['unknown', 'a 500 response', new HttpError(500, 'Server Error')],
        ['network', 'a failed connection', new TypeError('fetch failed')],
        ['unknown', 'an unreadable body', new SyntaxError('Unexpected token')],
    ])('should report only "%s" for %s', async (failure, _label, error) => {
        get.mockRejectedValue(error);

        expect(await fetchResources()).toEqual({ failure });
    });

    it.each([
        ['as long as the panel asks', 20, 20],
        ['five seconds when the panel does not say', undefined, 5],
    ])('should report a 429 response with a wait of %s', async (_label, retryAfter, retryAfterSeconds) => {
        get.mockRejectedValue(new HttpError(429, 'Too Many Requests', retryAfter));

        expect(await fetchResources()).toEqual({ failure: 'rate_limited', retryAfterSeconds });
    });

    it('should give up on a panel that has not answered after 10 seconds', async () => {
        const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort(new Error('Timed out')));
        get.mockImplementation(async (...args) => {
            const signal: AbortSignal | undefined = args[5];
            signal?.throwIfAborted();
            return RESOURCES;
        });

        expect(await fetchResources()).toEqual({ failure: 'unknown' });
        expect(timeout).toHaveBeenCalledWith(10000);
        timeout.mockRestore();
    });

    it('should report an empty response as an unknown failure', async () => {
        get.mockResolvedValue(null);

        expect(await fetchResources()).toEqual({ failure: 'unknown' });
    });

    it('should report a rejected address without contacting the panel', async () => {
        validateServerSSRF.mockRejectedValue(new Error('Server URL resolves to a private or reserved IP address.'));

        expect(await fetchResources()).toEqual({ failure: 'address_rejected' });
        expect(get).not.toHaveBeenCalled();
    });
});

function fetchResources() {
    return fetchServerResources(caller, 'server-123', SERVER_URL, API_KEY);
}
