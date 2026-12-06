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
- **S10 — the editor's save (`PATCH /articles/:articleId`).** The contract's table names the route
  and the fields ("title, body, meta fields") and nothing else, so the rules are fixed here:
  - **What it may change:** `title`, `bodyHtml`, `metaTitle`, `metaDescription`, `slug`. At least one
    of them, otherwise `400 article_patch_empty`.
  - **What it may never change:** `status`, the approval trail (`approvedById`/`approvedAt`),
    provenance (`model`/`promptVersion`), `wpPostId`/`publishedAt`, `heroAssetId` and `planItemId`.
    An edit is an edit, not an approval, a re-attribution or a publication.
  - **Shapes:** `title` non-empty after trim (`400 article_title_invalid`), `bodyHtml` non-empty
    (`400 article_body_invalid`), `slug` lowercase kebab-case (the same rule and the same message
    family as S5's slug check) and unique per website (`409 article_slug_taken`, which is
    `@@unique([websiteId, slug])` said out loud instead of surfacing a Prisma error). `metaTitle`
    and `metaDescription` reuse `META_TITLE_MAX_LENGTH`/`META_DESCRIPTION_MAX_LENGTH` from
    `src/text/article.ts` — one definition, never a second copy of the numbers.
  - **`wordCount` is recomputed** with `articleWordCount()` whenever `bodyHtml` changes: a stored
    count that no longer matches the text is a lie the list column shows.
  - **The S5 rules do not apply.** Word range, required headings and "the keyword must appear" are
    the *generator's* contract: an editor must be able to shorten a paragraph or rename a heading.
    Applying S5 here would make the save button unable to save.
  - **A published article stays published.** The site keeps the previous body until the next
    `publish` upserts it (same consequence as a regenerate, L14(c)); reverting to `review` on an
    edit would hide a live post from the dashboard.
  - **Response:** `200` with the article detail, the same shape `GET /articles/:articleId` serves.
- **S11 — the REST base is discovered, not assumed** (found against `devconcept.cl`, 2026-12-05).
  WordPress advertises `/{site}/wp-json/` as its REST root, but that path only answers when the
  server rewrites it: with plain permalinks — or a host whose `.htaccess` lost the rule — Apache
  answers its own HTML 404 while WordPress's own fallback (`/index.php?rest_route=/wp/v2/...`)
  works. A transport that hardcodes `wp-json` cannot connect to those sites at all, and the failure
  is misattributed (`wp_unreachable` although the credentials are perfect).
  Rules: the transport resolves the base **per site** before its first call and remembers it; it
  falls back to the query form only when the pretty path answered **404 with a non-JSON body**, which
  is "the server did not route this", never when WordPress itself answered (a JSON error carries a
  `code` and is a real refusal to surface). The same resolver serves `IntegrationsService`'s
  connect/test ping, so a site either connects and publishes or fails for a reason that is true.
  `fetch` is injectable so both paths are tested offline.
- **S12 — plain http is a local-only exception, decided by the host, not by the variable.** A
  connected site is reached over `https`, always. But publishing needs a WordPress to publish to, and
  a disposable one on this machine (`docker-compose.wordpress.yml`) serves plain http. So
  `WORDPRESS_ALLOW_INSECURE=1` downgrades **only** a loopback host — `localhost`, `127.0.0.1`, `::1`,
  with or without a port — to `http`; every other host keeps `https` even with the switch on, and the
  switch has to be exactly `1` (`true`, `yes`, `0` and empty all mean "not asked for"). A variable set
  in the wrong environment therefore cannot silently downgrade a customer's site to cleartext.
  `connect` accepts a loopback address as a site, which the bare-domain rule alone refuses because it
  has no dot (`localhost.example.com` is a real domain and stays `https`), and
  `schemeFor`/`siteOrigin` are the single definition of the scheme every WordPress base is built
  from. The other half of the pair lives on the WordPress side: core only accepts application
  passwords over plain http when the site declares `WP_ENVIRONMENT_TYPE = 'local'`, which is what the
  compose file sets.
