export function pathOf(url) {
    return url.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, "").split(/[?#]/, 1)[0] || "/";
}
export function requestFromHandlerArg(arg) {
    try {
        if (!arg || typeof arg !== "object")
            return undefined;
        const from = arg;
        const method = from.method ?? from.httpMethod ?? from.requestContext?.http?.method;
        const url = from.url ?? from.rawPath ?? from.path;
        if (typeof method !== "string" || typeof url !== "string")
            return undefined;
        return { method, path: pathOf(url) };
    }
    catch {
        return undefined;
    }
}
