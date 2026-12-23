/**
 * PII scrub-by-default, client-side (the internal-docs repo's errors-plan.md, "PII
 * scrub-by-default, specified"). Runs BEFORE serialization so the sensitive
 * value never transits realuptime's wire; the server runs the same rules
 * again as a second net (packages/db/error-scrub.ts), and the shared
 * vectors in scrub-vectors.json pin all implementations -- this one, the
 * Python SDK's, and the server's -- to byte-identical behavior.
 *
 * The rules, in the order they run over every scrubbed string:
 *
 *   0. URL userinfo credentials (`scheme://user:pass@host`, REA-474): the
 *      userinfo is replaced whole; the host stays readable. Runs first so a
 *      password that happens to look hex- or base64-shaped is not partially
 *      eaten by a later rule before the URL rule can see the whole userinfo.
 *   1. JWT three-dot shape (`eyJ...` header, two more base64url segments).
 *   2. Prefixed keys: sk_/pk_/rk_/ghp_/gho_/ghs_/xox?_/rua_/rue_/ru_live_/
 *      whsec_ (REA-474) followed by 8+ token characters.
 *   2b. AWS access-key ids (REA-474): AKIA/ASIA followed by exactly 16
 *      uppercase-alnum characters.
 *   3. Card-shaped digit runs: 13-19 digits, optional space/dash
 *      separators, passing Luhn. A digit run that fails Luhn is an order
 *      id, not a card, and stays.
 *   4. Long hex runs (32+).
 *   5. Long base64-ish runs (40+, no slash -- file paths stay readable).
 *
 * BEFORE any of the above, a KEY-NAME denylist pass (REA-474) runs over
 * every flat string map (tags, custom context, device, breadcrumb data,
 * stack-frame locals) and over request headers: a key whose name -- read as
 * whole snake_case/camelCase segments, so "tokenizer" and "authentic" do
 * NOT match "token" and "auth" -- is password, passwd, secret, token,
 * api_key/apikey, auth, authorization, credential(s), private_key,
 * access_key, or session, has its value replaced whole regardless of shape.
 * For headers this is folded into the existing REMOVED_HEADERS check (same
 * allowFields opt-back-in); for the other maps it is unconditional, the
 * same as the maps' key set itself.
 *
 * Scrubbed strings: the message, every request header value, the request
 * path and route, every breadcrumb message and breadcrumb data value
 * (Phase 3), any source-context lines a frame carries (a hardcoded secret
 * in source code must not ride a stack trace), and every v2 field a
 * customer can put their own bytes in -- the user id, every tag value,
 * every custom-context value, every device value, and every captured local
 * variable. NOT scrubbed: frame file paths, function names and line/column
 * numbers (they are the product), exceptionType, release, environment, and
 * tag/context KEYS (a key is a label the integrator chose, and scrubbing it
 * would make an issue's tag filter depend on whether the value beside it
 * happened to look like a card number).
 *
 * REMOVAL (value replaced whole) unless the field is allow-listed:
 *
 *   - Headers: Authorization, Proxy-Authorization, Cookie, Set-Cookie,
 *     case-insensitive, allow-listed by lowercased header name.
 *   - Identity (v2, REA-182): `user.email` and `user.username`, allow-listed
 *     by those exact dotted names. `user.id` is NOT removed: an opaque
 *     identifier in the customer's own key space is the field that makes
 *     "how many users hit this" answerable, and it is not contact data.
 *
 * `allowFields` opts a field back in BY NAME, per field and explicit in
 * code, never a global switch -- and an allowed field's value still passes
 * the pattern scrub, so opting one back in can never smuggle a raw token
 * through.
 */
export const SCRUBBED = "[scrubbed]";
/** Headers whose value is removed whole unless the field is allow-listed. */
const REMOVED_HEADERS = new Set(["authorization", "proxy-authorization", "cookie", "set-cookie"]);
/** Identity fields removed whole unless allow-listed by these exact names.
 * `user.id` is deliberately absent: see the module doc. */