- **S13 — the hero travels to the site as the featured image** (owner decision, 2026-12-06: "vale,
  el texto esta ahi, y la imagen?" → featured image only, parity with the reference, which sets the
  hero as the featured image and never hotlinks).
  Rules:
  (a) When the article has a hero (`heroAssetId`) and the site has not turned the feature off
  (`wpDefaults.featuredImage !== false`), the publishing job uploads the hero to the site's media
  library (`POST /wp/v2/media`) and sends `featured_media` with the post. Absent means on, because
  the hero is part of the article we generated; `false` is the site saying it manages its own
  images.
  (b) The upload happens **once per hero**: `Article.heroMediaId` records the media item and
  `heroMediaAssetId` records which asset it came from, so republishing reuses it and only a *new*
  hero (a regenerate) uploads again. Without that, every publish would leave another copy in the
  customer's media library.
  (c) A failed upload must not cost the article: the post is pushed without a featured image and
  the `ARTICLE_PUBLISHED` activity payload carries `heroMedia: { ok: false, code }`. An image is not
  worth an unpublished article, and silence about it is not acceptable either.
  (d) The bytes come from our own storage, never from the site: `Asset.storageKey` is stored when the
  asset is written and `AssetsService.read()` fetches through the `AssetStorage` seam (`get`), so a
  private bucket works and nothing needs a public URL.
  (e) Out of scope: inline images inside the body (there are none today), cross-article media dedupe,
  the media item's own `alt_text` (core's binary upload cannot carry it, so it would be a second
  request with its own failure mode — the alt stays on our asset and reaching the site is recorded as
  a follow-up), and `wpDefaults.category/tags/author`, still open as L14(a).

## Tasks

