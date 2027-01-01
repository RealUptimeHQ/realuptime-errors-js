var __rewriteRelativeImportExtension = (this && this.__rewriteRelativeImportExtension) || function (path, preserveJsx) {
    if (typeof path === "string" && /^\.\.?\//.test(path)) {
        return path.replace(/\.(tsx)$|((?:\.d)?)((?:\.[^./]+?)?)\.([cm]?)ts$/i, function (m, tsx, d, ext, cm) {
            return tsx ? preserveJsx ? ".jsx" : ".js" : d && (!ext || !cm) ? m : (d + ext + "." + cm.toLowerCase() + "js");
        });
    }
    return path;
};
import { SEND_TIMEOUT_MS, Transport } from "./client.js";
import { closeReportDialog, createFeedbackTransport, feedbackEndpointFor, isEventId, isReportDialogOpen, mintEventId, openReportDialog, } from "./feedback.js";
import { scrubEvent } from "./scrub.js";
import { applyCustomScrubRules, compileCustomScrubRules, NO_CUSTOM_SCRUB_RULES, scrubRulesUrlFor, } from "./custom-scrub.js";
import { MAX_BREADCRUMB_DATA_ENTRIES, MAX_BREADCRUMBS_PER_EVENT, MAX_CONTEXT_ENTRIES, MAX_CONTEXT_KEY_LENGTH, MAX_FRAMES_PER_EVENT, MAX_MESSAGE_LENGTH, MAX_STRING_LENGTH, MAX_TAGS_PER_EVENT, } from "./types.js";
/**
 * @realuptime/errors: minimal JS/Node error tracking SDK, Phase 1
 * (the internal-docs repo's errors-plan.md). Captures unhandled exceptions and rejections plus
 * manual `captureException`/`captureMessage`, scrubs PII client-side by
 * default (scrub.ts), and posts to the project's DSN-style ingest endpoint.
 *
 * Contract with the host app, non-negotiable: THIS SDK NEVER THROWS. Every
 * public function catches everything; a broken SDK logs once and goes
 * quiet. An error tracker that crashes the app it watches is worse than
 * none.
 */
export const SDK_NAME = "realuptime-errors-js";
export const SDK_VERSION = "0.7.0"; // x-release-please-version
/** How long the one-time rules fetch may take before the SDK stops waiting
 * for it (it was never blocking capture anyway). */
export const SCRUB_RULES_TIMEOUT_MS = 5_000;
let state = null;
const scopeStorage = createStorage();
let crashStorage = createStorage();
const requestScopes = new WeakMap();
const thrownScopes = new WeakMap();
const reportedThisTurn = new Map();
const reportedByCaller = new WeakMap();
const THROW_ON_WINDOW_MS = 2 * SEND_TIMEOUT_MS;
let queuedEvents = 0;
let scopeRuns = 0;
const SCOPED_SERVER_EVENTS = new Set(["request", "checkContinue", "checkExpectation", "upgrade", "connect"]);
let requestScopesInstalled = false;
let initFailureLogged = false;
let beforeSendFailureLogged = false;
function safeLog(message) {
    try {
        (state?.options.log ?? console.error)(`[realuptime-errors] ${message}`);
    }
    catch {
        // Even logging must not throw.
    }
}
function createStorage() {
    try {
        const hooks = globalThis.process?.getBuiltinModule?.("node:async_hooks");
        return hooks ? new hooks.AsyncLocalStorage() : null;
    }
    catch {
        return null;
    }
}
function newScope() {
    return {
        breadcrumbs: [],
        breadcrumbsEvicted: 0,
        user: null,
        tags: { ...state?.scope.tags },
        context: { ...state?.scope.context },
        lastEventId: null,
    };
}
function currentScope(from) {
    return scopeStorage?.getStore() ?? from.scope;
}
/**
 * Runs `callback` with its own user, tags, context and breadcrumbs, and
 * returns what it returns. Requests and upgraded connections of a Node
 * `http` or `https` server get this by themselves; use it for each queue
 * job, and for each request of any other server:
 *
 *   await withScope(async () => {
 *     setUser({ id: job.userId });
 *     await run(job);
 *   });
 *
 * It starts with the tags and context set at startup. Inside a request or
 * another `withScope` it starts with a copy of everything set there.
 */
