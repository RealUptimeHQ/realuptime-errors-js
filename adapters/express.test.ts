import { describe, expect, it, vi } from "vitest";
import { close, flush, init } from "../index.ts";
import type { WireBatch } from "../types.ts";
import { errorHandler } from "./express.ts";

/**
 * Drives errorHandler() against mocked Express req/res/next surfaces --
 * plain objects shaped like Express's, never the real package (this
 * adapter has zero dependency on "express" by design; see express.ts).
 */

function setupCapture() {
  const batches: WireBatch[] = [];
  init({
    dsn: "https://x/api/errors/v1/ingest/rue_a",
    captureUnhandled: false,
    log: () => {},
    fetchImpl: vi.fn(async (_url: unknown, requestInit?: RequestInit) => {
      batches.push(JSON.parse(requestInit?.body as string));
      return new Response(JSON.stringify({ accepted: 1, droppedOverQuota: 0, overQuota: false, quota: { used: 1, limit: 10_000, resetsAt: "2026-09-01T00:00:00.000Z" } }), { status: 200 });
    }) as unknown as typeof fetch,
  });
  return batches;
}

describe("Express adapter", () => {
  it("captures method, path, and a default 500 status, then calls next(err)", async () => {
    const batches = setupCapture();
    const middleware = errorHandler();
    const next = vi.fn();
    const req = { method: "POST", path: "/checkout" };
    const res = { statusCode: 200 };
    const err = new Error("checkout failed");

    middleware(err, req, res, next);
    await flush();
    close();

    expect(next).toHaveBeenCalledWith(err);
    expect(batches[0].events[0].request).toEqual({ method: "POST", path: "/checkout", status: 500 });
    expect(batches[0].events[0].message).toBe("checkout failed");
  });

  it("forwards the matched route template and a framework tag, and nothing else new", async () => {
    // v2 (REA-182): the route TEMPLATE is the one extra thing an adapter
    // genuinely knows and cannot be recovered from the path. Headers,
    // cookies and bodies stay uncaptured; the rule gained one field, it did
    // not loosen.
    const batches = setupCapture();
    const middleware = errorHandler();
    const req = {
      method: "GET",
      path: "/orders/4242424242424242",
      route: { path: "/orders/:id" },
      headers: { cookie: "sid=abc" },
    };
    middleware(new Error("boom"), req, { statusCode: 500 }, vi.fn());
    await flush();
    close();

    const event = batches[0].events[0];
    expect(event.request?.route).toBe("/orders/:id");
    expect(event.tags).toEqual({ framework: "express" });
    expect(event.request?.headers).toBeUndefined();
    // The concrete path still goes through the scrub; the route, being a
    // template, has nothing to scrub.
    expect(event.request?.path).toBe("/orders/[scrubbed]");
  });

  it("joins the mount path to the route path so a mounted router names the whole template", async () => {
    const batches = setupCapture();
    const middleware = errorHandler();
    const req = { method: "GET", path: "/8842", baseUrl: "/api/orders", route: { path: "/:id" } };
    middleware(new Error("boom"), req, { statusCode: 500 }, vi.fn());
    await flush();
    close();
    expect(batches[0].events[0].request?.route).toBe("/api/orders/:id");
    expect(batches[0].events[0].request?.path).toBe("/api/orders/8842");
  });

  it("leaves out a template that covers only the end of the path", async () => {
    const batches = setupCapture();
    const middleware = errorHandler();
    middleware(new Error("boom"), { method: "GET", path: "/api/orders/42", baseUrl: "", route: { path: "/:id" } }, {}, vi.fn());
    middleware(new Error("boom"), { method: "GET", path: "/orgs/acme", baseUrl: "", route: { path: "/" } }, {}, vi.fn());
    await flush();
    close();
    const requests = batches.flatMap((batch) => batch.events).map((event) => event.request);
    expect(requests).toEqual([
      { method: "GET", path: "/api/orders/42", status: 500 },
      { method: "GET", path: "/orgs/acme", status: 500 },
    ]);
  });

  it("omits the route entirely when routing never matched", async () => {
    const batches = setupCapture();
    const middleware = errorHandler();
    middleware(new Error("boom"), { method: "GET", path: "/nope" }, { statusCode: 404 }, vi.fn());
    await flush();
    close();
    expect(batches[0].events[0].request?.route).toBeUndefined();
  });

  it("prefers the error's own status over the response's", async () => {
    const batches = setupCapture();
    const middleware = errorHandler();
    const err: Error & { status?: number } = Object.assign(new Error("not found"), { status: 404 });

    middleware(err, { method: "GET", path: "/missing" }, { statusCode: 200 }, () => {});
    await flush();
    close();

    expect(batches[0].events[0].request?.status).toBe(404);
  });

  it("reports no visitor's mistake, but an own error with a 4xx status", async () => {
    const batches = setupCapture();
    const middleware = errorHandler();
    const next = vi.fn();
    const mistakes = [
      Object.assign(new Error("Not Found"), { status: 404, statusCode: 404, expose: true }),
      Object.assign(new SyntaxError("Unexpected token"), { statusCode: 400, expose: true }),
      Object.assign(new URIError("Failed to decode param '%zz'"), { status: 400, statusCode: 400 }),
    ];
    const faults = [
      Object.assign(new Error("Request failed with status code 401"), { status: 401 }),
      Object.assign(new Error("down"), { status: 503, expose: true }),
      new URIError("URI malformed"),
    ];
    for (const err of [...mistakes, ...faults]) middleware(err, { method: "GET", path: "/x" }, {}, next);
    await flush();
    close();

    expect(next.mock.calls.map(([err]) => err)).toEqual([...mistakes, ...faults]);
    expect(batches.flatMap((batch) => batch.events.map((event) => event.message))).toEqual(
      faults.map((err) => err.message),
    );
  });

  it("falls back to originalUrl/url when path is absent", async () => {
    const batches = setupCapture();
    const middleware = errorHandler();

    middleware(new Error("x"), { method: "GET", originalUrl: "/api/orders/42?page=2" }, {}, () => {});
    await flush();
    close();

    expect(batches[0].events[0].request?.path).toBe("/api/orders/42");
  });

  it("requestContext adds fields, still scrubbed like everything else", async () => {
    const batches = setupCapture();
    const middleware = errorHandler({
      requestContext: () => ({ status: 500, path: "/x?apiKey=sk_live_abcdefgh12345678" }),
    });

    middleware(new Error("x"), { method: "GET", path: "/x" }, {}, () => {});
    await flush();
    close();

    // The path override is scrubbed by the shared pipeline, same as any
    // other request field -- an adapter option cannot bypass the scrub.
    expect(batches[0].events[0].request?.path).toBe("/x?apiKey=[scrubbed]");
  });

  it("never throws even if capture itself blows up, and still calls next(err)", () => {
    close(); // no SDK initialized: captureException is a safe no-op
    const middleware = errorHandler({
      requestContext: () => {
        throw new Error("boom in requestContext");
      },
    });
    const next = vi.fn();
    const err = new Error("original");
    expect(() => middleware(err, { method: "GET", path: "/x" }, {}, next)).not.toThrow();
    expect(next).toHaveBeenCalledWith(err);
  });
});
