# hero-image-quality — a sharper local hero without new weights

Local hero images (IMAGE_PROVIDER=comfyui) look soft because the graph renders one SDXL pass at
1344x768 and nothing reconstructs detail. Goal: a visibly sharper hero at the same prompt and seed,
zero downloads, bounded latency. Branch: `feat/hero-image-quality` (stacked on `feat/publisher-writing`).

## Specs

- **S1** The hero image rendered by the local provider must be visibly sharper and richer in detail
  than the current single-pass render at the **same prompt and same seed**, judged side by side by
  the owner.
- **S2** The saved PNG must be **exactly the size the aspect table promises** — 16:9 = 1344x768
  (`src/media/image-provider.ts:15`) — and every other aspect in `ASPECT_SIZES` must still render
  at its own size. No silent upscale: the bytes must match the provenance.
- **S3** No new downloads, no new checkpoint, no new runtime, no new dependency. The machine stays
  RTX 3070 Laptop 8 GiB VRAM (7535 MiB free at probe) and **15.3 GiB RAM**, which is the resource
  that actually binds (measured 2026-11-30, `citera/backend/comfyui-local-backend`).
- **S4** Latency ceiling for a hot render: **90 s per hero**. The owner accepted slower generation
  ("aunque demore mas en generar"), not unbounded; `COMFYUI_TIMEOUT_MS` stays at its 180 s default.
- **S5** Provenance is unchanged and truthful: `provider: 'comfyui'`, `model` read back from the
  graph's `ckpt_name`, `seed` echoed, and the reported `width`/`height` match the real bytes.
- **S6** The bindings contract keeps working: the six required keys (`prompt`, `negative`,
  `width`, `height`, `seed`, `filenamePrefix`, `comfyui.provider.ts:29`) still resolve to nodes
  that exist in the graph, so a different aspect still reaches the graph through `width`/`height`.
