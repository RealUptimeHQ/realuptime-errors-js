import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import vectors from "./scrub-vectors.json";
import { SECRET_FORMATS, scrubEvent, scrubString } from "./scrub.ts";
import type { WireEvent } from "./types.ts";

/**
 * Drives the SHARED scrub vectors (scrub-vectors.json) through this SDK's
 * implementation. The same file drives errors-py's tests and
 * packages/db/error-scrub.test.ts; parity across the three is the point,
 * so this test must never grow expectations of its own -- new behavior
 * gets a new vector, which the other two suites pick up automatically.
 */

interface Vector {
  name: string;
  allowFields?: string[];
  event: Partial<WireEvent>;
  expected: Partial<WireEvent>;
}

const BASE: WireEvent = {
  occurredAt: "2026-08-21T00:00:00.000Z",
  message: "",
  exceptionType: null,
  release: null,
  environment: null,
  frames: null,
  request: null,
  fingerprint: null,
  breadcrumbs: null,
  breadcrumbsDropped: 0,
};

describe("scrub vectors (shared with the Python SDK and the server)", () => {
  it("has enough vectors to mean something", () => {
    expect(vectors.vectors.length).toBeGreaterThanOrEqual(15);
  });

  for (const vector of vectors.vectors as Vector[]) {
    it(vector.name, () => {
      const input = { ...BASE, ...vector.event } as WireEvent;
      const output = scrubEvent(input, vector.allowFields ?? []);
      const expected = { ...BASE, ...vector.expected } as WireEvent;
      expect(output).toEqual(expected);
    });
  }

  it("never mutates the input event", () => {
    const input = {
      ...BASE,
      message: "sk_live_abcdefgh12345678",
      request: { method: "GET", path: "/x", status: 500, headers: { cookie: "sid=1" } },
    } as WireEvent;
    const snapshot = JSON.parse(JSON.stringify(input));
    scrubEvent(input);
    expect(input).toEqual(snapshot);
  });
});

describe("secrets known by their shape (shared with every SDK)", () => {
  const formats = vectors.secretFormats;
  const put = (frame: string, value: string) => frame.split("{}").join(value);
  const pieces = (text: string) => Array.from({ length: text.length - 7 }, (_, i) => text.slice(i, i + 8));

  it("carries exactly the shared patterns", () => {
    expect(SECRET_FORMATS).toEqual({
      before: formats.before,
      after: formats.after,
      tokens: formats.tokens.map((f) => f.pattern),
      addresses: formats.addresses.map((f) => f.pattern),
    });
  });

  it("hides every value in every frame, once and for all", () => {
    const results: string[] = [];
    for (const format of [...formats.tokens, ...formats.addresses]) {
      for (const [head = "", tail = ""] of format.values) {
        for (const frame of formats.frames) {
          const out = scrubString(put(frame, head + tail));
          expect(pieces(tail).filter((piece) => out.includes(piece)), `${format.name} in ${frame}`).toEqual([]);
          expect(scrubString(out)).toBe(out);
          results.push(out);
        }
      }
    }
    expect(createHash("sha256").update(results.join("\n")).digest("hex")).toBe(formats.digest);
  });

  it("hides one in every field of an event", () => {
    const value = (formats.tokens[0]?.values[0] ?? []).join("");
    const event = JSON.parse(put(JSON.stringify({ ...BASE, ...formats.event }), value)) as WireEvent;
    expect(scrubEvent(event)).toEqual(JSON.parse(put(JSON.stringify({ ...BASE, ...formats.event }), "[scrubbed]")));
  });

  it("leaves ordinary text alone", () => {
    for (const text of formats.stays) expect(scrubString(text)).toBe(text);
  });

  it("stays fast on a long text made of beginnings", () => {
    for (const format of [...formats.tokens, ...formats.addresses]) {
      for (const [head = "", tail = ""] of format.values) {
        const hostile = (head + tail.slice(0, 6)).repeat(400).slice(0, 4000);
        const started = performance.now();
        scrubString(hostile);
        expect(performance.now() - started, format.name).toBeLessThan(250);
      }
    }
  });
});

describe("linear time on hostile input", () => {
  // Error messages often carry user input, and this runs in the customer's
  // own process: a pattern that backtracks on it stalls their app.
  it("scrubs a dotted scheme run followed by a long colon run quickly", () => {
    const hostile = `${"a.".repeat(300)}://${":".repeat(2000)}`;
    const started = performance.now();
    scrubString(hostile);
    expect(performance.now() - started).toBeLessThan(250);
  });
});
