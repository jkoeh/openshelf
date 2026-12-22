# Authoring routes with `@hono/zod-openapi`

Routes in this worker are defined with Zod schemas. The schemas drive **runtime validation, TypeScript inference, and the OpenAPI 3.1 spec** — there is no separate spec file to maintain. Edit a schema, and `/api/v1/openapi.json` updates on the next request.

## Pattern

Every route file looks like this:

```ts
import { createRoute, z } from "@hono/zod-openapi";
import { CACHE_IMMUTABLE } from "../constants";
import type { Env } from "../types";
import { ErrorSchema } from "../schemas/error";
import { SlugSchema } from "../schemas/params";
import { createOpenAPIApp } from "../utils/openapi-app";

const ParamsSchema = z.object({
  author: SlugSchema.openapi({ example: "franz-kafka" }),
  title:  SlugSchema.openapi({ example: "the-trial" }),
});

const ResponseSchema = z.object({ /* ... */ }).openapi("MyResponse");

const route = createRoute({
  method: "get",
  path: "/",
  tags: ["books"],
  summary: "Short imperative description",
  request: { params: ParamsSchema },
  responses: {
    200: { description: "Success", content: { "application/json": { schema: ResponseSchema } } },
    404: { description: "Not found", content: { "application/json": { schema: ErrorSchema } } },
  },
});

const app = createOpenAPIApp<{ Bindings: Env }>();

app.openapi(route, async (c) => {
  const { author, title } = c.req.valid("param");
  // ... fetch from R2, return c.json(body, 200, { "Cache-Control": CACHE_IMMUTABLE })
});

export default app;
```

## Rules

- **Use `createOpenAPIApp()`**, not `new OpenAPIHono()` directly. The factory installs a `defaultHook` that turns Zod parse failures into the standard `{ error: { code: "INVALID_PARAM", message } }` 400 body.
- **Every error you can return must be declared** in `responses`. If a route returns 404, list 404. If audio returns 416 on a bad Range, list 416. Otherwise the spec lies.
- **Inside `app.openapi(...)` handlers, return errors with `c.json({ error: { code, message } }, status)` directly.** Do not use `notFound()` / `badRequest()` from `utils/response.ts` — those return raw `Response` objects that bypass response-type checking. Helpers are still used by the global `onError`/`notFound` in `index.ts`.
- **Cache headers** go in the third arg to `c.json(body, status, headers)`. The schema doesn't model headers; that's intentional.
- **Binary endpoints** (audio, cover, epub) declare `content: { "audio/mp4": { schema: { type: "string", format: "binary" } } }` and return `new Response(obj.body, { status, headers })` directly. `app.openapi` does not validate non-JSON response bodies, so streaming and Range/206 handling work unchanged.
- **Mount path params** in `src/index.ts` (e.g. `/api/v1/books/:author/:title/chapters/:number`) must match the names in `ParamsSchema` exactly. The library converts `:author` to `{author}` for the spec.

## Shared schemas

The book route defines owner-only management lookup and DELETE schemas alongside
the public manifest. Delete uses the same verified owner authentication as job
administration, has no cached responses, and rejects active jobs or concurrent
deletion. Its D1 guard remains after interruption until an owner retries cleanup;
generation cannot bypass the guard. Apply migration `0006_book_deletions.sql`
before deploying the updated Worker.

`utils/source-editions.ts` provides the shared source ID schema for Gutenberg,
canonical Standard Ebooks editions and revision-pinned Wikisource editions,
exact EPUB URL validation and source publication slugs. Source search, sync,
reading and generation use this contract. The internal source-EPUB upload route
uses a binary EPUB body, an indexed provider ID and the existing PC credential;
its Zod route documents size/type/auth errors. Inline source reading uses the
validated R2 cache independently of upstream access and audio generation.
Document upload IDs are excluded from public source search and source-EPUB
download. The account upload routes resolve ownership through the session,
and the internal account original and reading routes additionally check a
live job lease. See [Account document imports](user-uploads.md).

The reading-progress routes use the same-origin session and require CSRF
validation on PUT. They return a private position keyed by title, with a
revision check to prevent concurrent overwrites. See
[Reading progress](sessions.md#reading-progress).

For generation routes, each request/response stays in `createRoute` Zod schemas.
Owner and PC bearer tokens are distinct Worker secrets. Browser admin actions
can use the same-origin Google-backed OpenShelf session for the exact verified
owner. Existing owner clients may still use a Google-signed ID token validated
against the configured OAuth client ID and exact verified owner email. See
[browser sessions](sessions.md) for session issuance and access controls. No job
route is cached.
The PC may finish only while its lease token matches a live lease. Legacy
completion validates the published R2 build, then commits the D1 catalog row,
job and source pointer in the same transaction while the lease is live.
Account uploads follow [the creator and publication policy](user-jobs.md).
`POST /api/v1/internal/generation-jobs/{id}/release` uses the heartbeat
request body and requires the PC credential and a live lease. It returns
`200` with `{ "ok": true }` on release and `409 LEASE_LOST` when the job
no longer holds that live lease. See [PC lease release and
recovery](user-jobs.md#pc-lease-release-and-recovery).
Public source and publication searches query D1 with no-store responses. The
PC-authenticated catalog sync/reconciliation routes derive metadata from R2
manifests; the public catalog never scans R2 or reads catalog.json. The database can be
absent in an environment, in which case discovery and job routes return 503.

- `schemas/error.ts` — `ErrorSchema` for `{ error: { code, message } }`. Use for all error responses.
- `schemas/params.ts` — `SlugSchema`, `ChapterNumberStringSchema`. Use for any path param that matches the same regex.

Add new shared schemas here when 2+ routes need them; route-local response schemas stay in the route file.

## Why Zod v3 (not v4)

`@hono/zod-openapi` v0.18.x requires Zod v3 — Zod v4 is a breaking change. The `package.json` pins `zod@^3.23.8`. When `@hono/zod-openapi` v1.x ships with Zod v4 support, upgrade both together.

## Verification after a change

```bash
npm run typecheck         # schemas + handler return types must agree
npm test                  # all 47 tests must pass
npm run dev:local         # boot
curl -s localhost:8787/api/v1/openapi.json | jq '.paths | keys'
open http://localhost:8787/api/v1/docs
```