| ID | Specs | Route | Evidence |
| --- | --- | --- | --- |
| T1 | S1, S8 | inline | `Job` model + migration `20261129030158_jobs`, `JobQueue` (claim `FOR UPDATE SKIP LOCKED`, attempts, backoff), runner, terminal failure → activity; contract §Jobs amended; 10 tests — `6cb840e` |
| T2 | S2, S3 | worker | keywords (`GET`/`POST` bulk/`DELETE`) + `GET /clusters`, transaction per batch, `409 keyword_duplicate`, 10 HTTP tests — `242fbb1` |
| T3 | S2, S3 | worker | plan calendar (`?from&to`, grouped by day, derived `planStatus`) + CRUD + `/articles/counts`; day helpers extracted to `src/websites/day-window.ts`; 14 HTTP tests |
| T4 | S4, S5 | worker | `TextProvider` seam (glm via injectable transport + fake), prompt contract, `validateArticle` with one reason code per rule; `text.module.ts` closed by the parent after the worker was cancelled mid-flight; 29 tests |
| T5a | S2, S3 | worker | `GET /articles` + `GET /articles/:articleId` with derived `status`, provenance, day window and `revisionCount`; reverse status lookup added to `plan-status.ts` (no duplicate table); 9 HTTP tests |
| T5b | S2, S5, S6, S7 | inline | `POST /plan/:itemId/generate` (202, key `writing:<planItemId>:<promptVersion>`, repeat rules: no-op while pending, re-arm when failed, `409 writing_already_done`) + the `writing` handler (brief → text → `validateArticle` **before** the hero → `ImageProvider` → `AssetsService` → `Article` PENDING_REVIEW → plan item READY → `ARTICLE_DRAFTED` activity) + `Article.heroAssetId` relation + `JobQueue.retry` + `JobRunner` wired in `AppModule`; 11 HTTP/pipeline tests + 1 queue test, `fileParallelism: false` because the queue is global — commit `af3da6d` |
| T6 | S2, S7 | inline | `POST /articles/:articleId/approve` (DRAFT or PENDING_REVIEW → APPROVED with `approvedById`/`approvedAt`, `409 article_not_reviewable`) + `POST /articles/:articleId/publish` (202 `{articleId, jobId}`, key `publishing:<articleId>:<contentHash>`, `409 article_not_approved` / `409 not_connected`) + the `publishing` handler (transport-A envelope decrypted, upsert by slug, `wpPostId`/`publishedAt`, `ARTICLE_PUBLISHED`) + `autoPublish` branch in the writing handler; `WORDPRESS_TRANSPORT` seam (fetch impl + injectable token); 12 route/handler tests + 1 autoPublish test — `02690bc`, `af2fea0` |
| T7 | S2 | worker | `regenerate` (202 `{articleId, jobId}`, key `writing:<planItemId>:<promptVersion>+rev<n>`, payload `reason: 'regenerate'`, `409 article_not_regenerable`) + `GET /revisions` (`{data:[{id, reason, bodyHtml, createdAt}]}`, replaced body, newest first) + the handler keeps the replaced body as an `ArticleRevision` before it overwrites; 6 HTTP/pipeline tests, RED observed with the routes removed (6/6 failed) — see L15 |
| T8 | S2, S10 | worker | `PATCH /articles/:articleId`: the editor's save (`title`, `bodyHtml`, `metaTitle`, `metaDescription`, `slug`), `wordCount` recomputed, S5 rules deliberately not applied, `409 article_slug_taken`, status/approval/provenance/`wpPostId` untouched; on branch `feat/article-editor-save`, stacked on PR #2 |
| T9 | S11 | worker | REST base resolution per site (`wp-json` → `index.php?rest_route=` only on a 404 that is not JSON), cached per site, shared with `IntegrationsService`'s connect/test ping, injectable `fetch`; tests offline. Found because `devconcept.cl` answers Apache's HTML 404 on `/wp-json/` while `?rest_route=` works |
| T10 | S12 | inline | the local-only scheme exception: `hostOf`/`isLoopbackSiteUrl`/`schemeFor`/`siteOrigin` in `wordpress-rest-base.ts` as the single definition every WordPress base is built from, `connect` accepts a loopback site address, plus `docker-compose.wordpress.yml`, `env.example` and the README recipe; 8 scheme tests + 1 connect test, RED observed by reverting the condition (`url_invalid`); live publish to the local container (`wpPostId` 5) and the live smoke — `3ddf90b`, smoke fix `fd1367b` |
| T11 | S13 | worker (crashed) + parent | hero → media library: `AssetStorage.get` + `AssetsService.read`, `Asset.storageKey`, `Article.heroMediaId`/`heroMediaAssetId`, `FetchWordPressTransport.uploadMedia`, and the publishing handler's upload-once-then-`featured_media` with a recorded fallback; 4 route/pipeline tests + 4 seam tests, live smoke now 2/2 against the local container — `85b9030`, `8a692b5` |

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
- **L14** (parent, 2026-12-05): T6 landed as `02690bc` (approve + publish enqueue) and `af2fea0` (the
  `publishing` handler + the `autoPublish` branch). Verified: build + oxlint clean, **168/168 unit**
  (33 in `src/articles`), **2/2 e2e**. Decisions the contract had left open, frozen in
  `docs/api-contract.md` §Articles:
  (a) `approve` accepts `PENDING_REVIEW` as well as `DRAFT`. The table says "DRAFT → APPROVED", but
  `PENDING_REVIEW` is what the writing handler produces (S7's `autoPublish` off), so a gate that took
  `DRAFT` alone could never approve a generated article. Anything else is `409
  article_not_reviewable`, and a refused approval leaves the row untouched.
  (b) 200 with the article **detail** — the same shape `GET /articles/:articleId` returns — instead
  of a second vocabulary for "the article, just after an action".
  (c) `publish` answers 202 `{ articleId, jobId }` like `generate` does, and its repeat rules differ
  from `generate` in exactly one place: `DONE` is **not** `409`. The contract's key is
  `publishing:<articleId>:<hash>` of the *content*, and pushing the same text twice is an upsert of
  the same post, so a repeat answers the stored job; edited text hashes differently and is new work
  on its own. `FAILED` re-arms the same row, as `generate` does.
  (d) An unconnected site is `409 not_connected` **before** the enqueue: a job that cannot read
  credentials would only burn three attempts to say so.
  (e) A `draft` push (`wpDefaults.defaultStatus = 'draft'`) records `wpPostId` but keeps the article
  `APPROVED` and `publishedAt` null, and the feed row carries `status: 'draft'`. Claiming `published`
  for a post WordPress did not publish would be a lie the dashboard repeats.
  (f) `autoPublish` on: the writing handler approves the draft itself (`approvedById` null,
  `approvedAt` set, which is what the Overview's provenance documents) and enqueues the push. It
  enqueues even when nothing is connected: the failure then shows in the feed as a `FAILED` row
  naming `not_connected`, which beats an article that silently never went out.
  Open consequences, deliberately not resolved here:
  (a) `wpDefaults.category`, `.tags`, `.author` and `.featuredImage` are **not** sent. They are
  stored as names and a boolean, while WordPress wants term ids and an attachment id: category/tags
  need a term lookup and `featuredImage` needs a `/media` upload of the hero. Sending a name where
  core expects an id makes every publish fail with a 400, so the slice sends title, slug, content,
  excerpt and status and records the gap instead of faking it.
  (b) A rejected push retries three times even when retrying cannot help (`wp_auth_failed`). The
  contract's retry policy is uniform and this slice did not invent a non-retryable class; the failed
  attempts are visible in the feed, which is what the owner needs to fix the credential.
  (c) `GET /articles/:articleId` still reports a `PUBLISHED` article's `wpPostId` after a regenerate
  moves it back to `review`: the post on the site still holds the previous body until the next
  publish upserts it, so the id is the truth about the site, not about the row.
  (d) **`npm test` does not load `.env`**, so it falls back to `postgresql://citera:citera@localhost:
  5432/citera` while this machine's container publishes **5433** and another Postgres holds 5432 —
  every suite fails with "the provided database credentials for `citera` are not valid". Both the
  suite and the e2e config need `node --env-file=.env ./node_modules/vitest/vitest.mjs run`, which is
  what the runs above used. Fixing it properly means loading `.env` in `vitest.config.ts`; that is
  shared test bootstrap, so it is left as an owner decision rather than smuggled into this task.
  Remembered: the worker/agent environment must start Docker Desktop before any run, and the queue's
  global claim means a spec that drains must clear the rows it did not create.
- **L15** (parent, 2026-12-05): T7 landed by a worker (`src/articles/article-revisions.spec.ts`), with
  the service, the handler snapshot and the types written by the parent while it ran; the parent ran
  build, lint, **174/174 unit** (4 files in `src/articles`, 39 tests) and **2/2 e2e** on the merged
  tree. The worker observed **RED** with the routes removed (6/6 failed with 404) and **GREEN** with
  them, which is the only honest way to know the spec is testing the routes. Two decisions frozen in
  `docs/api-contract.md` §Articles:
  (a) **the key needed an amendment**: `writing:<planItemId>:<promptVersion>` identifies a unit of
  work, and the first generation's `DONE` job under that key would turn every regenerate into a
  silent no-op, so a redraft appends `+rev<n>` (n = revisions on record + 1). The ordinal is stable
  until a revision exists, so a repeated click is the same job instead of two redrafts.
  (b) **the snapshot belongs to the handler, not the route**: the job payload carries
  `reason: 'regenerate'` and the handler records the body it is about to replace. Snapshotting in the
  route would have written a revision per click, before any generation happened, and would have left
  a revision behind for a redraft that failed. A plain generate never sets the reason, so a retry of
  the same work still does not manufacture revisions for content nobody read.
  Consequence worth remembering: regenerating a `PUBLISHED` article moves the row back to `review`
  while `wpPostId`/`publishedAt` stay — the site still holds the previous body until the next publish
  upserts it. That is L14(c), now reachable in practice.
  The slice's P0 scope is complete: keywords → calendar → article → hero → approval → push to
  WordPress, every route in S2 answered. What is still missing is owner input, not code:
  `GLM_BASE_URL`/`GLM_TEXT_MODEL`/`GLM_API_KEY`, `IMAGE_PROVIDER=comfyui`, and `PATCH
  /articles/:articleId` (the one route in the frozen table no task claimed — the editor's save).
- **L16** (parent, 2026-12-05): `src/articles/wordpress.transport.smoke.spec.ts` — the only test that
  talks to a **real** WordPress, skipped unless `WP_SMOKE_URL` + `WP_SMOKE_USER` +
  `WP_SMOKE_APP_PASSWORD` are set (`WP_SMOKE_INSECURE=1` allows plain HTTP for a local container). It
  proves the two calls core actually wants — lookup by slug (`status=any&context=edit`), then create
  or update — and asserts the upsert returns the **same** post id, then deletes the post with
  `force=true` so nothing is left on the owner's site. Every other spec fakes the transport, which is
  what keeps the suite offline but also means the HTTP shape was, until now, unproven against a real
  site. It posts a **draft** on purpose: a smoke must never publish to somebody's site.
- **L17** (owner, 2026-12-05 → parent, 2026-12-06): "dale en local, asi pruebas cuanto quieras",
  then "dame la url donde corres el docker de wordpress para ver lo que publicas, dame la url de la
  publicacion tambien". The session that started this died mid-flight; the work resumed from the
  working tree and the running container, not from chat history.
  What it bought: a **real** end-to-end publish, not a fake transport. An article travelled
  keywords → calendar → text → hero → approve → push over transport A and landed on the local
  WordPress: `wpPostId` 5, `PUBLISHED`, `http://localhost:8090/cocinas-luminosas-en-santiago-de-chile/`.
  Doing that needed the site, and the site needed the scheme exception (S12): WordPress refuses
  application passwords over plain http unless `WP_ENVIRONMENT_TYPE = 'local'`, and the app refuses
  plain http unless the host is loopback **and** `WORDPRESS_ALLOW_INSECURE=1` — deliberately two
  independent halves, so neither can send a customer's site to cleartext.
  Two defects the live run found that no offline spec could:
  (a) **the smoke's flag was decorative.** `WP_SMOKE_INSECURE=1` built a local `base` string while
  the transport took its scheme from `WORDPRESS_ALLOW_INSECURE`; the smoke called `https://localhost:8090`
  and reported `wp_unreachable` against a site that answered perfectly. Fixed in `fd1367b`: it flips
  the variable the app reads and resolves its read-back/cleanup base through `resolveRestStyle`, so
  it follows whichever REST style the site serves. An offline suite is green either way — that is
  the whole argument for one gated smoke against a real site.
  (b) **`docker compose run` recreates the site container** when it does not see the same
  `WORDPRESS_PORT`, and this machine's 8080 belongs to another process, so the recreated container
  came up with no published port at all and the site went silent (curl 000) with the post still in
  the volume. Documented in the README: export the port once.
  Verification observed on the final tree: unit **192/193** (the one skip is the live smoke, by
  design), e2e **2/2**, `nest build` and `oxlint` clean, the live smoke **1/1** green against the
  container with a throwaway application password that was revoked afterwards and no post left
  behind. Test-hygiene note for whoever runs this next: a crashed vitest worker leaves `PENDING`
  `jobs` rows, and the next `jobs.spec.ts` claim takes them — "expected X to be Y" is residue, not a
  regression; the queue is global and the spec assumes it starts empty.
`devconcept.cl` stays **production**: the local container is the only place this slice writes.
- **L18** (owner, 2026-12-06): "vale, el texto esta ahi, y la imagen?" → chose **featured image only**
  ("Solo featured image (paridad BLG)"). The question was fair: the article had a hero
  (`heroAssetId`, 1344×768, alt text) and the post on the site had none, because the slice could
  upload nothing — `wpDefaults.featuredImage` was a switch with no code behind it.
  What landed (S13, T11): the storage seam learned to read (`AssetStorage.get`, `Asset.storageKey`,
  `AssetsService.read`), the transport learned `uploadMedia` (raw body + `Content-Disposition` +
  basic auth, failures mapped like every other call), and the publishing handler uploads the hero to
  the site's media library before the upsert and sends `featured_media`.
  Two rules that were not obvious and are the ones worth keeping:
  (a) **upload once per hero**. `heroMediaId` is the attachment and `heroMediaAssetId` says which
  asset it was made from, so a republish costs nothing while a regenerate (a new asset) uploads once
  more. Keying on the article alone would leave another copy in the customer's library on every
  edit; keying on nothing would upload on every push.
  (b) **an image never costs an article**. A failed read or upload publishes the post without a
  featured image and records `heroMedia: { ok: false, code }` in the `article_published` payload —
  BLG's own graceful fallback, minus the silence.
  Deliberately dropped on review: `uploadMedia` took an `alt` parameter the transport never sent
  (core's binary upload cannot carry `alt_text`), because an interface that promises what it does not
  do is worse than a named gap. The gap is recorded (`docs/pending-work.md` #10) with the reason a
  naive fix is wrong: the attachment already exists after the upload, so a second call that fails
  must not make the next publish upload a duplicate.
  Process note: the worker wrote this unit and **crashed** (`pi exited with code 3221226505`, a
  Windows fail-fast in the harness, not a test failure) before reporting. The parent reviewed every
  changed file, removed the dead parameter, fixed two WordPress test doubles the new interface method
  broke, and reran everything itself — the numbers below are the parent's, not the worker's report.
  Verification observed: unit **200/201** (the skip is the live smoke, by design), e2e **2/2**,
  `nest build` and `oxlint` clean, live smoke **2/2** against `localhost:8090` (a post upsert and a
  real media upload whose `featured_media` core reports back), with the post and the attachment
  deleted afterwards and the throwaway application password revoked — the site holds 2 posts and **0**
  attachments. The article already published as T10 (id `cmxb115zq...`, `wpPostId` 5) has no
  `storageKey`, because it was written before the column existed: republishing it now would record
  the typed `asset_storage_failed` fallback and go out without an image. A hero the owner can *see*
  on the site needs one regenerate with storage and an image provider configured (ComfyUI was off at
  the time), which is a run, not code.
- **L19** (owner, 2026-12-06): "la sesion anterior se cerro, termina lo que estaba haciendose y
  dejalo pusheado". The resumed session found the tree already clean at `0d563a0`, so the first job
  was to **prove** that rather than assume it: build and `oxlint` clean, unit **200 passed / 2
  skipped** (`node --env-file=<local env file> ./node_modules/vitest/vitest.mjs run` — plain
  `npm test` loads no env file and would report the host's 5432 Postgres instead), e2e **2/2**.
  Pushed `a6701a2..0d563a0` (six commits: T9, T10, T11 and their docs) to
  `origin/feat/publisher-writing`; the branch is in sync and T11's evidence stands.
  The one item that is not code stays open, and it is blocked on configuration only the owner can
  set, because the app's local env file is off-limits to the agent: `TEXT_PROVIDER`,
  `IMAGE_PROVIDER`, `COMFYUI_BASE_URL`, `ASSET_STORAGE` and `CREDENTIALS_ENCRYPTION_KEY` are all
  **absent**, so the app process falls back to the fake providers and transport A has no key to
  decrypt a site's envelope. The live smoke proves the featured-image path precisely because it
  injects its own env and keys; the running app cannot render a real hero under today's values.
  Observed at the same time: ComfyUI Desktop is up and serves its API on **8000** (not 8188 — that
  port is a red herring), the local WordPress container answers on `8090`, and
  `docker-compose.wordpress.yml` installs no `wp` CLI, so a fresh application password has to be
  created in wp-admin.
  Written down for the next session: "everything is committed and pushed" is not "the hero is live on
  the site". The gap is six environment values, and it is a run, not a task.
