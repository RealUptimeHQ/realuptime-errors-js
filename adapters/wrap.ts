import { captureException, flush, withScope } from "../index.ts";
import type { CaptureContext } from "../index.ts";
import { requestFromHandlerArg } from "./request.ts";

const FLUSH_LIMIT_MS = 3_000;

async function flushWithinLimit(): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, FLUSH_LIMIT_MS);
  });
  await Promise.race([flush(), limit]);
  clearTimeout(timer);
}

/**
 * Generic wrapper for serverless/lambda-style handlers (REA-184): any
 * `(...args) => result | Promise<result>` function. No framework
 * assumptions at all -- this is the escape hatch for AWS Lambda, Vercel
 * Functions, Cloudflare Workers, or any handler shape this SDK has no
 * dedicated adapter for. Zero imports beyond the SDK's own core.
 *
 *   import { wrap } from "@realuptime/errors/wrap";
 *   export const handler = wrap(async (event, context) => { ... });
 *
 * A thrown error is captured, then FLUSHED before re-throwing: a
 * serverless runtime can freeze or kill the process the instant the
 * handler returns or throws, so the buffered event must go out before
 * control returns to the platform. The ordinary fire-and-forget
 * `enqueue` used everywhere else in this SDK would otherwise race that
 * freeze and silently lose the one event that mattered most. `flush()`
 * never throws (see index.ts). When the ingest endpoint does not answer,
 * wrap waits FLUSH_LIMIT_MS at most and leaves the event buffered for the
 * next invocation.
 *
 * The method and path come from the handler's first argument when that is a
 * request; `context.request` replaces them.
 */
export function wrap<Args extends unknown[], Result>(
  handler: (...args: Args) => Result | Promise<Result>,
  context: CaptureContext = {},
): (...args: Args) => Promise<Result> {
  return (...args: Args): Promise<Result> =>
    withScope(async () => {
      try {
        return await handler(...args);
      } catch (error) {
        captureException(error, { request: requestFromHandlerArg(args[0]), ...context });
        await flushWithinLimit();
        throw error;
      }
    });
}
