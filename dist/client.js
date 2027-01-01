var __rewriteRelativeImportExtension = (this && this.__rewriteRelativeImportExtension) || function (path, preserveJsx) {
    if (typeof path === "string" && /^\.\.?\//.test(path)) {
        return path.replace(/\.(tsx)$|((?:\.d)?)((?:\.[^./]+?)?)\.([cm]?)ts$/i, function (m, tsx, d, ext, cm) {
            return tsx ? preserveJsx ? ".jsx" : ".js" : d && (!ext || !cm) ? m : (d + ext + "." + cm.toLowerCase() + "js");
        });
    }
    return path;
};
import { EventBuffer } from "./buffer.js";
import { MAX_EVENTS_PER_BATCH } from "./types.js";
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
export const SEND_TIMEOUT_MS = 10_000;
export const EXIT_SEND_TIMEOUT_MS = 2_000;
export const BACKOFF_START_MS = 5_000;
export const BACKOFF_MAX_MS = 300_000;
export const QUOTA_PAUSE_MS = 60 * 60_000;
/** The intake's body limit (maxErrorsIngestBodyBytes in its errors_parse.go).
 * Checked before sending because the intake refuses a declared length without
 * reading the body, which a client can see as a broken connection, not a 413. */
export const MAX_BATCH_BYTES = 16 * 1024 * 1024;
function fitsBatchLimit(body) {
    return body.length * 3 <= MAX_BATCH_BYTES || new TextEncoder().encode(body).length <= MAX_BATCH_BYTES;
}
const EXIT_SENDER = `
const { endpoint, sdk, droppedClient, events, batchSize, maxBytes, timeoutMs } = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
setTimeout(() => process.kill(process.pid, "SIGKILL"), timeoutMs);
const send = async (batch, dropped) => {
  const body = JSON.stringify({ sdk, droppedClient: dropped, events: batch });
  if (Buffer.byteLength(body) <= maxBytes) {
    const response = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json" }, body });
    if (response.status !== 413) return;
  }
  if (batch.length < 2) return;
  const half = Math.floor(batch.length / 2);
  await Promise.allSettled([send(batch.slice(0, half), dropped), send(batch.slice(half), 0)]);
};
const sends = [];
for (let i = 0; i < events.length; i += batchSize) sends.push(send(events.slice(i, i + batchSize), i === 0 ? droppedClient : 0));
Promise.allSettled(sends).then(() => process.exit(0));
`;
const MAX_ENV_LENGTH = 100_000;
const SENDER_MARK = "REALUPTIME_ERRORS_SENDER";
const NODE_BINARY = /^(.*[\\/])node(?:js)?[\d.-]*(?:\.exe)?$/i;
const NETWORK_FLAG = /^--(?:(?:no-)?use-(?:env-proxy|system-ca|openssl-ca|bundled-ca)|tls-(?:min|max)-v1\.\d|(?:dns-result-order|tls-cipher-list|openssl-config)=[^"']+)$/;
let childProcess = null;
function loadChildProcess() {
    const proc = globalThis.process;
    if (childProcess || !proc?.versions?.node || proc.versions.bun)
        return;
    const name = "node:child_process";
    if (proc.getBuiltinModule) {
        childProcess = proc.getBuiltinModule(name) ?? null;
        return;
    }
    import(__rewriteRelativeImportExtension(/* webpackIgnore: true */ /* @vite-ignore */ name)).then((loaded) => {
        childProcess = loaded;
    }, () => { });
}
export class Transport {
    buffer = new EventBuffer();
    fetchImpl;
    now;
    log;
    backoffMs = 0;
    batchSize = MAX_EVENTS_PER_BATCH;
    nextAttemptAt = 0;
    pausedUntil = 0;
    disabled = false;
    loggedKinds = new Set();
    inFlight = null;
    // Explicit fields, not parameter properties: strip-only TS mode (the
    // probe runtime) cannot execute parameter properties.
    options;
    constructor(options) {
        this.options = options;
        // A bare `fetch` reference called as `this.fetchImpl(...)` loses its
        // window binding and throws "Illegal invocation" in every browser (Node
        // does not care, which is why server-side use and the mocked tests never
        // saw it). Bind explicitly.
        this.fetchImpl = options.fetchImpl ?? ((...args) => fetch(...args));
        this.now = options.now ?? Date.now;
        this.log = options.log ?? ((message) => console.error(message));
        loadChildProcess();
    }
    enqueue(event) {
        if (this.disabled)
            return;
        this.buffer.push(event);
        void this.flush();
    }
    /** Sends what is due. Serialized: one delivery in flight at a time, so a
     * burst of captures becomes one batch, not a request per event. */
    flush() {
        if (this.inFlight)
            return this.inFlight;
        this.inFlight = this.deliver().finally(() => {
            this.inFlight = null;
        });
        return this.inFlight;
    }
    flushAtExit() {
        if (this.disabled || !childProcess || this.options.fetchImpl)
            return;
        if (this.buffer.length === 0 || this.now() < this.pausedUntil)
            return;
        const { env: inherited, execArgv, execPath } = globalThis.process;
        const directory = NODE_BINARY.exec(execPath)?.[1];
        if (!directory || inherited[SENDER_MARK])
            return;
        const { NODE_OPTIONS: nodeOptions = "", ...others } = inherited;
        const env = Object.fromEntries(Object.entries(others).filter(([, value]) => value && value.length < MAX_ENV_LENGTH));
        env[SENDER_MARK] = "1";
        const flags = [...nodeOptions.split(/\s+/), ...execArgv].filter((flag) => NETWORK_FLAG.test(flag));
        const events = this.buffer.peekBatch(this.buffer.length);
        const input = JSON.stringify({
            endpoint: this.options.endpoint,
            sdk: this.options.sdk,
            droppedClient: this.buffer.takeDropped(),
            events,
            batchSize: this.batchSize,
            maxBytes: MAX_BATCH_BYTES,
            timeoutMs: EXIT_SEND_TIMEOUT_MS,
        });
        this.disabled = true;
        const spawnSync = childProcess.spawnSync;
        const send = (cwd) => spawnSync(execPath, [...flags, "-e", EXIT_SENDER], {
            cwd,
            env,
            input,
            killSignal: "SIGKILL",
            stdio: ["pipe", "ignore", "ignore"],
            timeout: EXIT_SEND_TIMEOUT_MS,
            windowsHide: true,
        });
        if (send().status)
            send(directory);
    }
    logOnce(kind, message) {
        if (this.loggedKinds.has(kind))
            return;
        this.loggedKinds.add(kind);
        this.log(`[realuptime-errors] ${message}`);
    }
    async deliver() {
        while (this.buffer.length > 0) {
            const now = this.now();
            if (this.disabled || now < this.nextAttemptAt || now < this.pausedUntil)
                return;
            const events = this.buffer.peekBatch(this.batchSize);
            const droppedClient = this.buffer.takeDropped();
            const batch = { sdk: this.options.sdk, droppedClient, events };
            let response;
            try {
                const payload = JSON.stringify(batch);
                if (!fitsBatchLimit(payload)) {
                    this.shrinkOrDrop(events.length, droppedClient);
                    // Without a request this loop would end before flush() has stored
                    // inFlight, and an event captured in the same tick would wait.
                    await null;
                    continue;
                }
                response = await this.fetchImpl(this.options.endpoint, {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: payload,
                    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
                });
            }
            catch {
                this.buffer.restoreDropped(droppedClient);
                this.backOff("network", "cannot reach the ingest endpoint; buffering and retrying");
                return;
            }
            if (response.ok) {
                this.buffer.commit(events.length);
                this.batchSize = Math.min(this.batchSize * 2, MAX_EVENTS_PER_BATCH);
                this.backoffMs = 0;
                this.nextAttemptAt = 0;
                let body = null;
                try {
                    body = (await response.json());
                }
                catch {
                    body = null;
                }
                if (body?.overQuota) {
                    this.pauseUntil(body.quota?.resetsAt);
                    this.logOnce("over-quota", `monthly event quota reached (${body.quota?.limit ?? "?"}); pausing for up to an hour at a time until ${body.quota?.resetsAt ?? "the window resets"}. Dropped events are counted and shown on your realuptime Errors dashboard.`);
                    return;
                }
                continue;
            }
            let refusal = {};
            try {
                refusal = (await response.json());
            }
            catch {
                refusal = {};
            }
            if (response.status === 403 && refusal.reason === "key_revoked") {
                this.disabled = true;
                this.logOnce("revoked", "this project's ingest key was revoked; error reporting is disabled for this process. Rotate the key in realuptime Errors settings and redeploy with the new DSN.");
                return;
            }
            if (response.status === 429 && refusal.reason === "over_quota") {
                // The whole batch was refused at the cap: nothing was written, and
                // holding the events would only re-refuse them all window long.
                this.buffer.commit(events.length);
                this.pauseUntil(refusal.resetsAt);
                this.logOnce("over-quota", `monthly event quota reached; pausing for up to an hour at a time until ${refusal.resetsAt ?? "the window resets"}. Dropped events are counted and shown on your realuptime Errors dashboard.`);
                return;
            }
            if (response.status === 400) {
                // A malformed batch will never become well-formed by retrying; drop
                // it rather than wedging the buffer, and say so once.
                this.buffer.commit(events.length);
                this.buffer.restoreDropped(droppedClient);
                this.logOnce("malformed", `the server refused a batch as malformed: ${refusal.error ?? "no detail"}. This is an SDK bug worth reporting.`);
                continue;
            }
            if (response.status === 413) {
                this.shrinkOrDrop(events.length, droppedClient);
                continue;
            }
            this.buffer.restoreDropped(droppedClient);
            this.backOff("transient", `ingest endpoint answered ${response.status}; buffering and retrying`);
            return;
        }
    }
    shrinkOrDrop(count, droppedClient) {
        this.buffer.restoreDropped(droppedClient);
        if (count > 1) {
            this.batchSize = Math.floor(count / 2);
            return;
        }
        this.buffer.commit(count);
        this.buffer.restoreDropped(1);
        this.logOnce("oversize", "an event is too large for the ingest endpoint and was dropped; the events after it are still sent.");
    }
    pauseUntil(resetsAt) {
        const parsed = resetsAt ? Date.parse(resetsAt) : Number.NaN;
        const limit = this.now() + QUOTA_PAUSE_MS;
        this.pausedUntil = Number.isFinite(parsed) ? Math.min(parsed, limit) : limit;
    }
    backOff(kind, message) {
        this.backoffMs = this.backoffMs <= 0 ? BACKOFF_START_MS : Math.min(this.backoffMs * 2, BACKOFF_MAX_MS);
        this.nextAttemptAt = this.now() + this.backoffMs;
        this.logOnce(kind, `${message} (backing off).`);
    }
}
