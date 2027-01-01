import { captureException } from "../index.ts";
import type { WireRequest } from "../types.ts";
import { pathOf } from "./request.ts";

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
  route?: { path?: string };
  /** Set by `app.use("/mount", router)`: the template is the mount path
   * plus the route path, and neither half alone is the whole answer. */
  baseUrl?: string;
}

/** v2 (REA-182): the matched route TEMPLATE, the one extra thing this
 * adapter genuinely knows and that cannot be recovered from the path. It is
 * low-cardinality (it groups), and it contains no user-supplied bytes --
 * unlike the path, whose "/orders/4242424242424242" is exactly the shape
 * the scrubber exists for. Still scrubbed anyway, in scrub.ts, because a
 * route template is a string a customer wrote. Express forgets the mount path
 * once an error leaves a mounted router; a template that then covers only the
 * end of the path is left out rather than sent as the whole one.
 *
 * Deliberately still NOT captured: headers, cookies, bodies, query strings.
 * The rule that an adapter forwards only what it safely knows did not
 * loosen in v2; it gained exactly one field. */
function routeFrom(req: ExpressRequestLike | undefined): string | undefined {
  const path = req?.route?.path;
  if (typeof path !== "string" || !path) return undefined;
  if (typeof req?.path === "string" && segments(path) !== segments(req.path)) return undefined;
  return `${baseOf(req)}${path}` || undefined;
}

function segments(path: string): number {
  return path.split("/").filter(Boolean).length;
}

function baseOf(req: ExpressRequestLike | undefined): string {
  return typeof req?.baseUrl === "string" ? req.baseUrl : "";
}

function pathFrom(req: ExpressRequestLike | undefined): string | undefined {
  if (typeof req?.path === "string") return `${baseOf(req)}${req.path}`;
  const url = req?.originalUrl ?? req?.url;
  return typeof url === "string" ? pathOf(url) : undefined;
}

interface ExpressResponseLike {
  statusCode?: number;
}

interface ExpressErrorLike {
  status?: number;
  statusCode?: number;
  expose?: boolean;
}

export interface ExpressErrorHandlerOptions {
  /** Adds fields to the captured request context beyond method/path/status.
   * Still scrubbed like everything else; this is the explicit, per-field
   * opt-in the plan requires -- never a way to smuggle headers or bodies
   * in by default. */
  requestContext?: (req: ExpressRequestLike) => Partial<WireRequest>;
}

export type ExpressErrorMiddleware = (
  err: unknown,
  req: ExpressRequestLike,
  res: ExpressResponseLike,
  next: (err?: unknown) => void,
) => void;

function statusFrom(err: ExpressErrorLike, res: ExpressResponseLike | undefined): number | undefined {
  if (typeof err.status === "number") return err.status;
  if (typeof err.statusCode === "number") return err.statusCode;
  if (typeof res?.statusCode === "number" && res.statusCode >= 400) return res.statusCode;
  return 500;
}

/**
 * Express and http-errors pass a visitor's mistake on as an error: an unknown
 * address, a body that is no JSON, a broken escape in the address. They mark
 * it with `expose`, or throw a URIError. A status alone is no proof: an HTTP
 * client puts the status of its own failed call on its error.
 */
function isVisitorMistake(err: unknown): boolean {
  const { status, statusCode, expose } = (err ?? {}) as ExpressErrorLike;
  const answer = status ?? statusCode;
  if (typeof answer !== "number" || answer < 400 || answer >= 500) return false;
  return expose === true || err instanceof URIError;
}

/**
 * Builds the error-handling middleware. Never throws: a capture failure is
 * swallowed (the SDK's "never crash the host" contract) and `next(err)`
 * always runs so the app's own error response still happens.
 */
export function errorHandler(options: ExpressErrorHandlerOptions = {}): ExpressErrorMiddleware {
  return function realuptimeExpressErrorHandler(err, req, res, next): void {
    try {
      if (!isVisitorMistake(err)) {
        const route = routeFrom(req);
        const request: WireRequest = {
          method: req?.method,
          path: pathFrom(req),
          status: statusFrom((err ?? {}) as ExpressErrorLike, res),
          ...(route ? { route } : {}),
          ...options.requestContext?.(req ?? {}),
        };
        // v2: the framework tag makes "everything Express threw" one filter on
        // the issues list. It is a constant, so it adds no cardinality.
        captureException(err, { request, tags: { framework: "express" } });
      }
    } catch {
      // Observation must never break the app's own error handling.
    }
    next(err);
  };
}
