import { type WireEvent } from "./types.ts";
/**
 * Delivery: batched, buffered, backed off, and incapable of crashing the
 * host app (the internal-docs repo's errors-plan.md, "The SDKs"). Disciplines inherited from
 * apps/agent/api.ts and runtime.ts:
 *
 *   - Failures never throw out of the SDK. Everything is caught; the first
 *     failure of each kind logs ONCE and further ones are silent, because
 *     an error tracker that floods the console is nearly as bad as one that
 *     throws.
 *   - Transient failures (network, 5xx, unparseable body) back off
 *     exponentially and the events stay buffered.
 *   - `over_quota` responses stop delivery for an hour, or until the reset
 *     instant the server names if that is sooner. Retrying at once into a
 *     hard cap burns the customer's cycles and our ingest budget for
 *     nothing; waiting for the reset would miss a plan upgrade.
 *   - `key_revoked` (403) disables the SDK for the process lifetime after
 *     one log line naming the fix. A revoked key never becomes an event
 *     black hole or a retry storm.
 *   - `rate_limited` (429) is transient: back off and keep the events.
 *   - A batch that is too large (413, or over MAX_BATCH_BYTES before it is
 *     sent) is halved until it fits. An event that is too large on its own
 *     is dropped and counted, so the events behind it still arrive.
 */
export declare const SEND_TIMEOUT_MS = 10000;
export declare const EXIT_SEND_TIMEOUT_MS = 2000;
export declare const BACKOFF_START_MS = 5000;
export declare const BACKOFF_MAX_MS = 300000;
export declare const QUOTA_PAUSE_MS: number;
/** The intake's body limit (maxErrorsIngestBodyBytes in its errors_parse.go).
 * Checked before sending because the intake refuses a declared length without
 * reading the body, which a client can see as a broken connection, not a 413. */
export declare const MAX_BATCH_BYTES: number;
export interface TransportOptions {
    endpoint: string;
    sdk: string;
    fetchImpl?: typeof fetch;
    now?: () => number;
    log?: (message: string) => void;
}
export declare class Transport {
    private readonly buffer;
    private readonly fetchImpl;
    private readonly now;
    private readonly log;
    private backoffMs;
    private batchSize;
    private nextAttemptAt;
    private pausedUntil;
    private disabled;
    private loggedKinds;
    private inFlight;
    private readonly options;
    constructor(options: TransportOptions);
    enqueue(event: WireEvent): void;
    /** Sends what is due. Serialized: one delivery in flight at a time, so a
     * burst of captures becomes one batch, not a request per event. */
    flush(): Promise<void>;
    flushAtExit(): void;
    private logOnce;
    private deliver;
    private shrinkOrDrop;
    private pauseUntil;
    private backOff;
}
