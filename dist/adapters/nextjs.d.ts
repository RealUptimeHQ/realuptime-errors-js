import type { ErrorsInit } from "../index.ts";
export declare function registerErrorTracking(options: ErrorsInit): void;
/** The subset of Next's `onRequestError` request argument this SDK reads.
 * Next documents `{ path, method, headers }`; headers are never captured
 * here by default (the internal-docs repo's errors-plan.md's minimal-request-capture rule --
 * method, path, and status only). */
interface NextErrorRequest {
    path?: string;
    method?: string;
}
/** The subset of Next's `onRequestError` context argument: which router and
 * route type produced the error. v2 (REA-182) puts all three to work --
 * `routePath` is the matched route TEMPLATE ("/orders/[id]"), and
 * routerKind/routeType are fixed vocabularies ("Pages Router"/"App Router",
 * "render"/"route"/"action"), so all three group rather than fragment. */
interface NextErrorContext {
    routerKind?: string;
    routePath?: string;
    routeType?: string;
}
/**
 * Matches Next's documented `onRequestError(error, request, context)`
 * signature
 * (https://nextjs.org/docs/app/api-reference/file-conventions/instrumentation#onrequesterror-optional).
 * Export this by name from `instrumentation.ts`. Never throws: capture
 * failures are swallowed by `captureException` itself.
 */
export declare function onRequestError(error: unknown, request?: NextErrorRequest, context?: NextErrorContext): void;
type AnyArgs = unknown[];
type RouteHandler<Args extends AnyArgs> = (...args: Args) => Response | Promise<Response>;
/**
 * Wraps an App Router route handler export so a thrown error is captured
 * with method/path before it propagates -- Next's own error handling still
 * runs unchanged afterward; this never swallows the error:
 *
 *   export const GET = withRouteErrors(async (req: Request) => { ... });
 */
export declare function withRouteErrors<Args extends AnyArgs>(handler: RouteHandler<Args>): RouteHandler<Args>;
export {};
