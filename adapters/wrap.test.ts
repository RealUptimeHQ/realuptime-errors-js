import { describe, expect, it, vi } from "vitest";
import { close, init } from "../index.ts";
import type { WireBatch } from "../types.ts";
import { wrap } from "./wrap.ts";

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

describe("wrap", () => {
  it("passes through a successful call untouched", async () => {
    setupCapture();
    const handler = wrap(async (a: number, b: number) => a + b);
    await expect(handler(2, 3)).resolves.toBe(5);
    close();
  });

  it("captures a thrown error, flushes before rethrowing, then rethrows the same error", async () => {
    const batches = setupCapture();
    const boom = new Error("lambda boom");
    const handler = wrap(async (_event: unknown) => {
      throw boom;
    });

    await expect(handler({ path: "/x" })).rejects.toBe(boom);
    // wrap() awaits flush() itself, so the event is already delivered by
    // the time the promise rejects -- no separate flush() call needed here,
    // which is the whole point (a frozen serverless process never gets one).
    expect(batches[0].events[0].message).toBe("lambda boom");
    close();
  });

  it("holds the response for 3 seconds at most when nothing answers", async () => {
    vi.useFakeTimers();
    try {
      init({
        dsn: "https://x/api/errors/v1/ingest/rue_a",
        captureUnhandled: false,
        log: () => {},
        fetchImpl: (() => new Promise(() => {})) as unknown as typeof fetch,
      });
      let settled = false;
      const call = wrap(async () => {
        throw new Error("x");
      })().catch(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(2_900);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(200);
      expect(settled).toBe(true);
      await call;
    } finally {
      vi.useRealTimers();
      close();
    }
  });

  it("carries the given CaptureContext onto the event", async () => {
    const batches = setupCapture();
    const handler = wrap(
      async () => {
        throw new Error("x");
      },
      { release: "v1.2.3", environment: "lambda-prod" },
    );

    await expect(handler()).rejects.toThrow("x");
    expect(batches[0].events[0].release).toBe("v1.2.3");
    expect(batches[0].events[0].environment).toBe("lambda-prod");
    close();
  });

  it.each([
    ["a Fetch Request", new Request("https://example.com/orders/7?token=1", { method: "PUT" }), { method: "PUT", path: "/orders/7" }],
    ["an API Gateway v1 event", { httpMethod: "GET", path: "/v1" }, { method: "GET", path: "/v1" }],
    ["an API Gateway v2 event", { rawPath: "/v2", requestContext: { http: { method: "POST" } } }, { method: "POST", path: "/v2" }],
    ["a queue event", { Records: [] }, null],
    ["nothing", undefined, null],
  ])("takes the request from %s", async (_name, argument, expected) => {
    const batches = setupCapture();
    const handler = wrap(async (_event: unknown) => {
      throw new Error("x");
    });
    await expect(handler(argument)).rejects.toThrow("x");
    close();
    expect(batches[0].events[0].request).toEqual(expected);
  });

  it("prefers the request given in the context", async () => {
    const batches = setupCapture();
    const handler = wrap(
      async (_event: unknown) => {
        throw new Error("x");
      },
      { request: { method: "GET", path: "/named" } },
    );
    await expect(handler({ httpMethod: "POST", path: "/raw" })).rejects.toThrow("x");
    close();
    expect(batches[0].events[0].request).toEqual({ method: "GET", path: "/named" });
  });

  it("never crashes the host even with no SDK initialized", async () => {
    close();
    const handler = wrap(async () => {
      throw new Error("uninitialized");
    });
    await expect(handler()).rejects.toThrow("uninitialized");
  });
});
