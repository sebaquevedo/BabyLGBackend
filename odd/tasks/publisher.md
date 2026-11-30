# Publisher — keyword intake, content plan, article generation, hero image, approve, publish

The last P0 slice: everything the frozen contract describes between a keyword and a published
WordPress post. The pieces exist separately (`AssetsService`, `ImageProvider`, transport-A
credentials, `Website.publishHour`/`autoPublish`); this slice joins them.

## Specs

- **S1 — Jobs are a Postgres table, not BullMQ.** Owner decision (2026-11-28): "no BullMQ; a
  Postgres-backed job table claimed with `FOR UPDATE SKIP LOCKED` behind a `JobQueue` interface,
  plus `@nestjs/schedule` for the calendar." `docs/api-contract.md` §Jobs keeps its queue names
  and idempotency keys (`research:<websiteId>:<date>`, `writing:<planItemId>:<promptVersion>`,
  `publishing:<articleId>:<hash>`) and its rules — "3 attempts with exponential backoff,
  per-website concurrency 1 for `writing` and `publishing` (avoid double publish), every terminal
  failure writes an `activity_log` row with `kind = FAILED`" — but the transport is the Postgres
  table. The contract section is amended by T1, as docs travel with the behavior.
- **S2 — the frozen routes, verbatim.** Contract §Keywords & content plan: `GET/POST
  /websites/:id/keywords`, `POST /websites/:id/keywords/research` (202), `DELETE
  /websites/:id/keywords/:keywordId`, `GET /websites/:id/clusters`, `GET
  /websites/:id/plan?from&to`, `POST /websites/:id/plan`, `PATCH|DELETE
  /websites/:id/plan/:itemId`, `POST /websites/:id/plan/:itemId/generate` (202). Contract
  §Articles: `GET /websites/:id/articles?status=&from=&to=`, `GET
  /websites/:id/articles/:articleId`, `PATCH /websites/:id/articles/:articleId`, `POST
  /websites/:id/articles/:articleId/approve` (DRAFT → APPROVED), `POST
  /websites/:id/articles/:articleId/publish` (202), `POST
  /websites/:id/articles/:articleId/regenerate` (202, keeps the plan item), `GET
  /websites/:id/articles/:articleId/revisions`, `GET /websites/:id/articles/counts`.
  "Long work never blocks a request" (contract §Conventions), so `generate`, `publish`,
  `regenerate` and `research` answer 202 and enqueue.
- **S3 — two state machines, never one ambiguous field.** Contract §Status derivation: the API
  exposes lowercase `planStatus` for `ContentPlanItem.status` (`QUEUED|RESEARCHING → queued`,
  `WRITING → writing`, `READY|APPROVED → review`, `SCHEDULED|PUBLISHING → scheduled`, `PUBLISHED
  → published`, `FAILED|SKIPPED → failed`) and `status` for `Article.status` (`DRAFT → draft`,
  `PENDING_REVIEW → review`, `APPROVED → approved`, `PUBLISHED → published`, `FAILED → failed`),
  "and **never** the raw enum". A plan row carries `planStatus`, plus `articleId` and `status`
  when an article exists. Counters: `review` = articles with status `review`; `queued` = plan
  items with `planStatus` in `queued|writing|scheduled`.
- **S4 — the text provider is a seam, not an import.** Mirrors `ImageProvider`: one
  `TextProvider` interface, `TEXT_PROVIDER=glm|fake` selected by env, an unknown value throws a
  typed configuration error at module instantiation, and the transport is injectable so tests
  never reach the network. Provider decision (owner, frozen in `docs/provider-evaluation.md` §1):
  "nos quedamos con lo que tenemos disponible, nan-builders con GLM". *Open*: the gateway base
  URL, auth header and model id are not documented anywhere in the repo — the implementation
  reads them from env and the exact values stay an owner confirmation, not an invention.
- **S5 — correctness is validated in code, not trusted to the model.** `docs/provider-evaluation.md`
  §1: "Word-count discipline and anchor-mesh rules must be enforced by the prompt contract and a
  validation pass … not trusted to the model." A generated article is rejected (and the job fails
  with a typed reason) when it misses its word range, its required headings, its title/meta
  lengths or its image spec.
