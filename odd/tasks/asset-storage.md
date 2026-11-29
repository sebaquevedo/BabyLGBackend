# Asset storage — generated images need somewhere to live

The publisher generates hero images but nothing persists them: `Asset` rows are never created and
no storage client exists, even though `docker-compose.yml` already runs MinIO and `env.example`
already declares the `S3_*` contract. This slice builds that seam only; the publisher is its first
consumer.

## Specs

- **S1 — one S3-compatible implementation, two endpoints.** Owner decision (2026-11-28):
  Backblaze for production, local for development. Local MinIO and Backblaze B2 must be the *same*
  code path, differing only in environment. User's words: "probamos backblaze? para el storage? o
  en local y ya?" → resolved as: MinIO local, B2 production, one implementation.
- **S2 — public bucket, unguessable keys, no signed URLs.** The WordPress push hands WordPress a
  `heroImageUrl` that WordPress fetches from its own server, so the object must be anonymously
  readable. Keys are random and unguessable; `alt` and provenance live in the DB, never in the
  key. Signing URLs is explicitly out of scope (it would complicate both the push and the
  dashboard `<img>`).
- **S3 — `AssetStorage` contract with an injectable transport.** One interface with two
  implementations: S3-compatible (MinIO/B2) and an in-memory fake. The S3 implementation takes its
  upload transport as a dependency so tests exercise key building, content type and URL
  composition without network access. No test may reach a real bucket.
- **S4 — `AssetsService.create()` uploads first, then writes the row, and undoes the upload if the
  row fails.** Bytes are the expensive artifact; a `Asset` row pointing at a missing object is
  worse than an orphaned object, and an orphaned object must not survive a failed insert. Input:
  `{ websiteId, kind, bytes, mimeType, alt, meta }`; output: the created `Asset`.
- **S5 — Selection by env, misspelling fails loudly.** `ASSET_STORAGE=s3|fake` (default `s3`). An
  unknown value throws a typed configuration error at module instantiation, exactly like
  `IMAGE_PROVIDER` (see `src/media/image-provider.factory.ts`).
- **S6 — Asset metadata carries image provenance.** The existing `Asset.meta` JSON holds
  `{ provider, model, prompt, seed, bytes, width, height }` when the asset came from an image
  provider; no Prisma migration, no new columns.
- **S7 — No HTTP endpoint in this slice.** The service is exported for the publisher. Consumers
  (`articleService`, plan generation) do not exist yet.

## Tasks

| ID | Specs | Route | Evidence |
| --- | --- | --- | --- |
| T1 | S3, S5 | worker | contract + fake + env selection, tests — `f37eb97` |
| T2 | S1, S2 | worker | S3 implementation with injectable transport, tests — `f37eb97` |
| T3 | S4, S6, S7 | worker | `AssetsService`, module wiring, `env.example`, tests — `f37eb97` |

## Log

- **L1** (owner, 2026-11-28): "probamos backblaze? para el storage? o en local y ya?" followed by
  "ok, dale" after the proposal: MinIO local / Backblaze B2 production, one S3-compatible
  implementation behind an `AssetStorage` interface with a fake for tests, public bucket with
  unguessable keys, no signed URLs, and Cloudflare R2 named as the escape hatch if egress becomes
  the cost driver.
- **L2** (owner, 2026-11-28): no BullMQ; a Postgres-backed job table claimed with
  `FOR UPDATE SKIP LOCKED` behind a `JobQueue` interface, plus `@nestjs/schedule` for the calendar.
  That is a later slice and does not change this one.
- **L3** (parent, 2026-11-28): model chosen for production is **Backblaze B2 over its S3-compatible
  API**, with `@aws-sdk/client-s3` as the client; the bucket is public with random keys.
- **L4** (parent, 2026-11-29): slice implemented and committed as `f37eb97`
  (`feat(assets): S3-compatible asset storage with upload-then-record ordering`), on branch
  `feat/image-and-asset-backends` together with the media seam `c15489b`. Native assess of the
  committed range `main..HEAD` returned tier `medium`, `reviewDue: false` (`under_budget`), so no
  native review was started; the branch is local-only with no upstream yet.
- **L5** (parent, 2026-11-29): verification re-run found one impossible test — the cleanup spec read
  the key back from `puts`, but `FakeAssetStorage.remove()` deletes it from `puts` by design, so
  that assertion could never pass. The rule is now asserted through `removals` (exactly one key,
  matching `<websiteId>/hero/<uuid>.png`) plus an empty `puts`. Re-verified: 71/71 unit, 2/2 e2e,
  `prisma migrate status` up to date. Note: Prisma CLI needs `127.0.0.1` for the local database
  (Docker publishes IPv4 only), while the Node client reaches `localhost` fine.
