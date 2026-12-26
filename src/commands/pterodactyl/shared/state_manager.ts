import { resourcesFrom, FailureReason, PterodactylServer, ResourceReading } from './pterodactyl_api.js';

export enum STATES {
    offline = 'offline',
    starting = 'starting',
    running = 'running',
    stopping = 'stopping',
}

/** Failures that trying again a moment later will not fix. */
const LASTING_FAILURES: readonly FailureReason[] = ['unauthorized', 'not_found'];

export type ActionType = 'start' | 'stop' | 'restart';
export type ActionProgress = 'pending' | 'complete' | 'lost';

/**
 * Manage the state of servers and track updates
 * when using status controls.
 */
export class StateManager {
    private states = new Map<string, State>();

    attachState(server: PterodactylServer, resources: ResourceReading): void {
        /** if a baseline read failed, keep existing state */
        if (!resourcesFrom(resources) && this.states.has(server.attributes.identifier)) return;
        this.states.set(server.attributes.identifier, new State(server, resources));
    }

    managedServers(): PterodactylServer[] {
        const servers: PterodactylServer[] = [];
        this.states.forEach((state) => servers.push(state.server));
        return servers;
    }

    targets(identifier: string): PterodactylServer[] {
        if (identifier === 'all') {
            return this.managedServers();
        }
        const state = this.states.get(identifier);
        return state ? [state.server] : [];
    }

    currentStates(servers: PterodactylServer[]): string[] {
        const states: string[] = [];
        servers.forEach((server) => states.push(this.states.get(server.attributes.identifier)?.getStatus() ?? ''));
        return states;
    }

    currentResources(): ResourceReading[] {
        return [...this.states.values()].map((state) => state.getResources());
    }

    trackState(identifier: string, action: ActionType): void {
        this.states.get(identifier)?.track(action);
    }

    /** Stops watching the targets and makes their last reading the baseline for the next action. */
    clearActions(targets: PterodactylServer[]): void {
        targets.forEach((target) => {
            const state = this.states.get(target.attributes.identifier);
            if (!state) return;
            state.clearAction();
            this.attachState(target, state.getResources());
        });
    }

    observeAll(servers: PterodactylServer[], resources: ResourceReading[]): void {
        servers.forEach((server, index) => this.states.get(server.attributes.identifier)?.observe(resources[index]));
    }

    /** Lost means every unfinished server can no longer be read, so polling again is pointless. */
    progress(): ActionProgress {
        const unfinished = this.unfinished();
        if (unfinished.length === 0) return 'complete';
        return unfinished.every((state) => state.isLost()) ? 'lost' : 'pending';
    }

    unfinishedServers(): PterodactylServer[] {
        return this.unfinished().map((state) => state.server);
    }

    private unfinished(): State[] {
        return [...this.states.values()].filter((state) => state.isWatched() && !state.isComplete());
    }

    flushState(): void {
        this.states.clear();
    }
}

export class State {
    readonly server: PterodactylServer;
    private resources: ResourceReading;

    private startingStatus: string;
    private currentStatus: string;
    private restartDetected = false;

    private currentUptime: number;
    private actionType: ActionType | undefined;

    constructor(server: PterodactylServer, reading: ResourceReading) {
        const resources = resourcesFrom(reading);
        this.server = server;
        this.resources = reading;
        this.startingStatus = resources?.attributes.current_state ?? '';
        this.currentStatus = this.startingStatus;
        this.currentUptime = resources?.attributes.resources.uptime ?? 0;
    }

    getResources(): ResourceReading {
        return this.resources;
    }

    getStatus(): string {
        return this.currentStatus;
    }

    track(action: ActionType): void {
        this.actionType = action;
        this.restartDetected = false;
    }

    clearAction(): void {
        this.actionType = undefined;
    }

    isWatched(): boolean {
        return this.actionType !== undefined;
    }

    /** The uptime check catches a restart that began and finished between two polls. */
    observe(reading: ResourceReading): void {
        const resources = resourcesFrom(reading);
        this.resources = reading;
        if (!resources) {
            return;
        }
        const status = resources.attributes.current_state;
        const uptime = resources.attributes.resources.uptime;
        if (status !== this.startingStatus || uptime < this.currentUptime) {
            this.restartDetected = true;
        }
        this.currentStatus = status;
        this.currentUptime = uptime;
    }

    isLost(): boolean {
        return 'failure' in this.resources && LASTING_FAILURES.includes(this.resources.failure);
    }

    isComplete(): boolean {
        if (!this.actionType) {
            return false;
        }
        if (this.currentStatus !== (this.actionType === 'stop' ? STATES.offline : STATES.running)) {
            return false;
        }
        return this.actionType !== 'restart' || this.restartDetected;
    }
}
