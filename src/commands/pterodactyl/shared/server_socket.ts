import { buildHeaders, ServerResources } from './pterodactyl_api.js';
import type { Caller } from '@pookiesoft/bongbot-core';

/** Follows a server over Pterodactyl's websocket until the socket closes. Throws if it cannot connect. */
export async function openServerSocket(
    caller: Caller,
    identifier: string,
    serverUrl: string,
    apiKey: string,
    signal: AbortSignal,
    onReading: (reading: ServerResources) => void
): Promise<WebSocket> {
    await caller.validateServerSSRF(serverUrl);
    const path = `/api/client/servers/${identifier}/websocket`;
    const { data } = await caller.get(serverUrl, path, null, buildHeaders(apiKey), 'json', signal);
    // The server's node refuses connections that do not come from its panel's address
    const socket = await caller.openWebSocket(data.socket, { Origin: new URL(serverUrl).origin }, signal);

    socket.addEventListener('message', (message) => {
        const { event, args } = JSON.parse(message.data);
        if (event === 'stats') {
            const { state, ...resources } = JSON.parse(args[0]);
            onReading({ attributes: { current_state: state, resources } });
        }
    });
    socket.send(JSON.stringify({ event: 'auth', args: [data.token] }));
    return socket;
}
