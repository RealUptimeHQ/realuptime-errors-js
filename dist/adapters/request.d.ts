import type { WireRequest } from "../types.ts";
export declare function pathOf(url: string): string;
export declare function requestFromHandlerArg(arg: unknown): WireRequest | undefined;