export function withScope(callback) {
    if (!scopeStorage)
        return callback();
    const outer = scopeStorage.getStore();
    const scope = outer
        ? { ...outer, breadcrumbs: [...outer.breadcrumbs], tags: { ...outer.tags }, context: { ...outer.context } }
        : newScope();
    return runInScope(scope, callback);
}
function runInScope(scope, callback) {
    if (!scopeStorage)
        return callback();
    const run = ++scopeRuns;
    try {
        return scopeStorage.run(scope, callback);
    }
    catch (error) {
        if (typeof error === "object" && error !== null && !((thrownScopes.get(error)?.run ?? 0) > run))
            thrownScopes.set(error, { scope, run });
        throw error;
    }
}
function scopeListeners(emitter, scope) {
    const bind = (type, listener, once) => {
        const own = scopeStorage?.getStore();
        if (!own || own === scope || typeof listener !== "function")
            return listener;
        const bound = (...args) => {
            if (once)
                emitter.removeListener(type, bound);
            return runInScope(own, () => listener.apply(emitter, args));
        };
        return Object.assign(bound, { listener });
    };
    const emit = emitter.emit;
    emitter.emit = (...args) => runInScope(scope, () => emit.apply(emitter, args));
    for (const [on, once] of [["on", "once"], ["addListener", null], ["prependListener", "prependOnceListener"]]) {
        const add = emitter[on];
        emitter[on] = (type, listener) => add.call(emitter, type, bind(type, listener, false));
        if (!once)
            continue;
        const addOnce = emitter[once];
        emitter[once] = (type, listener) => {
            const bound = bind(type, listener, true);
            return bound === listener ? addOnce.call(emitter, type, listener) : add.call(emitter, type, bound);
        };
    }
}
function requestScope(request, peer) {
    try {
        const known = requestScopes.get(request);
        if (known)
            return known;
        const scope = newScope();
        requestScopes.set(request, scope);
        scopeListeners(request, scope);
        scopeListeners(peer, scope);
        return scope;
    }
    catch (failure) {
        safeLog(`request scope failed: ${String(failure)}`);
        return null;
    }
}
function installRequestScopes() {
    const load = globalThis.process?.getBuiltinModule;
    if (!scopeStorage || !load || requestScopesInstalled)
        return;
    requestScopesInstalled = true;
    for (const name of ["node:http", "node:https"]) {
        try {
            const server = load(name).Server.prototype;
            const emit = server.emit;
            server.emit = function (...args) {
                const next = () => emit.apply(this, args);
                const scope = state && SCOPED_SERVER_EVENTS.has(args[0]) ? requestScope(args[1], args[2]) : null;
                return scope ? runInScope(scope, next) : next();
            };
        }
        catch (failure) {
            safeLog(`request scope failed: ${String(failure)}`);
        }
    }
}
/** The ingest route's path shape: `/api/errors/v1/ingest/<key>`, an
 * optional trailing slash, nothing else. Mirrors the marker check in
 * feedback.ts/custom-scrub.ts and the stricter parse in sourcemaps.ts. */
