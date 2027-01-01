# @realuptime/errors

Zero-dependency error tracking SDK for JavaScript and Node: part of
[RealUptime Errors](https://realuptime.io/errors).

This is a **mirror**. Open issues here. Changes are made in our source
repository and published to this one after each merge.

The Free plan has 10,000 error events a month and needs no card:
[plans and prices](https://realuptime.io/pricing).

## Install

Installable from the package registry (primary) or straight from this mirror's git history (e.g. to pin an exact commit).

```bash
npm install @realuptime/errors
```

```bash
# or, straight from this mirror
npm install github:RealUptimeHQ/realuptime-errors-js
```

## Usage

```js
import * as realuptimeErrors from "@realuptime/errors";

realuptimeErrors.init({
  dsn: "https://realuptime.io/api/errors/v1/ingest/rue_...", // from your project's dashboard
  release: "v2.4.1",
  environment: "production",
});

realuptimeErrors.captureException(someError);
```

### Crashes

In Node, an uncaught exception and an unhandled rejection are reported when
they end the process. Node's exit code, its output and your own
`uncaughtException` and `unhandledRejection` handlers stay as they are.

- Events that still wait are sent while the process exits, also after
  `process.exit()`. The exit waits until they are out, 2 seconds at most, also
  when our server is slow or cannot be reached.
- An error object you pass to `captureException` and then throw on is reported
  once, also after `await flush()`.
- An unhandled rejection ends the process, as Node does without the SDK. Up to
  version 0.6.3 the SDK kept such a process running. To keep it running, add
  your own `unhandledRejection` handler; the rejection is still reported.
- A short-lived second Node process sends these last events. It uses the proxy
  and certificate settings from the environment, but not a dispatcher set in
  your code. With Node's `--permission` it needs `--allow-child-process`.
- In Bun, Deno and an app that carries its own runtime (Electron, a packaged
  single file), events that still wait at the exit are not sent.
- Before Node 20.16 and 22.3, a crash in the first moment after `init` can be
  lost.
- A process that is killed (`SIGKILL`, out of memory) reports nothing.

### Next.js

```js
// next.config.mjs
export default { serverExternalPackages: ["@realuptime/errors"] };

// instrumentation.ts, at your project root
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { registerErrorTracking } = await import("@realuptime/errors/nextjs");
  registerErrorTracking({ dsn: process.env.REALUPTIME_ERRORS_DSN! });
}
export { onRequestError } from "@realuptime/errors/nextjs";
```

Next.js 15 or newer calls `onRequestError` for errors in pages, Server
Actions and Route Handlers. Keep `serverExternalPackages`: without it Next.js
bundles several copies of the SDK, and `setUser` or `captureException` in a
route reaches a copy that was never set up. To cover one Route Handler
yourself, wrap it with `withRouteErrors` from the same import.

### Express

```js
import * as realuptimeErrors from "@realuptime/errors";
import { errorHandler } from "@realuptime/errors/express";

realuptimeErrors.init({ dsn: process.env.REALUPTIME_ERRORS_DSN });

app.use(errorHandler()); // after every route, before your own error handler
```

### Serverless functions

```js
import * as realuptimeErrors from "@realuptime/errors";
import { wrap } from "@realuptime/errors/wrap";

realuptimeErrors.init({ dsn: process.env.REALUPTIME_ERRORS_DSN });

export const handler = wrap(async (event) => {
  // your handler
});
```

`wrap` takes an async handler, sends the error before the platform can freeze
the process, and throws it again. When our endpoint can't be reached this
takes at most 3 seconds.

All imports also work with `require` on Node 20.19, 22.12 or newer.

### Users, tags and context

`setUser`, `setTag`, `setContext` and `addBreadcrumb` apply to the
current request. Every request and every WebSocket connection of a Node
`http` or `https` server has its own scope, also under Express or Next.js,
with no code of yours. Wrap each queue job, and each request of any other
server (`http2`, Bun, Deno), yourself:

```js
await realuptimeErrors.withScope(async () => {
  realuptimeErrors.setUser({ id: job.userId });
  try {
    await run(job);
  } catch (error) {
    realuptimeErrors.captureException(error);
    throw error;
  }
});
```

Report a failed job inside `withScope`, as above. Outside of all scopes,
only an error object that a request or a `withScope` callback threw directly,
not through a promise, is reported with its user.

Tags and context set at startup are on every event. This needs Node 20.16,
22.3 or newer; on an older Node, and in a browser, there is one scope for the
whole process or page.

Promises, timers, and listeners on the request, the response and an upgraded
socket keep the scope they were started in. Listeners on any other emitter run
in the scope of the code that emits:

- With a WebSocket library, call `setUser` directly in its `connection`
  handler, without `withScope` around it.
- A driver that calls back from a connection another request opened can lead to
  that request's scope. Use the driver's promises, or bind the callback with
  `AsyncResource.bind`.

WSGI/ASGI equivalents live in the Python SDK,
[realuptime-errors-py](https://github.com/RealUptimeHQ/realuptime-errors-py).

## Source maps (Vite / webpack plugins)

Upload the `.map` files a production build writes, for the release your
app reports at runtime, so minified JS frames symbolicate on the issue page.
Both plugins read the maps the bundler already wrote and POST them to your
project's source-map endpoint (authenticated by the DSN, the one secret CI
already has). They change nothing in the build output.

```js
// vite.config.js
import { realuptimeSourcemaps } from "@realuptime/errors/vite";
export default {
  build: { sourcemap: true },
  plugins: [realuptimeSourcemaps({ release: process.env.GITHUB_SHA, dsn: process.env.REALUPTIME_ERRORS_DSN })],
};

// webpack.config.js
const { RealuptimeSourcemapsPlugin } = require("@realuptime/errors/webpack");
module.exports = { devtool: "source-map", plugins: [new RealuptimeSourcemapsPlugin({ release: process.env.GITHUB_SHA })] };
```

An upload failure is logged with the server's own message and the build
still succeeds; pass `failOnError: true` to fail the build instead. With no
DSN set (local builds) the plugin logs one line and uploads nothing. Limits:
2MB per map, 50 maps per release, 10 files per request (batched for you).

## What this SDK actually does

- **Never crashes your app.** Every public function catches everything;
  a broken SDK logs once (prefixed `[realuptime-errors]`) and goes quiet.
  An error tracker that crashes the app it watches is worse than none.
- **Scrubs PII by default, client-side**, before anything serializes:
  `Authorization`/`Proxy-Authorization`/`Cookie`/`Set-Cookie` headers are
  replaced whole; card-shaped digit runs (Luhn-checked), JWTs, prefixed API
  keys, and long hex/base64 runs are pattern-scrubbed anywhere they appear
  in the message, request context, breadcrumbs, or captured source lines.
  Opt one field back in with `allowFields: ["x-request-id"]`; there is no
  global "disable scrubbing" switch, by design, and an allowed field's value
  still passes the pattern rules.
- **Never silently drops.** The in-memory buffer (200 events) evicts the
  oldest event when full, counts every eviction, and reports the count on
  the next successful batch, so drops show up on your dashboard instead of
  disappearing.
- **Zero runtime dependencies.** `dependencies` in `package.json` is
  always `{}`, enforced by `wire-contract.test.ts` in this repo, not just
  claimed in prose.

## Config (`init`)

| Option | Type | Default | Notes |
| --- | --- | --- | --- |
| `dsn` | `string` | required | Your project's ingest URL, shown once at creation. Safe in client-side code: it can only submit events to that one project. |
| `release` | `string?` | none | e.g. a git SHA or version tag. |
| `environment` | `string?` | none | e.g. `"production"`. |
| `allowFields` | `string[]?` | `[]` | Lower-cased header/field names to opt back into capture. |
| `captureUnhandled` | `boolean` | `true` | Installs process/window handlers for uncaught exceptions and rejections. |

## Source and build

`index.ts`, `client.ts`, `buffer.ts`, `scrub.ts`, `custom-scrub.ts`, and
`types.ts` are the real, tested source (see the `.test.ts` files beside them). `dist/` is a
plain compile of that source (TypeScript's own compiler, no bundler, ES2022
modules, declarations included) and is what `package.json` actually points
`import`/`types` at, so a plain `npm install` plus `import` works with no
extra build step or type-stripping flag on the consumer's side.

## Version

This mirror tracks SDK_VERSION `0.7.0` in `index.ts`, the string every
event actually carries on the wire.

## Running the tests

The suite sits beside the code in this repository (Node.js 22 or newer):

```bash
npm install
npm test
```

## License

MIT, see [LICENSE](./LICENSE).
