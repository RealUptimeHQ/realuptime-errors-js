import { describe, expect, it, vi } from "vitest";
import { close, flush } from "../index.ts";
import type { WireBatch } from "../types.ts";
import { onRequestError, registerErrorTracking, withRouteErrors } from "./nextjs.ts";

/**
 * Drives the Next.js adapter against mocked request/context shapes matching
 * Next's documented onRequestError hook and Route Handler signature -- the
 * real "next" package is never imported (see nextjs.ts's module doc).
 */

function setupCapture() {
  const batches: WireBatch[] = [];
  registerErrorTracking({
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

describe("registerErrorTracking", () => {
  it("initializes the underlying SDK", async () => {
    const batches = setupCapture();
    onRequestError(new Error("boom"));
    await flush();
    close();
    expect(batches[0].events[0].message).toBe("boom");
  });
});

describe("onRequestError", () => {
  it("captures method, path and the matched route, ignoring headers by default", async () => {
    const batches = setupCapture();
    onRequestError(
      new Error("render failed"),
      { path: "/dashboard/42", method: "GET" },
      { routerKind: "App Router", routePath: "/dashboard/[id]", routeType: "render" },
    );
    await flush();
    close();
    // v2 (REA-182): the route TEMPLATE rides alongside the concrete path,
    // and headers still do not ride at all.
    expect(batches[0].events[0].request).toEqual({
      method: "GET",
      path: "/dashboard/42",
      route: "/dashboard/[id]",
    });
    expect(batches[0].events[0].tags).toEqual({
      framework: "nextjs",
      router: "App Router",
      routeType: "render",
    });
  });

  it("forwards only fixed-vocabulary labels as tags, never request-derived values", async () => {
    const batches = setupCapture();
    onRequestError(new Error("boom"), { path: "/u/alice@example.com", method: "GET" }, { routerKind: "App Router" });
    await flush();
    close();
    const tags = batches[0].events[0].tags ?? {};
    expect(tags).toEqual({ framework: "nextjs", router: "App Router" });
    // Nothing user-supplied leaked into a tag: the path is in `request`,
    // where the scrubber already covers it, and nowhere else.
    expect(Object.values(tags).join(" ")).not.toContain("alice@example.com");
  });

  it("leaves the query string out of the path", async () => {
    const batches = setupCapture();
    onRequestError(new Error("boom"), { path: "/search?q=alice", method: "GET" });
    await flush();
    close();
    expect(batches[0].events[0].request?.path).toBe("/search");
  });

  it("is safe with no request argument at all (e.g. a build-time or action error)", async () => {
    const batches = setupCapture();
    onRequestError(new Error("server action failed"));
    await flush();
    close();
    expect(batches[0].events[0].request).toBeNull();
  });

  it("never throws", () => {
    close();
    expect(() => onRequestError(new Error("x"), { path: "/x", method: "GET" })).not.toThrow();
  });
});

describe("withRouteErrors", () => {
  it("passes through a successful response untouched", async () => {
    setupCapture();
    const ok = new Response("ok", { status: 200 });
    const handler = withRouteErrors(async (_req: Request) => ok);
    const response = await handler(new Request("https://example.com/api/orders"));
    expect(response).toBe(ok);
    close();
  });

  it("captures method/path from the Request and rethrows", async () => {
    const batches = setupCapture();
    const handler = withRouteErrors(async (_req: Request) => {
      throw new Error("route boom");
    });
    await expect(handler(new Request("https://example.com/api/orders/42", { method: "DELETE" }))).rejects.toThrow(
      "route boom",
    );
    await flush();
    close();
    expect(batches[0].events[0].request).toEqual({ method: "DELETE", path: "/api/orders/42" });
  });

  it("reports an error that onRequestError sees too once per throw, also when one object is thrown again", async () => {
    const batches = setupCapture();
    const shared = new Error("not configured");
    const handler = withRouteErrors(async (_req: Request) => {
      throw shared;
    });
    for (let request = 0; request < 2; request += 1) {
      await expect(handler(new Request("https://example.com/a"))).rejects.toBe(shared);
      onRequestError(shared, { path: "/a", method: "GET" });
    }
    await flush();
    close();
    expect(batches.flatMap((batch) => batch.events)).toHaveLength(2);
  });

  it.each(["NEXT_REDIRECT;replace;/login;307;", "NEXT_HTTP_ERROR_FALLBACK;404", "DYNAMIC_SERVER_USAGE"])(
    "rethrows %s without reporting it",
    async (digest) => {
      const batches = setupCapture();
      const signal = Object.assign(new Error("steer"), { digest });
      const handler = withRouteErrors(async (_req: Request) => {
        throw signal;
      });
      await expect(handler(new Request("https://example.com/a"))).rejects.toBe(signal);
      await flush();
      close();
      expect(batches).toEqual([]);
    },
  );
});