const INGEST_PATH_RE = /^\/api\/errors\/v1\/ingest\/[^/?#]+\/?$/;
/**
 * REA-575: a `dsn` must be the full ingest URL the server hands out at
 * project creation, not the bare `rue_...` key alone. Before this check,
 * `init()` accepted any non-empty string and handed it straight to the
 * transport as the fetch endpoint: a bare key is not a fetchable URL, so
 * every send failed inside the transport's own never-throw try/catch and
 * the SDK silently reported nothing, forever, with no signal anywhere
 * (realuptime-web's own DSN held exactly this mistake in production).
 */
function isIngestUrl(dsn) {
    let url;
    try {
        url = new URL(dsn);
    }
    catch {
        return false;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:")
        return false;
    return INGEST_PATH_RE.test(url.pathname);
}
/**
 * Whether error reporting is actually on: `init()` was called with a dsn
 * that passed `isIngestUrl`. A host process should log this once at
 * startup (`realuptimeErrors.isEnabled()`) rather than assume that wiring
 * `init()` into the code means events are flowing -- REA-575 was exactly
 * that assumption, wrong for months because nothing checked it.
 */
export function isEnabled() {
    return state !== null;
}
function clip(value, max) {
    return value.length > max ? value.slice(0, max) : value;
}
/** Parses a V8/JavaScriptCore/SpiderMonkey stack string into wire frames,
 * innermost first. Best-effort: an unparseable line is skipped, never
 * fatal. */
export function parseStack(stack) {
    if (!stack)
        return null;
    const frames = [];
    for (const line of stack.split("\n")) {
        const trimmed = line.trim();
        // V8: "at fn (file:line:col)" or "at file:line:col"
        let match = /^at\s+(?:(.*?)\s+\()?(.*?):(\d+):(\d+)\)?$/.exec(trimmed);
        if (!match) {
            // Firefox/Safari: "fn@file:line:col"
            match = /^(.*?)@(.*?):(\d+):(\d+)$/.exec(trimmed);
        }
        if (!match)
            continue;
        const [, fn, file, lineNo, columnNo] = match;
        if (!file)
            continue;
        frames.push({
            file: clip(file, MAX_STRING_LENGTH),
            function: fn ? clip(fn, MAX_STRING_LENGTH) : null,
            line: Number.parseInt(lineNo, 10),
            // The column the runtime reported, kept for source-map symbolication
            // (Phase 3). Absence server-side is an honest "no_column" verdict.
            column: Number.parseInt(columnNo, 10),
            inApp: !file.includes("node_modules") && !file.startsWith("node:"),
        });
        if (frames.length >= MAX_FRAMES_PER_EVENT)
            break;
    }
    return frames.length > 0 ? frames : null;
}
/** Bounds one caller-supplied string map: keys and values clipped, entries
 * past `max` dropped. Applied at WRITE time (setTag/setContext, and the
 * per-capture overrides) rather than at send time so the sticky scope of a
 * long-lived process is bounded by construction. */
function boundedMap(input, max, valueMax = MAX_STRING_LENGTH) {
    const out = {};
    for (const [name, value] of Object.entries(input)) {
        if (Object.keys(out).length >= max)
            break;
        if (typeof value !== "string" || typeof name !== "string" || !name)
            continue;
        out[clip(name, MAX_CONTEXT_KEY_LENGTH)] = clip(value, valueMax);
    }
    return out;
}
/** Reads the runtime facts out of this process. Node only for now: a
 * browser's navigator.userAgent is a fingerprinting surface and a lie in
 * equal measure, so the browser build reports nothing rather than
 * something. Never throws; unknown fields are simply absent. */
function detectDevice() {
    try {
        const proc = globalThis.process;
        if (!proc?.versions?.node)
            return null;
        const device = { runtime: "node", runtimeVersion: clip(proc.versions.node, MAX_STRING_LENGTH) };
        if (typeof proc.platform === "string")
            device.platform = clip(proc.platform, MAX_STRING_LENGTH);
        if (typeof proc.arch === "string")
            device.arch = clip(proc.arch, MAX_STRING_LENGTH);
        return device;
    }
    catch {
        return null;
    }
}
/**
 * v2 (REA-182): sets the sticky identity applied to every later event of the
 * current HTTP request or `withScope`, or of the whole page or process
 * outside them. `null` clears it (sign-out).
 *
 * Only `id`, `email` and `username` are carried; anything else on the object
 * is ignored rather than forwarded, so a caller who hands us their whole
 * user record does not accidentally ship its address book. `email` and
 * `username` are `[scrubbed]` before serialization unless the matching
 * `allowFields` entry is set. Never throws.
 */
export function setUser(user) {
    try {
        if (!state)
            return;
        const scope = currentScope(state);
        if (user === null || typeof user !== "object") {
            scope.user = null;
            return;
        }
        const next = {};
        if (typeof user.id === "string")
            next.id = clip(user.id, MAX_STRING_LENGTH);
        if (typeof user.email === "string")
            next.email = clip(user.email, MAX_STRING_LENGTH);
        if (typeof user.username === "string")
            next.username = clip(user.username, MAX_STRING_LENGTH);
        scope.user = Object.keys(next).length > 0 ? next : null;
    }
    catch (failure) {
        safeLog(`setUser failed: ${String(failure)}`);
    }
}
/** v2: sets one sticky tag. A null/undefined value removes it. Tags past
 * MAX_TAGS_PER_EVENT are ignored rather than evicting an existing one --
 * silently replacing what the integrator set earlier would be the worse
 * surprise. Never throws. */
export function setTag(key, value) {
    try {
        if (!state || typeof key !== "string" || !key)
            return;
        const { tags } = currentScope(state);
        const name = clip(key, MAX_CONTEXT_KEY_LENGTH);
        if (value === null || value === undefined) {
            delete tags[name];
            return;
        }
        if (typeof value !== "string")
            return;
        if (!(name in tags) && Object.keys(tags).length >= MAX_TAGS_PER_EVENT)
            return;
        tags[name] = clip(value, MAX_STRING_LENGTH);
    }
    catch (failure) {
        safeLog(`setTag failed: ${String(failure)}`);
    }
}
/** v2: merges several sticky tags at once. Never throws. */
export function setTags(tags) {
    try {
        if (!state || typeof tags !== "object" || tags === null)
            return;
        for (const [name, value] of Object.entries(tags))
            setTag(name, value);
    }
    catch (failure) {
        safeLog(`setTags failed: ${String(failure)}`);
    }
}
/**
 * v2: sets one sticky custom-context entry, or merges a whole map.
 *
 *   setContext("tenant", "acme");
 *   setContext({ tenant: "acme", shard: "eu-1" });
 *
 * A null/undefined value removes the named entry; passing null as the only
 * argument clears the whole context. Never throws.
 */
export function setContext(keyOrMap, value) {
    try {
        if (!state)
            return;
        const scope = currentScope(state);
        if (keyOrMap === null) {
            scope.context = {};
            return;
        }
        if (typeof keyOrMap === "object") {
            const bounded = boundedMap(keyOrMap, MAX_CONTEXT_ENTRIES);
            for (const [name, entry] of Object.entries(bounded)) {
                if (!(name in scope.context) && Object.keys(scope.context).length >= MAX_CONTEXT_ENTRIES)
                    break;
                scope.context[name] = entry;
            }
            return;
        }
        if (typeof keyOrMap !== "string" || !keyOrMap)
            return;
        const name = clip(keyOrMap, MAX_CONTEXT_KEY_LENGTH);
        if (value === null || value === undefined) {
            delete scope.context[name];
            return;
        }
        if (typeof value !== "string")
            return;
        if (!(name in scope.context) && Object.keys(scope.context).length >= MAX_CONTEXT_ENTRIES)
            return;
        scope.context[name] = clip(value, MAX_STRING_LENGTH);
    }
    catch (failure) {
        safeLog(`setContext failed: ${String(failure)}`);
    }
}
function buildEvent(message, exceptionType, stack, context) {
    const options = state?.options;
    const scope = state ? currentScope(state) : null;
    // v2 scope: the sticky values, with this capture's overrides merged over
    // the top. Emitted only when non-empty, so an integration that never
    // touches the v2 API keeps producing byte-identical v1 payloads.
    const tags = { ...(scope?.tags ?? {}), ...boundedMap(context.tags ?? {}, MAX_TAGS_PER_EVENT) };
    const custom = { ...(scope?.context ?? {}), ...boundedMap(context.context ?? {}, MAX_CONTEXT_ENTRIES) };
    const user = context.user === null
        ? null
        : context.user
            ? { ...(scope?.user ?? {}), ...context.user }
            : (scope?.user ?? null);
    return {
        occurredAt: new Date(state?.options.now?.() ?? Date.now()).toISOString(),
        message: clip(message, MAX_MESSAGE_LENGTH),
        exceptionType: exceptionType ? clip(exceptionType, MAX_STRING_LENGTH) : null,
        release: context.release ?? options?.release ?? null,
        environment: context.environment ?? options?.environment ?? null,
        frames: parseStack(stack),
        request: context.request ?? null,
        fingerprint: context.fingerprint ?? null,
        breadcrumbs: scope && scope.breadcrumbs.length > 0 ? [...scope.breadcrumbs] : null,
        breadcrumbsDropped: scope?.breadcrumbsEvicted ?? 0,
        ...(user ? { user } : {}),
        ...(Object.keys(tags).length > 0 ? { tags } : {}),
        ...(Object.keys(custom).length > 0 ? { context: custom } : {}),
        ...(state?.device ? { device: state.device } : {}),
        // REA-257: minted here only when feedback is enabled, because capture
        // returns it then. Every other event gets its id in capture().
        ...(state?.feedback ? { eventId: mintEventId() } : {}),
        ...(context.level ? { level: context.level } : {}),
    };
}
/**
 * Records one breadcrumb onto the bounded trail (Phase 3). The trail rides
 * the NEXT captured event, newest last, at most MAX_BREADCRUMBS_PER_EVENT;
 * older entries are evicted and the eviction COUNT rides the event too
 * (`breadcrumbsDropped`), so a truncated trail is never presented as the
 * whole story. Never throws.
 */
export function addBreadcrumb(input) {
    try {
        if (!state || typeof input?.message !== "string")
            return;
        let data = null;
        if (input.data) {
            data = {};
            for (const [name, value] of Object.entries(input.data).slice(0, MAX_BREADCRUMB_DATA_ENTRIES)) {
                if (typeof value === "string")
                    data[clip(name, MAX_STRING_LENGTH)] = clip(value, MAX_STRING_LENGTH);
            }
        }
        const scope = currentScope(state);
        scope.breadcrumbs.push({
            timestamp: new Date(state.options.now?.() ?? Date.now()).toISOString(),
            category: input.category ? clip(input.category, 100) : null,
            message: clip(input.message, MAX_STRING_LENGTH),
            data,
        });
        if (scope.breadcrumbs.length > MAX_BREADCRUMBS_PER_EVENT) {
            scope.breadcrumbs.shift();
            scope.breadcrumbsEvicted += 1;
        }
    }
    catch (failure) {
        safeLog(`addBreadcrumb failed: ${String(failure)}`);
    }
}
function capture(event) {
    if (!state)
        return null;
    // Defaults first, always; the customer's additional rules on the result.
    const scrubbed = scrubEvent(event, state.options.allowFields ?? []);
    const outgoing = runBeforeSend(applyCustomScrubRules(scrubbed, state.customScrub), state.options.beforeSend);
    if (!outgoing)
        return null;
    queuedEvents += 1;
    state.transport.enqueue(outgoing.eventId ? outgoing : { ...outgoing, eventId: mintEventId() });
    if (outgoing.eventId)
        currentScope(state).lastEventId = outgoing.eventId;
    return outgoing.eventId ?? null;
}
/** Applies the integrator's `beforeSend`, failing closed: a throw or a
 * non-object result drops the event. */
function runBeforeSend(event, hook) {
    if (typeof hook !== "function")
        return event;
    try {
        const result = hook(event);
        return result && typeof result === "object" ? result : null;
    }
    catch (failure) {
        if (!beforeSendFailureLogged) {
            beforeSendFailureLogged = true;
            safeLog(`beforeSend threw; the event was dropped: ${String(failure)}`);
        }
        return null;
    }
}
/** Fetches the project's additional scrub rules by ingest key and merges
 * them over the inline ones. Best-effort, bounded, never throws, never
 * blocks capture: an event sent before the response lands gets the
 * defaults plus inline rules here and the project's rules at ingest. */
async function fetchScrubRules(forState) {
    try {
        const url = scrubRulesUrlFor(forState.options.dsn);
        if (!url)
            return;
        const fetchImpl = forState.options.fetchImpl ?? ((...args) => fetch(...args));
        const response = await fetchImpl(url, { method: "GET", signal: AbortSignal.timeout(SCRUB_RULES_TIMEOUT_MS) });
        if (!response.ok)
            return;
        const body = (await response.json());
        if (!Array.isArray(body?.rules))
            return;
        // Init may have been called again while this was in flight; only the
        // state this fetch was started for is updated.
        if (state !== forState)
            return;
        forState.customScrub = compileCustomScrubRules([...(forState.options.scrubRules ?? []), ...body.rules]);
    }
    catch {
        // Fail open to the defaults. Silent by design: a transient fetch miss
        // is not the integrator's problem, and the server still applies them.
    }
}
function report(error, context) {
    if (!state)
        return null;
    const thrownIn = scopeStorage?.getStore() ? undefined : thrownScopes.get(error)?.scope;
    if (thrownIn)
        return runInScope(thrownIn, () => report(error, context));
    if (error instanceof Error) {
        return capture(buildEvent(error.message || error.name, error.name || "Error", error.stack, context));
    }
    return capture(buildEvent(String(error), null, undefined, context));
}
function markReported(value, byCrash, eventId) {
    const later = globalThis.setImmediate;
    if (!later)
        return;
    try {
        if (reportedThisTurn.size === 0)
            later(() => reportedThisTurn.clear()).unref?.();
    }
    catch {
        return;
    }
    reportedThisTurn.set(value, { byCrash, eventId });
}
function reportOnce(value, context, byCrash) {
    try {
        const key = (typeof value === "object" && value !== null) || typeof value === "function" ? value : null;
        const crash = byCrash ? undefined : crashStorage?.getStore();
        if (crash && Object.is(crash.value, value))
            return crash.eventId;
        const known = reportedThisTurn.get(value);
        const thrownOn = key && byCrash ? reportedByCaller.get(key) : undefined;
        if (key && byCrash)
            reportedByCaller.delete(key);
        if (known && known.byCrash !== byCrash) {
            known.byCrash = true;
            return known.eventId;
        }
        if (thrownOn && Date.now() < thrownOn.until) {
            markReported(value, true, thrownOn.eventId);
            return thrownOn.eventId;
        }
        const before = queuedEvents;
        const eventId = report(value, context);
        if (queuedEvents === before)
            return eventId;
        markReported(value, byCrash, eventId);
        if (key && !byCrash)
            reportedByCaller.set(key, { eventId, until: Date.now() + THROW_ON_WINDOW_MS });
        return eventId;
    }
    catch (failure) {
        safeLog(`captureException failed: ${String(failure)}`);
        return null;
    }
}
/** Reports a thrown value. Non-Error values are stringified honestly rather
 * than wrapped in a fake stack.
 *
 * Returns the event's client id when feedback is enabled (REA-257), so the
 * caller can hand it to `showReportDialog({ eventId })`; null otherwise.
 * Additive: every pre-existing caller ignored the `void` this returned. */
export function captureException(error, context = {}) {
    return reportOnce(error, context, false);
}
export function captureMessage(message, context = {}) {
    try {
        if (!state)
            return null;
        return capture(buildEvent(message, null, undefined, context));
    }
    catch (failure) {
        safeLog(`captureMessage failed: ${String(failure)}`);
        return null;
    }
}
/** REA-257: the client id of the event captured last in the current HTTP
 * request or `withScope`, or outside them. Null when there is none or
 * feedback is not enabled. */
export function lastEventId() {
    return state ? currentScope(state).lastEventId : null;
}
/**
 * REA-257: opens the user feedback dialog for one event (default: the last
 * captured one). Browser only; returns null and logs once anywhere else,
 * when feedback was not enabled in `init`, when there is no event to attach
 * to, or when a dialog is already open. Never throws.
 *
 *   const eventId = captureException(err);
 *   showReportDialog({ eventId });
 */
export function showReportDialog(options = {}) {
    try {
        if (!state)
            return null;
        if (!state.feedback) {
            safeLog("showReportDialog called but feedback is not enabled; pass init({ feedback: {} }) to turn it on.");
            return null;
        }
        const doc = globalThis.document;
        if (!doc?.body)
            return null;
        const eventId = options.eventId ?? currentScope(state).lastEventId;
        if (!isEventId(eventId)) {
            safeLog("showReportDialog: no event to attach to (capture one first, or pass eventId).");
            return null;
        }
        if (isReportDialogOpen())
            return null;
        const { autoShow: _autoShow, ...standing } = state.feedback.options;
        const current = state;
        return openReportDialog({ ...standing, ...options, eventId }, {
            document: doc,
            transport: state.feedback.transport,
            sdk: `${SDK_NAME}/${SDK_VERSION}`,
            beforeSend: () => current.transport.flush(),
            log: (message) => safeLog(message),
        });
    }
    catch (failure) {
        safeLog(`showReportDialog failed: ${String(failure)}`);
        return null;
    }
}
function installNodeCrashHandlers(proc) {
    if (!crashStorage) {
        const name = "node:async_hooks";
        import(__rewriteRelativeImportExtension(/* webpackIgnore: true */ /* @vite-ignore */ name)).then((hooks) => {
            crashStorage ??= new hooks.AsyncLocalStorage();
        }, () => { });
    }
    let installed = true;
    let unheard = null;
    let raisedFirst = null;
    let thrownOn = null;
    const isSameRejection = (raised, reason) => raised === reason || raised?.code === "ERR_UNHANDLED_REJECTION";
    const onException = (error, origin) => {
        const reportUnheard = unheard;
        const alreadyReported = thrownOn !== null && thrownOn.value === error;
        unheard = null;
        thrownOn = null;
        if (alreadyReported)
            return;
        if (origin === "unhandledRejection") {
            if (reportUnheard) {
                const before = queuedEvents;
                const eventId = reportUnheard();
                if (queuedEvents !== before)
                    markReported(error, true, eventId);
                return;
            }
            raisedFirst = { value: error };
        }
        reportOnce(error, {}, true);
    };
    const onRejection = (reason) => {
        const raised = raisedFirst;
        raisedFirst = null;
        if (raised && isSameRejection(raised.value, reason)) {
            const known = reportedThisTurn.get(raised.value);
            if (known)
                markReported(reason, true, known.eventId);
            return;
        }
        if (proc.listenerCount("unhandledRejection") > 0) {
            reportOnce(reason, {}, true);
            return;
        }
        const scope = scopeStorage?.getStore();
        let reported = false;
        const reportLater = () => {
            if (reported)
                return null;
            reported = true;
            return scope ? runInScope(scope, () => reportOnce(reason, {}, true)) : reportOnce(reason, {}, true);
        };
        unheard = reportLater;
        proc.nextTick(() => {
            if (unheard === reportLater)
                unheard = null;
            reportLater();
        });
    };
    const ownEmit = Object.getOwnPropertyDescriptor(proc, "emit");
    const emit = proc.emit;
    const watchingEmit = function (...args) {
        const [type, value] = args;
        if (!installed || (type !== "unhandledRejection" && type !== "uncaughtException"))
            return emit.apply(this, args);
        if (type === "unhandledRejection")
            onRejection(value);
        let returned = false;
        try {
            const known = reportedThisTurn.get(value);
            const crash = known?.byCrash ? { value, eventId: known.eventId } : null;
            const handled = crash && crashStorage ? crashStorage.run(crash, () => emit.apply(this, args)) : emit.apply(this, args);
            returned = true;
            return handled;
        }
        finally {
            if (!returned && type === "unhandledRejection")
                thrownOn = { value };
            if (!returned && type === "uncaughtException")
                flushAtExit();
        }
    };
    proc.on("uncaughtExceptionMonitor", onException);
    proc.emit = watchingEmit;
    return () => {
        installed = false;
        proc.removeListener("uncaughtExceptionMonitor", onException);
        if (proc.emit !== watchingEmit)
            return;
        if (ownEmit)
            Object.defineProperty(proc, "emit", ownEmit);
        else
            delete proc.emit;
    };
}
function flushAtExit() {
    try {
        state?.transport.flushAtExit();
    }
    catch (failure) {
        safeLog(`sending at exit failed: ${String(failure)}`);
    }
}
function installUnhandledHandlers() {
    if ("EdgeRuntime" in globalThis)
        return null;
    // Node first: process-level handlers see everything, including code that
    // runs before any window exists. A runtime that has BOTH a process object
    // and a DOM (an Electron renderer, a jsdom harness) is a page, and the
    // window handlers are the ones that see its errors (REA-257).
    const proc = globalThis.process;
    const hasDom = typeof globalThis.document?.createElement === "function";
    if (!hasDom && proc && typeof proc.on === "function") {
        if (proc.versions?.node && !proc.versions.bun && !proc.versions.deno)
            return installNodeCrashHandlers(proc);
        const onException = (error) => captureException(error);
        const onRejection = (reason) => captureException(reason);
        proc.on("uncaughtExceptionMonitor", onException);
        proc.on("unhandledRejection", onRejection);
        return () => {
            proc.removeListener("uncaughtExceptionMonitor", onException);
            proc.removeListener("unhandledRejection", onRejection);
        };
    }
    const win = globalThis;
    if (typeof win.addEventListener === "function") {
        // REA-257: the opt-in auto-show. Only after an UNHANDLED browser
        // exception, only when the integrator asked, and only when the event
        // actually got an id (feedback enabled).
        const maybeShow = (eventId) => {
            if (eventId && state?.feedback?.options.autoShow)
                showReportDialog({ eventId });
        };
        const onError = (e) => maybeShow(captureException(e.error ?? e.message));
        const onRejection = (e) => maybeShow(captureException(e.reason));
        win.addEventListener("error", onError);
        win.addEventListener("unhandledrejection", onRejection);
        return () => {
            win.removeEventListener("error", onError);
            win.removeEventListener("unhandledrejection", onRejection);
        };
    }
    return null;
}
/** Logs an init-time refusal through THIS call's own `log` option (falling
 * back to console.error), not through whatever a previous successful init
 * left in `state` -- state is intentionally untouched on a refused init, so
 * using `state?.options.log` here would mean a caller's own logger never
 * sees why its own call was refused. */
function logInitFailure(options, message) {
    try {
        (options?.log ?? console.error)(`[realuptime-errors] ${message}`);
    }
    catch {
        // Even logging must not throw.
    }
}
/** Initializes the SDK. Safe to call more than once (the last call wins);
 * safe to call with a bad DSN (logs once, stays inert). */
export function init(options) {
    try {
        if (!options?.dsn || typeof options.dsn !== "string") {
            if (!initFailureLogged) {
                initFailureLogged = true;
                logInitFailure(options, "init called without a dsn; error reporting is disabled.");
            }
            return;
        }
        if (!isIngestUrl(options.dsn)) {
            if (!initFailureLogged) {
                initFailureLogged = true;
                logInitFailure(options, "dsn must be the full ingest URL, got a bare key (or a malformed URL); expected https://<host>/api/errors/v1/ingest/<key>. Error reporting is disabled.");
            }
            return;
        }
        close();
        state = {
            options,
            transport: new Transport({
                endpoint: options.dsn,
                sdk: `${SDK_NAME}/${SDK_VERSION}`,
                fetchImpl: options.fetchImpl,
                now: options.now,
                log: options.log,
            }),
            uninstall: null,
            scope: newScope(),
            device: options.sendDeviceInfo === false ? null : detectDevice(),
            customScrub: options.scrubRules ? compileCustomScrubRules(options.scrubRules) : NO_CUSTOM_SCRUB_RULES,
            feedback: null,
        };
        if (options.feedback && typeof options.feedback === "object") {
            const endpoint = feedbackEndpointFor(options.dsn);
            if (endpoint) {
                state.feedback = {
                    options: options.feedback,
                    transport: createFeedbackTransport({
                        endpoint,
                        sdk: `${SDK_NAME}/${SDK_VERSION}`,
                        fetchImpl: options.fetchImpl,
                        log: options.log,
                    }),
                };
            }
            else {
                safeLog("feedback enabled but the dsn is not an ingest URL; feedback is disabled.");
            }
        }
        installRequestScopes();
        if (options.captureUnhandled !== false) {
            state.uninstall = installUnhandledHandlers();
        }
        const proc = globalThis.process;
        if (proc?.versions?.node && typeof proc.on === "function")
            proc.on("exit", flushAtExit);
        if (options.fetchScrubRules !== false)
            void fetchScrubRules(state);
    }
    catch (failure) {
        safeLog(`init failed: ${String(failure)}`);
    }
}
/** Flushes buffered events; resolves when the attempt finishes. Never
 * rejects. */
export async function flush() {
    try {
        await state?.transport.flush();
    }
    catch {
        // Never throws.
    }
}
/** Removes handlers and drops state. Mostly a test seam; a long-lived app
 * has no reason to call it. */
export function close() {
    try {
        state?.uninstall?.();
        globalThis.process?.removeListener?.("exit", flushAtExit);
    }
    catch {
        // Never throws.
    }
    try {
        closeReportDialog();
    }
    catch {
        // Never throws.
    }
    state = null;
}
