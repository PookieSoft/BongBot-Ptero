import { Caller, HttpError } from '@pookiesoft/bongbot-core';

const MAX_CONCURRENT_REQUESTS = 5;

export async function fetchServers(caller: Caller, serverUrl: string, apiKey: string): Promise<PterodactylServer[]> {
    await caller.validateServerSSRF(serverUrl);
    const headers = buildHeaders(apiKey);
    const json: ApiResponse<PterodactylServer> = await caller.get(serverUrl, '/api/client', null, headers);
    return json.data;
}

/** Never throws. A failure carries only its reason, because error messages can hold the panel's response. */
export async function fetchServerResources(
    caller: Caller,
    identifier: string,
    serverUrl: string,
    apiKey: string
): Promise<ResourceReading> {
    try {
        await caller.validateServerSSRF(serverUrl);
    } catch {
        return { failure: 'address_rejected' };
    }

    try {
        const headers = buildHeaders(apiKey);
        const resources = await caller.get(serverUrl, `/api/client/servers/${identifier}/resources`, null, headers);
        return resources ?? { failure: 'unknown' };
    } catch (error) {
        return { failure: failureReason(error) };
    }
}

export async function fetchAllServerResources(
    caller: Caller,
    servers: PterodactylServer[],
    serverUrl: string,
    apiKey: string
): Promise<ResourceReading[]> {
    return mapInBatches(servers, (server) =>
        fetchServerResources(caller, server.attributes.identifier, serverUrl, apiKey)
    );
}

/** Runs a request for every item, waiting for each batch to finish before starting the next. */
export async function mapInBatches<T, R>(items: T[], request: (item: T) => Promise<R>): Promise<R[]> {
    const results: R[] = [];
    for (let start = 0; start < items.length; start += MAX_CONCURRENT_REQUESTS) {
        const batch = items.slice(start, start + MAX_CONCURRENT_REQUESTS);
        results.push(...(await Promise.all(batch.map(request))));
    }
    return results;
}

export async function sendServerCommand(
    caller: Caller,
    identifier: string,
    signal: 'start' | 'stop' | 'restart',
    serverUrl: string,
    apiKey: string
): Promise<boolean> {
    try {
        await caller.validateServerSSRF(serverUrl);
        const headers = buildHeaders(apiKey);
        await caller.post(serverUrl, `/api/client/servers/${identifier}/power`, headers, { signal });
        return true;
    } catch {
        return false;
    }
}

export function resourcesFrom(reading: ResourceReading): ServerResources | undefined {
    return 'attributes' in reading ? reading : undefined;
}

function failureReason(error: unknown): FailureReason {
    if (error instanceof HttpError) {
        if (error.status === 401 || error.status === 403) return 'unauthorized';
        return error.status === 404 ? 'not_found' : 'unknown';
    }
    // fetch throws a TypeError when it cannot connect or loses the connection
    return error instanceof TypeError ? 'network' : 'unknown';
}

function buildHeaders(apiKey: string): { [key: string]: string } {
    return {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
    };
}

export interface PterodactylServer {
    attributes: {
        identifier: string;
        name: string;
        description: string;
    };
}

export interface ServerResources {
    attributes: {
        current_state: string;
        resources: {
            memory_bytes: number;
            cpu_absolute: number;
            disk_bytes: number;
            uptime: number;
        };
    };
}

export type FailureReason = 'unauthorized' | 'not_found' | 'address_rejected' | 'network' | 'unknown';

export interface ResourceFailure {
    failure: FailureReason;
}

export type ResourceReading = ServerResources | ResourceFailure;

interface ApiResponse<T> {
    data: T[];
}