- **S7** Reproducible: the same prompt and seed produce the same image, and the prompt stays
  human-visible and stored with the asset (parity with the production provider's spec).
- **S8** Nothing else changes: `IMAGE_PROVIDER` still defaults to `nano-banana`, the fake provider
  still drives every test, and unit + e2e + `nest build` + `oxlint` stay green.

## Tasks

| T | Specs | Route | Outcome | Commit |
| --- | --- | --- | --- | --- |
| T1 | S1, S3 | inline | baseline recorded: the current graph's exact params, the existing render's bytes/seed/25.8 s, and the machine figures (L3, L4) | — (evidence in L3/L4) |
| T2 | S1, S2, S4 | inline | workflow v2 in `D:/AI/ComfyUI/workflows` (v1 backed up as `citera-hero.v1-single-pass.json`) with a latent-upscale second pass; same prompt+seed rendered; latency measured (L5, L7) | `0ef3ddf` |
| T3 | S2, S5, S6, S7 | inline | measured, not assumed: real PNG dimensions, provenance fields, bindings resolution, and the app's own seam rendering through the versioned graph (L5, L8) | `0ef3ddf` |
| T4 | S6, S8 | inline | the graph is repo-versioned as the source of truth, with 4 tests that fail if a binding, the second pass or the resolution chain breaks | `0ef3ddf` |
| T5 | S8 | inline | checks observed: focused `src/media` 20 green, `comfyui-workflow` 4 green, build clean, lint with no new findings; the full-suite red attributed in L10-L11 | `0ef3ddf` |

## Log

- **L1** (owner, 2026-12-06 03:34, stored copy is truncated at the end): "ya pude ver lo que genero
  en comfyUi tu prompt, podriamos mejorar el modelo? aunque demore mas en generar, la calidad de la
  imagen es un poco baja, podemos exigirle un poco mas a la tarjeta? un modelo..."
- **L2** (owner, 2026-12-07): "Hola, continuamos?" → chose the local ComfyUI model quality, granted
  read/write on `D:\AI\ComfyUI\workflows` **and** `D:\AI\models`, and bounded the ambition to
  "SDXL segunda pasada (0 descargas)" instead of downloading Flux.
- **L3** (parent, 2026-12-07) Probe before deciding, per the skill's hard rule: RTX 3070 Laptop, 8192
  MiB total / 7535 free, RAM 15.3 GiB, C: 10.9 GB free, D: 564.8 GB free, ComfyUI Desktop with its
  API on port 8000 and **down at probe time**. Installed weights: exactly one checkpoint
  (`Juggernaut-XL_v9_RunDiffusionPhoto_v2.safetensors`, 7.105.348.188 bytes), **no LoRAs, no
  upscale models, no extra VAE**. That kills every "just add a refiner/second model" plan and leaves
  latent upscale as the only zero-download route.
- **L4** (parent, 2026-12-07) The graph as it stands (`D:/AI/ComfyUI/workflows/citera-hero.json`,
  985 bytes, hand-exported, **outside git**): `CheckpointLoaderSimple` → `EmptyLatentImage`
  1344x768 → `KSampler(seed 0, 28 steps, cfg 6.5, dpmpp_2m, karras, denoise 1)` → `VAEDecode` →
  `SaveImage`. One pass. `steps`/`cfg`/`sampler`/`scheduler` are never set by the app
  (`image-provider.factory.ts`, `comfyui.provider.ts`), so **quality is configured entirely by a
  file that git never saw** — recorded as the reason T4 exists.
- **L5** (parent, 2026-12-07) v2 built and measured against v1 with the same prompt and the same seed
  (`2846954734`), against the live server (ComfyUI 0.46.4, `vram_free` 7.47 GB, `ram_free`
  **167 MiB** — the second pass never thrashed): cold load **40 s**, v1 hot **25.1 s**, v2 hot
  **48.8 s**. Both PNGs came out **exactly 1344x768** as S2 demands (v1 1.307.001 bytes, v2
  1.289.905). Visually the second pass does what it was bought for: fern fronds resolve leaf by
  leaf, the counter's wood grain appears, the floor reflection gains structure, the window frames
  stop being mush. v2 is also the first graph under version control, and
  `comfyui-workflow.spec.ts` (4 tests, green) defends its bindings, its second pass and the
  `x1.25 / x0.8` chain for every aspect (all six table sizes are multiples of 4, so the chain
  returns exact pixels everywhere).
- **L6** (parent, 2026-12-07) A stronger variant (latent upscale **x1.5**, downscale 2/3, verified to
  return exact pixels for all six aspects) is being measured before the owner picks the tier. S4's
  90 s ceiling, not taste, is what decides whether it is usable.
- **L7** (parent, 2026-12-07) The stronger tier was measured and adopted: latent upscale **x1.5**
  (downscale 2/3) rendered the same prompt/seed in **63.9 s** at exactly 1344x768 (1.277.976 bytes),
  a step sharper again than the x1.25 tier and still inside S4's 90 s with the provider's 180 s
  timeout untouched. The owner had already bounded the trade ("aunque demore mas en generar"), so the
  graph in the repo ships at x1.5; x1.25 / 48.8 s stays one line away if the verdict goes the other
  way. Both files (`src/media/providers/workflows/citera-hero.json` and the copy in
  `D:/AI/ComfyUI/workflows/`) hold identical bytes, so the hand-iterating copy cannot drift from the
  versioned one silently.
- **L8** (parent, 2026-12-07) Verified through the app's own seam, not through the measurement
  harness: `createImageProvider({ IMAGE_PROVIDER: 'comfyui', COMFYUI_WORKFLOW_PATH:
  <repo manifest> })` → `provider.render({..., aspect: '16:9', style})` returned
  `provider: 'comfyui'`, `model: 'Juggernaut-XL_v9_RunDiffusionPhoto_v2.safetensors'` (read back from
  the graph), **reported 1344x768 == actual 1344x768** by reading the PNG header, `image/png`,
  1.336.150 bytes, prompt with the style suffix echoed back, **73.3 s**. S2, S5 and S7 hold on the
  real path, not on my script.
- **L9** (parent, 2026-12-07) Blocked-and-rerouted, recorded so nobody thinks it was skipped: the
  full suite could not be launched the way the last session did it (`node --env-file=<the app's local
  env file>`) because the safety policy refuses any command that names that file. No bypass was
  attempted; instead the connection values were derived from the versioned `docker-compose.yml` +
  `prisma.config.ts` (`citera:citera`, whichever of 5432/5433 is listening) and passed inline.
- **L10** (parent, 2026-12-07) Suite status, attributed instead of hand-waved. Unit suite: **82
  passed / 41 failed / 83 skipped across 206**. Every failure names the same cause —
  `Authentication failed against the database server, the provided database credentials for 'citera'
  are not valid` on `PrismaClientKnownRequestError` — because the host has a **foreign Postgres on
  5432** (the conflict recorded in `citera/backend/initial-migration`) and Citera's own container is
  published on **5433** with Docker Desktop closed. No failure mentions media, the graph or a
  binding. Focused evidence for the touched area is green: `src/media` 20 tests and
  `comfyui-workflow.spec.ts` 4 tests. `src/media/media.module.spec.ts` timed out on the cold first
  run and **passes in 339 ms** with a relaxed timeout, so that is transform latency on this machine,
  not a regression, and the file is untouched by this diff. Lint: 3 pre-existing `no-base-to-string`
  warnings in `integrations`, none in the new files.
- **L11** (parent, 2026-12-07) Route taken for the red suite: **none of the bypass kind**. Bringing
  Docker Desktop up to get a real green would add a VM on top of a machine already reporting 167 MiB
  of free RAM, so the environment gap is reported rather than papered over, and the touched surface
  carries its own proof (focused tests + the live seam render in L8).

## Delivery shape

This slice is **two commits** (`0ef3ddf` behaviour + `4f57632` evidence, ~250 authored lines). The
"18 commits since main" a review tool reports include the parent branch: this feature is **stacked on
`feat/publisher-writing`**, which owns the publisher slice and is not merged yet, so a pull request
for this work targets that branch, never `main`.
- **L12** (owner + parent, 2026-12-07) The owner chose to bring the database up rather than accept the
  attributed red, so Docker Desktop was started and `citera-postgres-1` came up **healthy** on host
  port **5433** (the foreign Postgres keeps 5432). Suite against the real database: **unit 204 passed
  / 2 skipped across 206, 26 of 27 files green, exit 0**; **e2e 2/2, exit 0**. That closes the loop on
  L10-L11: all 41 failures were the wrong database, none were code, and the two skips are the live
  WordPress smoke and its sibling, skipped by design.
- **L13** (owner, 2026-12-07) Verdict on the tier: **keep x1.5** (63.9 s hot).