- **S6 — hero images travel through the built seams.** `imageService.render(imageSpec)` produces
  bytes with provenance; `AssetsService.create()` stores them; `Article.heroAssetId` points at the
  row and the asset's `meta` keeps `{provider, model, prompt, seed, bytes, width, height}`
  (asset-storage S6). No new storage code in this slice.
- **S7 — publish is off by default and goes over transport A.** Contract §Publishing policy:
  `autoPublish` defaults to `false`, and "when off, a generated article lands in `Article.status =
  PENDING_REVIEW`". Publishing pushes over the already-built transport-A credentials
  (`{mode:'app-password', username, appPassword}`, decrypted through
  `decryptCredentials`), upserts by slug, and records `wpPostId` and `publishedAt`. Contract
  §Integrations: "Accepted and rejected publish attempts are logged to the activity feed without
  raw IPs."
- **S8 — new activity kinds are additive.** `article_drafted` is already named by the contract
  (§overview `meta` discrimination) and `keyword_planned` too; the Prisma enum lacks them, so a
  migration adds them and `overview.service.ts`'s kind mapping keeps working unchanged.
- **S9 — non-goals of this slice.** Brand/catalog/competitors extraction, the DataForSEO research
  provider (`KeywordDataProvider` stays a later slice; `POST /keywords/research` enqueues a job
  that fails typed as "provider not configured" instead of pretending to work), site health, AI
  visibility, socials, backlinks, billing, transport B (the `citera-connector` plugin), and any
  cadence the calendar does not ask for.

## Tasks

| ID | Specs | Route | Evidence |
| --- | --- | --- | --- |
| T1 | S1, S8 | inline | `Job` model + migration `20261129030158_jobs`, `JobQueue` (claim `FOR UPDATE SKIP LOCKED`, attempts, backoff), runner, terminal failure → activity; contract §Jobs amended; 10 tests — `6cb840e` |
| T2 | S2, S3 | worker | keywords (`GET`/`POST` bulk/`DELETE`) + `GET /clusters`, transaction per batch, `409 keyword_duplicate`, 10 HTTP tests — `242fbb1` |
| T3 | S2, S3 | worker | plan calendar (`?from&to`, grouped by day, derived `planStatus`) + CRUD + `/articles/counts`; day helpers extracted to `src/websites/day-window.ts`; 14 HTTP tests |
| T4 | S4, S5 | worker | `TextProvider` seam (glm via injectable transport + fake), prompt contract, `validateArticle` with one reason code per rule; `text.module.ts` closed by the parent after the worker was cancelled mid-flight; 29 tests |
| T5a | S2, S3 | worker | `GET /articles` + `GET /articles/:articleId` with derived `status`, provenance, day window and `revisionCount`; reverse status lookup added to `plan-status.ts` (no duplicate table); 9 HTTP tests |
| T5b | S2, S5, S6, S7 | inline | `POST /plan/:itemId/generate` (202, key `writing:<planItemId>:<promptVersion>`, repeat rules: no-op while pending, re-arm when failed, `409 writing_already_done`) + the `writing` handler (brief → text → `validateArticle` **before** the hero → `ImageProvider` → `AssetsService` → `Article` PENDING_REVIEW → plan item READY → `ARTICLE_DRAFTED` activity) + `Article.heroAssetId` relation + `JobQueue.retry` + `JobRunner` wired in `AppModule`; 11 HTTP/pipeline tests + 1 queue test, `fileParallelism: false` because the queue is global — commit `af3da6d` |
| T6 | S2, S7 | pending | `approve` + `publish` job: transport-A upsert by slug, `wpPostId`, `publishedAt`, activity |
| T7 | S2 | pending | `regenerate` (keeps the plan item) + `revisions` |

## Log

- **L1** (owner, 2026-11-29): "continuamos", then chose the next slice with the words
  "Publisher: plan + generación + push a WordPress" — the one that "desbloquea el producto
  end-to-end: keywords → calendario → artículo GLM → hero (ComfyUI/nano-banana) → aprobación →
  push por transport A".
- **L2** (parent, 2026-11-29): evidence gathered before writing — contract routes read from
  `docs/api-contract.md` §Keywords & content plan (258-271), §Articles (273-325), §Jobs (386-402),
  §WordPress connector (404-418); P0 scope from `docs/product-spec.md` §6 (222-226); provider
  decisions from `docs/provider-evaluation.md` §1-2. Schema already carries `Keyword`, `Cluster`,
  `ContentPlanItem`, `Article`, `ArticleRevision`, `Asset`, `ActivityLog`; the gaps are the job
  table, the `Article.heroAssetId` relation (a bare `String` today) and two `ActivityKind` values.
- **L3** (parent, 2026-11-29): order chosen deliberately — T1 first, because `generate`, `publish`
  and `research` all answer 202 and the queue is what makes that honest; the owner already froze
  its design, so it carries no open decision.
- **L4** (parent, 2026-11-29): T1 done in `6cb840e`. Verified: build + oxlint clean, **81/81 unit**,
  **2/2 e2e**, migration applied. Three things worth remembering:
  (a) `prisma migrate dev` did **not** regenerate the client in Prisma 7 — `npx prisma generate` is a
  separate step, otherwise every `prisma.job.*` fails to type-check;
  (b) the queue is global, so two spec files that both `claim()` steal each other's jobs — queue and
  runner tests live in one file and that file owns (and clears) the `jobs` table;
  (c) a provider whose constructor takes an options object must be registered with `useFactory`,
  or Nest tries to inject the options parameter and the whole app fails to boot.
- **L5** (parent, 2026-11-29): found and fixed a pre-existing time bomb while verifying —
  `overview.service.spec.ts` seeded 25 activities from `now - 25min` while the feed is windowed to
  one day in the site's timezone, so it failed whenever the suite ran inside the 25 minutes after
  local midnight (and passed the rest of the day). Rows are now pinned to a fixed day and the reads
  pass it explicitly. The runner is **not** wired into `app.module.ts` yet: with no handler
  registered, a poller would only burn claims, so it arrives with the first handler in T5.
- **L6** (parent, 2026-11-29): T2 done in `242fbb1` by a worker, verified by me: **91/91 unit**
  (three consecutive runs), build + oxlint clean. S3 turned out not to apply to this surface —
  keywords and clusters carry no status field — so nothing was derived. Clusters cannot be created
  yet (S2/S9): `GET /clusters` stays empty until the research job exists.
- **L7** (owner, 2026-11-29): the native review of T1 stalled on its refuter slot — two identical
  `operation_timeout` failures at the 120 s per-capture budget although the reviewer itself finished
  in 65 s with `mutation_outcome: not_started`. The owner chose to disable receipt-driven
  development **for this clone** (`gentle-ai review mode disable --scope clone`) rather than keep
  paying for retries. T1 therefore has no native verdict: it stands on its own checks (81/81 unit,
  2/2 e2e at the time) and on this document, and the owner's review is the gate now. The global
  switch is untouched, so other clones and future slices can turn it back on.
- **L8** (parent, 2026-11-29): T3 done and verified by me — 14/14 plan tests, **105/105 unit**,
  build + oxlint clean. The contract fixed the route and left the payload shape open, so the shape
  was a design decision: it is now frozen in `docs/api-contract.md` under the calendar route
  (`{ from, to, timezone, days: [{date, items}], counters }`, `articleId`/`status` always present
  and null, counters site-wide and equal to `/articles/counts`). Two open consequences recorded
  there: the counters are not range-scoped, and `GET /articles/counts` lives on the plan controller,
  so T5 must keep `counts` winning over `:articleId`.
- **L9** (parent, 2026-11-29): T4 landed as `afb341b`. The owner stopped for the day while the
  worker was mid-flight; the worker was cancelled, the tree inspected, and only `text.module.ts` was
  missing, so the parent wrote it and verified the result instead of discarding ~2k lines of work:
  **29/29** in `src/text`, **134/134 unit**, **2/2 e2e**, build + oxlint clean. The seam reads env
  inside a `useFactory` for the same reason T1's queue does. `GLM_BASE_URL`, `GLM_TEXT_MODEL` and
  `GLM_API_KEY` remain an owner confirmation — the only thing between this and a real draft.
- **L10** (parent, 2026-11-29): the slice was delivered as PR #1 (`feat/publisher-core`, merged as
  `427e73e`) after T4. T5 was then split in two, because read routes and the generation pipeline are
  different risks (one is a response shape, the other spends model money and writes three tables):
  T5a read routes, T5b generate + handler + runner wiring.
- **L11** (parent, 2026-11-29): T5a verified by the parent — **9/9** articles, **143/143 unit**, **2/2
  e2e**, build + oxlint clean. The worker could not run anything: Docker Desktop had stopped and
  nothing listened on 5433, so it reported `partial` with stubbed-Prisma evidence instead of
  inventing a green. That is the right behaviour; the parent restarted the engine and ran the real
  suite. Two error codes had no contract entry (`article_day_invalid`, `article_range_invalid`) and
  the payload shape was open again, so both are now frozen in `docs/api-contract.md` §Articles.
- **L12** (parent, 2026-11-30): T5b done inline — the pipeline is one behavior (route → job → text →
  validation → hero → article → activity), so splitting it across workers would have separated the
  parts that must agree on ordering. Decisions the contract had left open, frozen in
  `docs/api-contract.md`:
  (a) the 202 body is `{ planItemId, jobId }` — at 202 the article does not exist, so naming it would
  be a lie for the first minute; the client watches `GET /plan`.
  (b) a repeat is not new work: `PENDING`/`RUNNING` is a no-op with the same job, `FAILED` re-arms the
  job (the owner's retry of the *same* work), and `DONE` is `409 writing_already_done` because writing
  a new revision is `regenerate` (T7) and deserves its own revision trail.
  (c) `400 plan_item_brief_missing` when the item has neither keyword nor title: S5 rejects a body that
  never says the keyword, so enqueueing would only burn a generation.
  (d) the brief falls back from the linked keyword to the item's own title.
  Verified: **155/155 unit**, **2/2 e2e**, build + oxlint clean (three pre-existing
  `no-base-to-string` warnings in `integrations`, untouched). Two things worth remembering:
  (a) **the queue is global, so two spec files cannot drain it in parallel** — `claim()` takes any due
  row, and `jobs.spec.ts` clears the table in `beforeEach`. `vitest.config.ts` now sets
  `fileParallelism: false`; the suite went from ~13 s to 33 s, which is cheaper than a flake that
  steals another suite's job. `jobs.spec.ts` owns the queue's rules, `article-generation.spec.ts` owns
  the pipeline that drains it.
  (b) `JobQueue.retry` had to exist: the contract says a retry after a terminal failure "needs a new
  key", which describes a *new version* of the work, and the owner's retry button is the same work.
  `retry` is guarded by status (`job_not_failed`) so it cannot reset the attempts of a running job.
  `autoPublish`'s direct-to-publish branch is deliberately absent: it needs the `publishing` handler
  (T6), and until then every generated article lands in `PENDING_REVIEW`, which is what the contract
  says for the default and never silently publishes. The live end-to-end (real GLM + ComfyUI hero)
  still waits on the `GLM_*` values from the owner and on ComfyUI being up.
- **L13** (parent, 2026-11-30): live smoke of T5b against the owner's ComfyUI, after he started
  ComfyUI Desktop. Real render, no stubs on the image side: `IMAGE_PROVIDER=comfyui` produced a
  **1344×768 PNG of 1.125.396 bytes** (seed 3772799592, `Juggernaut-XL_v9_RunDiffusionPhoto_v2`), the
  whole pipeline (brief → fake text → `validateArticle` → hero → asset → article → activity) took
  **33,995 s**, the plan item ended `READY` and the article `PENDING_REVIEW` with the asset's
  provenance in `meta`. The image is legible and on-brief (an editorial kitchen for the keyword
  "cocinas luminosas"), which is the point of a local backend: free iteration before spending on
  nano-banana. Server state at the time: ComfyUI 0.46.4, `vram_free` 7,47 GB, RAM free ~470 MB — the
  RAM figure is why the machine is the constraint, not the GPU. Two owner inputs still stand between
  this and a *fully* real run: `GLM_BASE_URL`/`GLM_TEXT_MODEL`/`GLM_API_KEY` (text was the fake
  provider here) and `IMAGE_PROVIDER=comfyui` in `back/.env`, which the agent cannot edit.
