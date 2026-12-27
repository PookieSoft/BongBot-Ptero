import { vi } from 'vitest';

/** Stands in for the socket that Caller.openWebSocket returns. */
export class FakeSocket extends EventTarget {
    send = vi.fn();
    close = vi.fn(() => this.dispatchEvent(new Event('close')));

    receive(data: string) {
        this.dispatchEvent(new MessageEvent('message', { data }));
    }

    receiveStats(stats: object) {
        this.receive(JSON.stringify({ event: 'stats', args: [JSON.stringify(stats)] }));
    }
}
