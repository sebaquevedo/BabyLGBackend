# WordPress connector slice (transport A — application passwords)

Integrations module, MVP scope only: WordPress via application passwords (transport A).
Transport B (citera-connector plugin), rotate-key, and Google OAuth are later slices.

## Specs

- S1: Transport A is the default, no plugin: core WP REST with a WordPress application
  password. Credentials stored in `Integration.credentials` as
  `{ mode: "app-password", username, appPassword }`, encrypted at rest.
- S2: Status machine per site card (Awaiting → Connected / Action needed, BLG parity):
  `PENDING` = credentials saved but not yet validated by the test step → `CONNECTED` when
  the test publish (connector) or validation ping (app-password) succeeds → `ERROR` when it
  fails or the validation window expires ("Action needed", reason in `lastError`).
  `DISCONNECTED` = no credentials or disconnected.
- S3: WP-side defaults (category, tags, author, default post status, featured image on/off)
  live in `Integration.meta.wpDefaults` — no new table.
- S4: Endpoints per the contract table:
  - `GET /websites/:id/integrations` → kind, status, lastSyncAt, lastError (never credentials).
  - `POST /websites/:id/integrations/:kind/connect` → body superset
    `{ url, mode: "app-password" | "connector", username?, appPassword?, apiKey? }`
    (`username`+`appPassword` required for app-password, `apiKey` for connector).
  - `POST /websites/:id/integrations/:kind/test` → `{ ok, latencyMs, version? }`; for
    WordPress it may run the wizard's test article so `PENDING → CONNECTED`.
  - `DELETE /websites/:id/integrations/:kind` → disconnect and wipe credentials.
  Out of this slice (contract reserves them): `rotate-key` (transport B),
  `/integrations/google/callback`, `/wordpress/ping`.
- S5: `GET/PATCH /websites/:id/settings/publishing` → autoPublish, connector, wpDefaults
  (category, tags, author, defaultStatus, featuredImage — stored in `Integration.meta`).
- S6: Tenancy and errors match the websites module: a foreign user's website answers
  `404 { code: "website_not_found" }`, never `403`; mutating integrations or settings
  requires OWNER/ADMIN (`403 forbidden_role` otherwise); validation errors are
  `400 { code: ... }` with clear codes (`url_invalid`, `mode_invalid`,
  `app_password_invalid`, `connector_body_invalid`, `wp_defaults_invalid`).
- S7: Accepted and rejected publish attempts are logged to the activity feed without raw
  IPs (BLG parity, §12.3). These kinds arrive with the publish queue slice; the `test`
  validation ping of this slice must set `lastSyncAt` but needs no new ActivityKind yet.

## Tasks

| ID | Specs | Route | Commit |
| --- | --- | --- | --- |
| T1 | S2 | inline | `096fc2f` — Prisma migration: `IntegrationStatus` gains `PENDING` |
| T2 | S1 | inline | `096fc2f` — credentials encryption helper (AES-256-GCM, env key) + unit tests |
| T3 | S1, S2, S4, S6 | worker | integrations module: list/connect/test/disconnect + WP validation ping + tests |
| T4 | S5, S6 | worker | settings publishing GET/PATCH with `meta.wpDefaults` + tests |
| T5 | S1–S6 | inline | OpenAPI cross-check, HTTP smoke, work-unit commits |

## Log

- L1: design session 2026-11-15 froze the connector model (human approved): "me gusta la
  propuesta del superset asi cubres distintos casos" — superset connect body accepted,
  application passwords first, plugin extras parked as a later slice. Docs-only freeze;
  implementation started when the human said "continuamos?" on 2026-11-21.
- L2: `Integration` already exists (`prisma/schema.prisma:238`) with `credentials Json?`,
  `meta Json?`, `@@unique([websiteId, kind])`; only the `PENDING` enum value is needed.
  No `IntegrationsModule` yet (`src/` has auth, common, websites).
