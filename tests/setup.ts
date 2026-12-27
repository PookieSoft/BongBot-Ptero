import { server } from './mocks/server.js';
import { vi } from 'vitest';

vi.mock('fs', () => ({
    readFileSync: vi.fn(),
}));

// Test files share a module cache, so without this a file could get the modules another file loaded with its mocks
vi.resetModules();

beforeAll(() => server.listen({ onUnhandledFrame: 'bypass' }));
afterEach(() => server.resetHandlers());
afterAll(() => {
    server.close();
});
