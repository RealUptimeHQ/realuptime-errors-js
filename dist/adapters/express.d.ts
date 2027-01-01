import type { WireRequest } from "../types.ts";
/**
 * Express (and any Connect-style, `(err, req, res, next)`-shaped framework)
 * error-handling middleware (REA-184, the internal-docs repo's errors-plan.md's framework
 * integrations gap). True zero-dependency: this file never imports
 * "express", so it works unmodified with Express, Connect, Restify, or
 * anything else using the same 4-argument error-middleware convention --
 * feature detection here is structural typing, not a lazy `require`.
 *
 * Mount it LAST, after every route and other middleware: Express only
 * treats a 4-argument function as error-handling middleware, and only
 * errors that reach the end of the chain (via `next(err)`, or a throw in a
 * route Express itself catches) get here.
 *
 *   import { errorHandler } from "@realuptime/errors/express";
 *   app.use(errorHandler());
 *
 * Captures method, path, and status -- the default minimal request capture
 * the internal-docs repo's errors-plan.md specifies (never headers or bodies unless the
 * caller's own `requestContext` callback deliberately adds them, and
 * anything it adds still passes through the shared scrub pipeline in
 * scrub.ts, the same as every other capture path). Never sends a response
 * itself and always calls `next(err)`: this middleware only OBSERVES the
 * error, it never decides how the app answers it.
 */
interface ExpressRequestLike {
    method?: string;
    path?: string;
    originalUrl?: string;
    url?: string;
    /** Express sets this to the matched Layer once routing has happened;
     * `route.path` is the TEMPLATE ("/orders/:id"), not the concrete URL. */
    route?: {
        path?: string;
    };
    /** Set by `app.use("/mount", router)`: the template is the mount path
     * plus the route path, and neither half alone is the whole answer. */
    baseUrl?: string;
}
interface ExpressResponseLike {
    statusCode?: number;
}
export interface ExpressErrorHandlerOptions {
    /** Adds fields to the captured request context beyond method/path/status.
     * Still scrubbed like everything else; this is the explicit, per-field
     * opt-in the plan requires -- never a way to smuggle headers or bodies
     * in by default. */
    requestContext?: (req: ExpressRequestLike) => Partial<WireRequest>;
}
export type ExpressErrorMiddleware = (err: unknown, req: ExpressRequestLike, res: ExpressResponseLike, next: (err?: unknown) => void) => void;
/**
 * Builds the error-handling middleware. Never throws: a capture failure is
 * swallowed (the SDK's "never crash the host" contract) and `next(err)`
 * always runs so the app's own error response still happens.
 */
export declare function errorHandler(options?: ExpressErrorHandlerOptions): ExpressErrorMiddleware;
export {};