- L3 (T3 evidence, 2026-11-21): worker delivered list/connect/test/disconnect + WP validation
  ping, 22/22 tests on real Postgres (5433), build green, contract table cross-checked 1:1
  (GET list, POST connect/test, DELETE; connect responds list-row shape + the normalised
  `url`; connector `apiKey` is stored PENDING and its test answers `ok:false` without
  touching state). TDD: RED confirmed by missing-module failure, then GREEN; 18 new service
  tests + 4 crypto tests.
- L4 (R2 finding resolved, 2026-11-21): the shared `RolesGuard` answered 403
  `insufficient_role` while the frozen contract (docs/api-contract.md:207) says
  `forbidden_role`. Aligned the guard to the contract, pinned by
  `test/roles-guard.e2e-spec.ts` (HTTP-level: an EDITOR PATCHing a site gets 403
  `{ code: "forbidden_role" }`; the global prefix lives in `main.ts`, so e2e apps must call
  `setGlobalPrefix('api/v1')` or every route 404s before guards run). Differential check vs
  the old guard: only the 403 message code changes, body shape and status identical.
- L4b (fixture isolation, 2026-11-21): shared test-email suffix `@test.citera.local` let
  auth's afterAll wipe users another suite had just created (parallel-fixture race, FK
  violations). Integrations suite TAG → `@int.test.citera.local`, publishing TAG →
  `@pub.test.citera.local`; full suite 42/42 three consecutive runs, e2e config 2/2.
- L4c (T4 evidence, 2026-11-21): worker delivered GET/PATCH `/settings/publishing` at HTTP
  level (supertest + real guards + real Postgres): GET composes
  `{ autoPublish, publishHour, timezone, connector: false, wpDefaults }` and never creates a
  row; PATCH partial-merges `meta.wpDefaults` in one transaction; EDITOR PATCH → 403
  `forbidden_role`; foreign site → 404 `website_not_found`; wrong shape → 400
  `wp_defaults_invalid`; timezone → `timezone_invalid`; PATCH wpDefaults without an
  Integration row → 400 `wordpress_not_connected` (new additive code, fine as an extension
  of the frozen table).
- L5 (deferred, connector mode): the connector (`apiKey`) transport stores PENDING and
  its test answers `ok:false` with no state change — intentional placeholder until the
  transport-B slice.
- L6 (T5 evidence, 2026-11-21): HTTP smoke against `dist/main.js` on :3999 with the real
  Postgres and a generated key: empty list 200 `[]`; 400 `mode_invalid` / `url_invalid` /
  `kind_invalid`; connect 201 `PENDING` with the URL normalised
  (`https://WWW.SmokeKinesilk.cl/` → `smokekinesilk.cl`); list never exposes credentials;
  dead-host test → 200 `{ ok:false }` and the row flips `ERROR`/`wp_unreachable` (no 500);
  settings GET composes the 5-key object with `wpDefaults: null`; PATCH wpDefaults without
  an Integration row → 400 `wordpress_not_connected` (also wins over the wrong-shape check
  by validation order — fine); policy round-trip 200; unknown key rejected by the global
  pipe; DELETE 204 → `DISCONNECTED` with creds+meta wiped; reconnect after disconnect →
  `PENDING` again; foreign user sees 404 `website_not_found` on both surfaces (never 403);
  role code covered at HTTP level by the e2e suite. OpenAPI lists all five new paths. Smoke
  green end to end.
- L7 (native review closed, 2026-11-21): lineage `review-525193433da78328`, medium tier,
  lenses risk+reliability (both reviewer runs + provider refuter run relayed under user
  consent). Refuter corroborated one CRITICAL introduced finding:
  `R3-reconnect-wipes-wpdefaults` — connect's upsert rewrote `Integration.meta` to
  `{ url }`, so a reconnect silently deleted publishing `wpDefaults`. Corrected in
  `e2b7da2` (merge existing meta, own only the url key; RED→GREEN regression test, 37
  diff lines of the 200 budget), targeted validator approved, acknowledgement burned.
  10 advisory (non-blocking) findings recorded: decrypt-failure 500 mapping, SSRF egress
  scoping of the validation ping, wpDefaults size caps, 403-code rename client blast
  radius, e2e fixture residue, HTTP-level guard coverage for integrations, lenient
  2xx-success shape. All are follow-up candidates, none reopens this review.
