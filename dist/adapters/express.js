import { captureException } from "../index.js";
import { pathOf } from "./request.js";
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
function routeFrom(req) {
    const path = req?.route?.path;
    if (typeof path !== "string" || !path)
        return undefined;
    if (typeof req?.path === "string" && segments(path) !== segments(req.path))
        return undefined;
    return `${baseOf(req)}${path}` || undefined;
}
function segments(path) {
    return path.split("/").filter(Boolean).length;
}
function baseOf(req) {
    return typeof req?.baseUrl === "string" ? req.baseUrl : "";
}
function pathFrom(req) {
    if (typeof req?.path === "string")
        return `${baseOf(req)}${req.path}`;
    const url = req?.originalUrl ?? req?.url;
    return typeof url === "string" ? pathOf(url) : undefined;
}
function statusFrom(err, res) {
    if (typeof err.status === "number")
        return err.status;
    if (typeof err.statusCode === "number")
        return err.statusCode;
    if (typeof res?.statusCode === "number" && res.statusCode >= 400)
        return res.statusCode;
    return 500;
}
/**
 * Express and http-errors pass a visitor's mistake on as an error: an unknown
 * address, a body that is no JSON, a broken escape in the address. They mark
 * it with `expose`, or throw a URIError. A status alone is no proof: an HTTP
 * client puts the status of its own failed call on its error.
 */
function isVisitorMistake(err) {
    const { status, statusCode, expose } = (err ?? {});
    const answer = status ?? statusCode;
    if (typeof answer !== "number" || answer < 400 || answer >= 500)
        return false;
    return expose === true || err instanceof URIError;
}
/**
 * Builds the error-handling middleware. Never throws: a capture failure is
 * swallowed (the SDK's "never crash the host" contract) and `next(err)`
 * always runs so the app's own error response still happens.
 */
export function errorHandler(options = {}) {
    return function realuptimeExpressErrorHandler(err, req, res, next) {
        try {
            if (!isVisitorMistake(err)) {
                const route = routeFrom(req);
                const request = {
                    method: req?.method,
                    path: pathFrom(req),
                    status: statusFrom((err ?? {}), res),
                    ...(route ? { route } : {}),
                    ...options.requestContext?.(req ?? {}),
                };
                // v2: the framework tag makes "everything Express threw" one filter on
                // the issues list. It is a constant, so it adds no cardinality.
                captureException(err, { request, tags: { framework: "express" } });
            }
        }
        catch {
            // Observation must never break the app's own error handling.
        }
        next(err);
    };
}
