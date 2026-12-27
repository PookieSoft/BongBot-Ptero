import { vi, describe, it, expect, beforeEach } from 'vitest';
import { openServerSocket } from '../../../../src/commands/pterodactyl/shared/server_socket.js';
import type { Caller } from '@pookiesoft/bongbot-core';

const SERVER_URL = 'https://panel.example.com';
const SOCKET_URL = 'wss://node.example.com/api/servers/uuid/ws';

class FakeSocket extends EventTarget {
    send = vi.fn();
    close = vi.fn();

    receive(data: string) {
        this.dispatchEvent(new MessageEvent('message', { data }));
    }
}

const validateServerSSRF = vi.fn();
const get = vi.fn();
const openWebSocket = vi.fn();
const caller = { validateServerSSRF, get, openWebSocket } as unknown as Caller;
const { signal } = new AbortController();

describe('openServerSocket', () => {
    const onReading = vi.fn();
    let socket: FakeSocket;

    beforeEach(async () => {
        vi.resetAllMocks();
        socket = new FakeSocket();
        get.mockResolvedValue({ data: { token: 'socket-token', socket: SOCKET_URL } });
        openWebSocket.mockResolvedValue(socket);
        await openServerSocket(caller, 'server-1', SERVER_URL, 'api-key', signal, onReading);
    });

    it('should connect to the address the panel gives and send its token', () => {
        const headers = expect.objectContaining({ Authorization: 'Bearer api-key' });
        const path = '/api/client/servers/server-1/websocket';
        expect(get).toHaveBeenCalledWith(SERVER_URL, path, null, headers, 'json', signal);
        expect(openWebSocket).toHaveBeenCalledWith(SOCKET_URL, { Origin: SERVER_URL }, signal);
        expect(socket.send.mock.calls).toEqual([['{"event":"auth","args":["socket-token"]}']]);
    });

    it('should not ask a rejected panel address for a token', async () => {
        validateServerSSRF.mockRejectedValue(new Error('Not allowed'));
        get.mockClear();

        await expect(openServerSocket(caller, 'server-1', SERVER_URL, 'api-key', signal, onReading)).rejects.toThrow(
            'Not allowed'
        );

        expect(get).not.toHaveBeenCalled();
    });

    it('should report the stats it receives as a reading', () => {
        const resources = { memory_bytes: 1, cpu_absolute: 2, disk_bytes: 3, uptime: 4 };

        socket.receive(JSON.stringify({ event: 'stats', args: [JSON.stringify({ ...resources, state: 'running' })] }));

        expect(onReading.mock.calls).toEqual([[{ attributes: { current_state: 'running', resources } }]]);
    });

    it('should ask for stats when the state changes', () => {
        socket.send.mockClear();

        socket.receive(JSON.stringify({ event: 'status', args: ['stopping'] }));

        expect(socket.send.mock.calls).toEqual([['{"event":"send stats","args":[]}']]);
    });

    it.each([
        ['the token is refused', JSON.stringify({ event: 'jwt error', args: ['jwt: missing connect permission'] })],
        ['a message cannot be read', 'not json'],
    ])('should close the socket when %s', (_label, message) => {
        socket.receive(message);

        expect(socket.close).toHaveBeenCalled();
    });

    it('should ignore events it has no use for', () => {
        socket.receive(JSON.stringify({ event: 'console output', args: ['Server started'] }));

        expect(onReading).not.toHaveBeenCalled();
        expect(socket.close).not.toHaveBeenCalled();
    });
});
