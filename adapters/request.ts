import type { WireRequest } from "../types.ts";

export function pathOf(url: string): string {
  return url.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, "").split(/[?#]/, 1)[0] || "/";
}

interface HandlerArgLike {
  method?: unknown;
  url?: unknown;
  httpMethod?: unknown;
  path?: unknown;
  rawPath?: unknown;
  requestContext?: { http?: { method?: unknown } };
}

export function requestFromHandlerArg(arg: unknown): WireRequest | undefined {
  try {
    if (!arg || typeof arg !== "object") return undefined;
    const from = arg as HandlerArgLike;
    const method = from.method ?? from.httpMethod ?? from.requestContext?.http?.method;
    const url = from.url ?? from.rawPath ?? from.path;
    if (typeof method !== "string" || typeof url !== "string") return undefined;
    return { method, path: pathOf(url) };
  } catch {
    return undefined;
  }
}