export const REMOVED_USER_FIELDS = ["user.email", "user.username"];
const URL_CREDS_RE = /\b([a-zA-Z][a-zA-Z0-9+.-]{0,31}):\/\/[^\s/@:]+:[^\s/@]+@/g;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/g;
const PREFIXED_KEY_RE = /\b(?:sk|pk|rk|ghp|gho|ghs|xox[a-z]|rua|rue|ru_live|whsec)_[A-Za-z0-9_-]{8,}/g;
const AWS_KEY_RE = /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g;
const CARD_RE = /(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g;
const HEX_RE = /\b[0-9a-fA-F]{32,}\b/g;
const BASE64_RE = /(?<![A-Za-z0-9+_=-])[A-Za-z0-9+_-]{40,}={0,2}/g;
/** Key-name denylist (REA-474): normalized (lowercased, separator-joined)
 * segments that mark a field as sensitive by name alone, regardless of what
 * its value looks like. Kept as single normalized words/compounds so a
 * whole-segment match never fires on a substring -- "tokenizer" is one
 * segment, "tokenizer", not "token" plus a suffix. */
const KEY_DENYLIST = new Set([
    "password",
    "passwd",
    "secret",
    "token",
    "apikey",
    "auth",
    "authorization",
    "credential",
    "credentials",
    "privatekey",
    "accesskey",
    "session",
    // REA-1260: names that carry credentials in query strings and form text.
    "pw",
    "pwd",
    "passphrase",
    "sig",
    "signature",
    "sid",
    "otp",
]);
/** Splits a key into lowercase segments on camelCase boundaries and any
 * non-alphanumeric separator (snake_case, kebab-case, dotted). */
function keySegments(key) {
    return key
        .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
        .split(/[^a-zA-Z0-9]+/)
        .filter(Boolean)
        .map((s) => s.toLowerCase());
}
/** True when some contiguous run of a key's segments, joined with no
 * separator, equals a denylisted word exactly -- catches "api_key",
 * "apiKey" and "db_password" alike, without matching "tokenizer" or
 * "authentic". */
export function isKeyDenylisted(key) {
    return segmentsDenylisted(keySegments(key));
}
function segmentsDenylisted(segments) {
    for (let i = 0; i < segments.length; i++) {
        let joined = "";
        for (let j = i; j < segments.length; j++) {
            joined += segments[j];
            if (KEY_DENYLIST.has(joined))
                return true;
        }
    }
    return false;
}
// The named-value rule: the value after a credential name is replaced, however
// the pair is written. A scan by hand: a name and its separator are matched
// with bounded lengths, a value is read forward once, so it is linear in the
// input. Quoted values always go. An unquoted value after a colon stays when it
// is one of PROSE_WORDS ("token: expired"), and after a name that is also an
// everyday word (WEAK_NAMES) unless it looks like a credential. Every SDK and
// the server run the same steps in the same order; the shared vectors pin them.
const words = (list) => new Set(list.split(" "));
const WEAK_NAMES = words("auth session sig signature sid");
const ERROR_TAILS = words("error errors exception");
const MESSAGE_TAILS = words("error errors exception exceptions warning failure failures failed expired invalid " +
    "missing required rejected denied revoked mismatch malformed unauthorized unsupported unknown disabled found");
const PROSE_WORDS = words("null none nil undefined true false nan string number boolean bool str int bytes any object " +
    "expired invalid missing required empty blank malformed revoked rejected denied failed incorrect wrong " +
    "mismatch unexpected unauthorized unsupported unknown disabled optional not no is are was has have must " +
    "should cannot can could may the a an");
const SCHEMES = words("bearer basic negotiate ntlm token apikey jwt dpop");
const PARAM_SCHEMES = words("digest hawk oauth signature aws4-hmac-sha256");
const PAIR_HEAD_RE = /([A-Za-z0-9_.[\]-]{1,64})(?![A-Za-z0-9_.[\]-])(\\{0,7}["'`])?([ \t]{0,32})(=>|:=|={1,3}|:)([ \t]{0,32})/g;
const QUOTE_OPEN_RE = /(?:[bBuUrRfFnN]|[bB][rR]|[rR][bB]|(\\{1,7}))?["'`]/y;
const SCHEME_RE = /([A-Za-z0-9-]{1,20})[ \t]{1,32}/y;
const PORT_RE = /^[0-9]{1,5}(?:[^A-Za-z0-9]|$)/;
const BARE_STOPS = "&#;,\"'<>";
const isIn = (set, c) => c !== undefined && set.includes(c);
const isWord = (c) => c !== undefined && /[A-Za-z0-9_]/.test(c);
function matchAt(re, s, i) {
    re.lastIndex = i;
    return re.exec(s);
}
function credentialIn(segments) {
    let weak = true;
    let last = false;
    for (let i = 0; i < segments.length; i++) {
        let joined = "";
        for (let j = i; j < segments.length; j++) {
            joined += segments[j];
            if (!KEY_DENYLIST.has(joined))
                continue;
            weak = weak && WEAK_NAMES.has(joined);
            last = last || j === segments.length - 1;
        }
    }
    return { weak, last };
}
function quotedEnd(s, from, size, slashes, q) {
    let run = 0;
    for (let i = from; i < size; i++) {
        if (s[i] === "\\") {
            run++;
            continue;
        }
        if (s[i] === q) {
            const next = i + 1 < size ? s[i + 1] : undefined;
            if (run < slashes)
                return [i - run, i - run];
            if (run % (2 * slashes + 2) === slashes && !isWord(next)) {
                if (slashes !== 0 || next !== q)
                    return [i - slashes, i + 1];
                i++;
            }
        }
        run = 0;
    }
    return [size, size];
}
/** The opening quote at i: where its content starts, and its backslashes. */
function quoteAt(s, i) {
    const m = matchAt(QUOTE_OPEN_RE, s, i);
    return m && [i + m[0].length, m[1]?.length ?? 0];
}
function groupEnd(s, from) {
    let depth = 0;
    let run = 0;
    let i = from;
    while (i < s.length) {
        const c = s[i];
        if (c === "\\") {
            run++;
            i++;
            continue;
        }
        if (isIn("([{", c))
            depth++;
        else if (isIn(")]}", c)) {
            depth--;
            if (depth === 0)
                return i + 1;
        }
        else if (isIn("\"'`", c)) {
            i = quotedEnd(s, i + 1, s.length, run, c)[1];
            run = 0;
            continue;
        }
        run = 0;
        i++;
    }
    return s.length;
}
function bareEnd(s, from, trim) {
    let core = from;
    let i = from;
    while (i < s.length) {
        const c = s[i];
        if (isIn(BARE_STOPS, c) || /\s/.test(c))
            return core;
        if (isIn("([{", c))
            i = groupEnd(s, i);
        else {
            i++;
            if (trim && isIn(")]}\\", c))
                continue;
        }
        core = i;
    }
    return core;
}
function proseAt(s, i) {
    let end = i;
    while (end - i < 16 && isWord(s[end]))
        end++;
    if (!PROSE_WORDS.has(s.slice(i, end).toLowerCase()))
        return false;
    for (let n = 0; n < 8 && isIn(".!?:)]}", s[end]); n++)
        end++;
    return end === s.length || s[end] <= " " || s[end] === "\\" || isIn(BARE_STOPS, s[end]);
}
function weakAt(s, i) {
    if (s.startsWith(SCRUBBED, i))
        return true;
    let end = i;
    while (end < s.length && end - i < 64 && s[end] > " " && s[end] < "\x80") {
        if (isIn(BARE_STOPS, s[end]))
            break;
        end++;
    }
    const value = s.slice(i, end);
    return value.length >= 6 && /[0-9+=]/.test(value) && !PORT_RE.test(value);
}
function lineEnd(s, h) {
    let size = h.value;
    while (size < s.length && s[size] !== "\r" && s[size] !== "\n")
        size++;
    const before = h.start - 1;
    if (!h.quoted && isIn("\"'`", s[before])) {
        let slashes = 0;
        while (slashes < 7 && s[before - slashes - 1] === "\\")
            slashes++;
        return quotedEnd(s, h.value, size, slashes, s[before])[0];
    }
    let run = 0;
    let i = h.value;
    while (i < size) {
        const c = s[i];
        if (c === "\\") {
            run++;
            i++;
            continue;
        }
        if (isIn("\"'`", c)) {
            const at = i - run;
            if (at > h.value && (!isIn(" \t,(=", s[at - 1]) || s.slice(at - 2, at) === "=="))
                return at;
            i = quotedEnd(s, i + 1, size, run, c)[1];
            run = 0;
            continue;
        }
        run = 0;
        i++;
    }
    return size;
}
function tokenEnd(s, i, colon) {
    const end = bareEnd(s, i, colon);
    const open = end === i || s[end - 1] === "=" ? quoteAt(s, end) : null;
    return open ? quotedEnd(s, open[0], s.length, open[1], s[open[0] - 1])[1] : end;
}
function bareValueEnd(s, h, weak, authorization) {
    const { value: i, colon } = h;
    if (colon && proseAt(s, i))
        return i;
    const m = matchAt(SCHEME_RE, s, i);
    const at = i + (m?.[0].length ?? 0);
    const scheme = m && at < s.length ? m[1].toLowerCase() : "";
    if (SCHEMES.has(scheme) || PARAM_SCHEMES.has(scheme)) {
        if (colon && proseAt(s, at))
            return i;
        if (authorization || PARAM_SCHEMES.has(scheme))
            return lineEnd(s, h);
        const end = tokenEnd(s, at, colon);
        if (end > at)
            return end;
    }
    if (authorization && colon)
        return lineEnd(s, h);
    return weak && !weakAt(s, i) ? i : bareEnd(s, i, colon);
}
function scrubNamed(s) {
    let out = "";
    let last = 0;
    let pos = 0;
    for (let m = matchAt(PAIR_HEAD_RE, s, 0); m; m = matchAt(PAIR_HEAD_RE, s, pos)) {
        const [whole, name, quote, before, sep, after] = m;
        const start = m.index;
        const value = start + whole.length;
        const spaced = before !== "" || after !== "";
        const colon = sep === ":";
        pos = value - after.length;
        const segments = keySegments(name);
        if (segments.length === 1 && (segments[0] === "key" || segments[0] === "id")) {
            const word = /([A-Za-z]{1,16}) $/.exec(s.slice(Math.max(last, start - 17), start));
            if (word)
                segments.unshift(word[1].toLowerCase());
        }
        if (!segmentsDenylisted(segments))
            continue;
        const tail = segments[segments.length - 1];
        const open = quoteAt(s, value);
        if (open) {
            if (colon && !quote && ERROR_TAILS.has(tail))
                continue;
            const from = open[0];
            const [end, next] = quotedEnd(s, from, s.length, open[1], s[from - 1]);
            if (end > from) {
                out += s.slice(last, from) + SCRUBBED;
                last = end;
            }
            pos = next;
            continue;
        }
        let weak = false;
        if (colon) {
            if (!quote) {
                if (s[value] === ":" || (!spaced && s.startsWith("//", value)))
                    continue;
                if (MESSAGE_TAILS.has(tail))
                    continue;
                const held = credentialIn(segments);
                weak = held.weak;
                const port = !held.last && !spaced && /[.-]/.test(name);
                if (port && PORT_RE.test(s.slice(value, value + 6)))
                    continue;
            }
        }
        else if (sep === "=>") {
            if (!quote && name[0] !== "[" && s[start - 1] !== ":")
                continue;
        }
        else if (spaced)
            continue;
        const head = { start, value, quoted: quote !== undefined, colon: colon || sep === "=>" };
        const end = bareValueEnd(s, head, weak, tail === "authorization");
        if (end > value) {
            out += s.slice(last, value) + SCRUBBED;
            last = pos = end;
        }
    }
    return last === 0 ? s : out + s.slice(last);
}
function luhnValid(digits) {
    let sum = 0;
    let double = false;
    for (let i = digits.length - 1; i >= 0; i--) {
        let d = digits.charCodeAt(i) - 48;
        if (double) {
            d *= 2;
            if (d > 9)
                d -= 9;
        }
        sum += d;
        double = !double;
    }
    return sum % 10 === 0;
}
/** Applies the five pattern rules to one string. Pure; exported so the
 * vector tests can drive it directly. */
export function scrubString(value) {
    let out = value.replace(URL_CREDS_RE, (_match, scheme) => `${scheme}://${SCRUBBED}@`);
    out = out.replace(JWT_RE, SCRUBBED);
    out = out.replace(PREFIXED_KEY_RE, SCRUBBED);
    out = out.replace(AWS_KEY_RE, SCRUBBED);
    out = out.replace(CARD_RE, (run) => {
        const digits = run.replace(/[ -]/g, "");
        return digits.length >= 13 && digits.length <= 19 && luhnValid(digits) ? SCRUBBED : run;
    });
    out = out.replace(HEX_RE, SCRUBBED);
    out = out.replace(BASE64_RE, SCRUBBED);
    return scrubNamed(out);
}
function scrubRequest(request, allowFields) {
    const out = { ...request };
    if (typeof out.path === "string")
        out.path = scrubString(out.path);
    if (typeof out.route === "string")
        out.route = scrubString(out.route);
    if (out.headers) {
        const headers = {};
        for (const [name, value] of Object.entries(out.headers)) {
            const lower = name.toLowerCase();
            if ((REMOVED_HEADERS.has(lower) || isKeyDenylisted(lower)) && !allowFields.has(lower)) {
                headers[name] = SCRUBBED;
            }
            else {
                headers[name] = scrubString(value);
            }
        }
        out.headers = headers;
    }
    return out;
}
function scrubBreadcrumb(crumb) {
    let data = null;
    if (crumb.data) {
        data = {};
        for (const [name, value] of Object.entries(crumb.data)) {
            data[name] = isKeyDenylisted(name) ? SCRUBBED : scrubString(value);
        }
    }
    return { ...crumb, message: scrubString(crumb.message), data };
}
/** v2: identity. `id` passes the pattern rules; `email` and `username` are
 * removed whole unless the customer opted that exact dotted name in. An
 * opted-in value still passes the pattern rules. */
function scrubUser(user, allowFields) {
    const out = { ...user };
    if (typeof out.id === "string")
        out.id = scrubString(out.id);
    for (const field of REMOVED_USER_FIELDS) {
        const key = field.slice("user.".length);
        const value = out[key];
        if (typeof value !== "string")
            continue;
        out[key] = allowFields.has(field) ? scrubString(value) : SCRUBBED;
    }
    return out;
}
/** v2: a flat string map (tags, custom context, device, frame locals).
 * Values pass the pattern rules; keys are left alone (see the module doc). */
function scrubStringMap(map) {
    const out = {};
    for (const [name, value] of Object.entries(map)) {
        if (typeof value !== "string") {
            out[name] = value;
        }
        else {
            out[name] = isKeyDenylisted(name) ? SCRUBBED : scrubString(value);
        }
    }
    return out;
}
function scrubDevice(device) {
    return scrubStringMap(device);
}
/** Scrubs one event. Returns a new object; the input is never mutated (the
 * caller may still be holding it, e.g. inside an exception handler).
 *
 * v2 fields are touched only when PRESENT: a v1 event goes through here and
 * comes out with exactly the v1 key set it went in with, which is what
 * makes the vector table's v1 expectations still hold byte-for-byte. */
export function scrubEvent(event, allowFields = []) {
    const allowed = new Set(allowFields.map((f) => f.toLowerCase()));
    return {
        ...event,
        message: scrubString(event.message),
        request: event.request ? scrubRequest(event.request, allowed) : event.request,
        breadcrumbs: event.breadcrumbs ? event.breadcrumbs.map(scrubBreadcrumb) : event.breadcrumbs,
        frames: event.frames
            ? event.frames.map((frame) => frame.contextLine != null || frame.preContext?.length || frame.postContext?.length || frame.vars
                ? {
                    ...frame,
                    ...(frame.contextLine != null ? { contextLine: scrubString(frame.contextLine) } : {}),
                    ...(frame.preContext ? { preContext: frame.preContext.map(scrubString) } : {}),
                    ...(frame.postContext ? { postContext: frame.postContext.map(scrubString) } : {}),
                    ...(frame.vars ? { vars: scrubStringMap(frame.vars) } : {}),
                }
                : frame)
            : event.frames,
        ...(event.user ? { user: scrubUser(event.user, allowed) } : {}),
        ...(event.tags ? { tags: scrubStringMap(event.tags) } : {}),
        ...(event.context ? { context: scrubStringMap(event.context) } : {}),
        ...(event.device ? { device: scrubDevice(event.device) } : {}),
    };
}
