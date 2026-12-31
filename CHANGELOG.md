# Changelog

## 0.6.3 (2026-12-31)


### Bug Fixes

* **errors-js:** keep the scope of an error's latest throw
* **errors:** cover upgraded connections, listeners and background coroutines with the request's scope
* **errors:** keep startup tags in coroutines, nested middleware's user, and later connection errors apart
* **errors:** keep user, tags, context and breadcrumbs per request and job in JavaScript, Go and PHP
* **errors:** keep user, tags, context and breadcrumbs per request and job in JavaScript, Go and PHP

## 0.6.2 (2026-12-30)


### Bug Fixes

* **errors:** one event that is too large no longer blocks the ones after it (REA-2348)
* **errors:** one event that is too large no longer blocks the ones after it (REA-2348)

## 0.6.1 (2026-12-23)


### Bug Fixes

* **errors:** scrub credential values in JSON, dict, colon and Authorization text (REA-2171)

## 0.6.0 (2026-11-13)


### Features

* **errors-js:** source-map uploads send an API key and print the server's warning


### Bug Fixes

* **errors:** scrub credential values in name=value text and query strings (REA-1260)

## 0.5.0 (2026-11-08)

### Features

* Scrubbing: a case-insensitive key-name denylist (password, secret, token, api key, authorization, credential, private key, access key, session) is applied to tags, context, device, request headers, breadcrumb data and frame locals before the pattern scrub. Matching is by whole camelCase or snake_case segment, so "tokenizer" is not caught.
* Scrubbing: new pattern rules for AWS access key ids, Stripe webhook signing secrets and credentials in URL userinfo (the host stays readable).
* A `beforeSend` filter that fails closed, used to keep customer personal data out of RealUptime's own telemetry.
* New DSNs name the dedicated intake host, `ingest.realuptime.io`. DSNs already issued keep working.

### Bug Fixes

* The default `fetch` is bound, which fixes "Illegal invocation" in browsers.
* Source-map uploads from a DSN on the intake host go to `realuptime.io`, the host that serves the upload route, instead of getting a 404.

## 0.4.0 (2026-08-24)

First published release.

### Features

* Error capture with bounded buffering and honest drop counters, no runtime dependencies.
* Scrub-by-default for sensitive values before an event leaves the process.
* Wire contract v2: identity, tags, context and device fields.
* Breadcrumbs, custom fingerprints, and Express and Next.js adapters.
* Source-map upload core, with Vite and webpack plugins.
* An opt-in user feedback dialog attached to events, scrubbed like any other event.
* Additive-only custom scrub rules served for the project.
