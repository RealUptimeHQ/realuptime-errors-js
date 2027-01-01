import { captureException, init } from "../index.js";
import { pathOf, requestFromHandlerArg } from "./request.js";
/**
 * Next.js integration (REA-184, the internal-docs repo's errors-plan.md's framework
 * integrations gap), two independent pieces. Neither imports "next": both
 * match Next's documented hook shapes structurally, so this stays the
 * zero-dependency SDK it already is.
 *
 *  1. `registerErrorTracking` -- call it from `instrumentation.ts`'s
 *     `register()`, gated to the nodejs runtime the same way this repo's
 *     own apps/web/instrumentation.ts gates its workers: `register()` also
 *     runs under the edge runtime and during `next build`'s trace/compile
 *     step, and neither of those should ever open a transport.
 *
 *       export async function register() {
 *         if (process.env.NEXT_RUNTIME !== "nodejs") return;
 *         const { registerErrorTracking } = await import(
 *           "@realuptime/errors/nextjs"
 *         );
 *         registerErrorTracking({ dsn: process.env.REALUPTIME_ERRORS_DSN! });
 *       }
 *
 *  2. `onRequestError` -- re-export it from `instrumentation.ts` verbatim;
 *     Next (App Router, 15+) calls it for every server-side rendering,
 *     Server Action, and Route Handler error:
 *
 *       export { onRequestError } from "@realuptime/errors/nextjs";
 *
 * A small `withRouteErrors` wrapper is also provided for Route Handlers
 * that want capture at the call site instead of (or in addition to) the
 * global hook. An error that passes both is reported once.
 */
const reportedByWrapper = new WeakSet();
function isNextControlFlow(error) {
    const digest = error?.digest;
    return (typeof digest === "string" &&
        (digest.startsWith("NEXT_") || digest === "DYNAMIC_SERVER_USAGE" || digest === "BAILOUT_TO_CLIENT_SIDE_RENDERING"));
}
export function registerErrorTracking(options) {
    init(options);
}
function requestFrom(request, context) {
    if (!request && !context?.routePath)
        return undefined;
    return {
        method: request?.method,
        path: typeof request?.path === "string" ? pathOf(request.path) : undefined,
        ...(context?.routePath ? { route: context.routePath } : {}),
    };
}
/** v2: constant-or-fixed-vocabulary labels only. Nothing here derives from
 * user input, so none of it can leak and none of it explodes cardinality. */
function tagsFrom(context) {
    const tags = { framework: "nextjs" };
    if (typeof context?.routerKind === "string" && context.routerKind)
        tags.router = context.routerKind;
    if (typeof context?.routeType === "string" && context.routeType)
        tags.routeType = context.routeType;
    return tags;
}
/**
 * Matches Next's documented `onRequestError(error, request, context)`
 * signature
 * (https://nextjs.org/docs/app/api-reference/file-conventions/instrumentation#onrequesterror-optional).
 * Export this by name from `instrumentation.ts`. Never throws: capture
 * failures are swallowed by `captureException` itself.
 */
export function onRequestError(error, request, context) {
    if (reportedByWrapper.delete(error))
        return;
    const captureContext = { request: requestFrom(request, context), tags: tagsFrom(context) };
    captureException(error, captureContext);
}
/**
 * Wraps an App Router route handler export so a thrown error is captured
 * with method/path before it propagates -- Next's own error handling still
 * runs unchanged afterward; this never swallows the error:
 *
 *   export const GET = withRouteErrors(async (req: Request) => { ... });
 */
export function withRouteErrors(handler) {
    return async (...args) => {
        try {
            return await handler(...args);
        }
        catch (error) {
            if (!isNextControlFlow(error)) {
                captureException(error, { request: requestFromHandlerArg(args[0]), tags: { framework: "nextjs" } });
                if (typeof error === "object" && error !== null)
                    reportedByWrapper.add(error);
            }
            throw error;
        }
    };
}
