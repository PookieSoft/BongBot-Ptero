import { Caller, HttpError } from '@pookiesoft/bongbot-core';

const MAX_CONCURRENT_REQUESTS = 5;
/** Updates wait for each status read, so one that hangs must not hold them up for long. */
const READ_TIMEOUT_MS = 10000;
/** Used when a rate limited response does not say how long to wait. */
const DEFAULT_RETRY_AFTER_SECONDS = 5;
/** A command is reported as failed instead of waiting longer than this. */
const MAX_COMMAND_WAIT_SECONDS = 15;

export async function fetchServers(caller: Caller, serverUrl: string, apiKey: string): Promise<PterodactylServer[]> {
    await caller.validateServerSSRF(serverUrl);
    const headers = buildHeaders(apiKey);
    const json: ApiResponse<PterodactylServer> = await caller.get(serverUrl, '/api/client', null, headers);
    return json.data;
}

/** Includes `*` when the user owns the server or is an administrator. */
export async function fetchPermissions(
    caller: Caller,
    identifier: string,
    serverUrl: string,
    apiKey: string
): Promise<string[]> {
    await caller.validateServerSSRF(serverUrl);
    const { meta } = await caller.get(serverUrl, `/api/client/servers/${identifier}`, null, buildHeaders(apiKey));
    return meta.user_permissions;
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
        const path = `/api/client/servers/${identifier}/resources`;
        const signal = AbortSignal.timeout(READ_TIMEOUT_MS);
        const resources = await caller.get(serverUrl, path, null, headers, 'json', signal);
        return resources ?? { failure: 'unknown' };
    } catch (error) {
        return requestFailure(error);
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

/** Returns undefined once the panel accepts the command. Sends a limited command once more if the wait is short. */
export async function sendServerCommand(
    caller: Caller,
    identifier: string,
    signal: 'start' | 'stop' | 'restart',
    serverUrl: string,
    apiKey: string
): Promise<RequestFailure | undefined> {
    const send = async () => {
        try {
            await caller.validateServerSSRF(serverUrl);
            const headers = buildHeaders(apiKey);
            await caller.post(serverUrl, `/api/client/servers/${identifier}/power`, headers, { signal });
        } catch (error) {
            return requestFailure(error);
        }
    };

    const failure = await send();
    const waitSeconds = failure?.retryAfterSeconds;
    if (waitSeconds === undefined || waitSeconds > MAX_COMMAND_WAIT_SECONDS) return failure;
    await delay(waitSeconds * 1000);
    return send();
}

export function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

export function resourcesFrom(reading: ResourceReading): ServerResources | undefined {
    return 'attributes' in reading ? reading : undefined;
}

function requestFailure(error: unknown): RequestFailure {
    if (error instanceof HttpError) {
        if (error.status === 429) {
            const retryAfterSeconds = error.retryAfterSeconds ?? DEFAULT_RETRY_AFTER_SECONDS;
            return { failure: 'rate_limited', retryAfterSeconds };
        }
        if (error.status === 401 || error.status === 403) return { failure: 'unauthorized' };
        return { failure: error.status === 404 ? 'not_found' : 'unknown' };
    }
    // fetch throws a TypeError when it cannot connect or loses the connection
    return { failure: error instanceof TypeError ? 'network' : 'unknown' };
}

export function buildHeaders(apiKey: string): { [key: string]: string } {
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
        server_owner: boolean;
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

export type FailureReason = 'unauthorized' | 'not_found' | 'address_rejected' | 'network' | 'rate_limited' | 'unknown';

export interface RequestFailure {
    failure: FailureReason;
    retryAfterSeconds?: number;
}

export type ResourceReading = ServerResources | RequestFailure;

interface ApiResponse<T> {
    data: T[];
}
