import { Inject, Injectable } from '@nestjs/common';
import {
  ArticleStatus,
  AssetKind,
  JobKind,
  PlanItemStatus,
  type Job,
} from '../prisma/generated/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { AssetsService } from '../assets/assets.service.js';
import {
  IMAGE_PROVIDER,
  type ImageProvider,
  type RenderedImage,
} from '../media/image-provider.js';
import {
  TEXT_PROVIDER,
  type ArticleBrief,
  type GeneratedText,
  type TextProvider,
} from '../text/text-provider.js';
import { validateArticle, type ValidatedArticle } from '../text/article.js';
import { JOB_QUEUE, publishingKey, type JobQueue } from '../jobs/job-queue.js';
import type { JobHandler } from '../jobs/job-runner.service.js';
import { articleContentHash } from './content-hash.js';

/**
 * The article length the prompt contract asks for. `docs/provider-evaluation.md` §1 names a
 * "1,200–2,000-word SEO article" as what GLM-class models handle well, and S5 makes the range a
 * rule the validator enforces instead of a hope. It lives here, not in the database, because no
 * per-site writing setting exists yet — when one does, it becomes the brief's input and this
 * constant stays the fallback.
 */
export const ARTICLE_WORD_RANGE = { minWords: 1200, maxWords: 2000 } as const;

/** What the route stores in the job row; the key already names the plan item and the version. */
export interface WritingJobPayload {
  planItemId: string;
  /**
   * Present only when the work is a redraft (`POST /articles/:id/regenerate`). It is what tells the
   * handler to keep the body it is about to replace as a revision; a plain generate never sets it.
   */
  reason?: 'regenerate';
}

export type WritingFailureCode = 'plan_item_not_found' | 'plan_item_brief_missing';

/** A refusal the job log can name: a bad payload or a plan item that cannot produce a brief. */
export class WritingError extends Error {
  constructor(
    readonly code: WritingFailureCode,
    message: string,
  ) {
    super(message);
    this.name = 'WritingError';
  }
}

/**
 * The `writing` handler: the one place where a plan item becomes an article with a stored hero.
 *
 * Order is deliberate and it is the whole cost model of the slice. Text is generated first, because
 * the image prompt comes out of the article; the draft is validated **before** the hero is rendered,
 * so a bad draft never spends an image call; the asset is stored **before** the article row points at
 * it, so a row never references an object that does not exist (`AssetsService` owns that ordering
 * inside itself, and this handler keeps it at the pipeline level).
 *
 * Idempotence under retries: the queue can re-run a claim after a crash or a soft failure, so the
 * article is looked up by `(planItemId, promptVersion)` and updated instead of created a second time.
 * `@@unique([websiteId, slug])` is what that protects — a blind create would fail the retry on the
 * second attempt, after paying for the draft twice.
 *
 * S7's `autoPublish` branch lives here as the *enqueue*, not as a push: when the site publishes
 * without a human, the drafted article is approved with `approvedById = null` and a `publishing` job
 * is queued under the contract's content-hash key. The push itself belongs to the `publishing`
 * handler, so a failed push never turns into a half-written article in this one.
 */
@Injectable()
export class ArticleWritingHandler implements JobHandler {
  readonly kind = JobKind.WRITING;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(TEXT_PROVIDER) private readonly text: TextProvider,
    @Inject(IMAGE_PROVIDER) private readonly images: ImageProvider,
    private readonly assets: AssetsService,
    @Inject(JOB_QUEUE) private readonly queue: JobQueue,
  ) {}

  async handle(job: Job): Promise<void> {
    const planItemId = this.planItemIdOf(job.payload);
    const reason = this.reasonOf(job.payload);

    const item = await this.prisma.contentPlanItem.findFirst({
      where: { id: planItemId, websiteId: job.websiteId },
      include: { keyword: { select: { term: true } }, website: true },
    });
    if (!item) {
      throw new WritingError(
        'plan_item_not_found',
        `plan item ${planItemId} does not belong to website ${job.websiteId}`,
      );
    }

    // The brief needs a target keyword for two reasons: the prompt asks for it and S5 rejects a
    // body that never says it. A plan item without a keyword falls back to its title (the topic the
    // owner scheduled); with neither, the work cannot produce a valid article.
    const targetKeyword = item.keyword?.term.trim() || item.title?.trim() || '';
    if (!targetKeyword) {
      throw new WritingError(
        'plan_item_brief_missing',
        `plan item ${item.id} has no keyword and no title to write about`,
      );
    }

    const brief: ArticleBrief = {
      targetKeyword,
      ...(item.title ? { titleHint: item.title } : {}),
      articleType: item.articleType,
      instructions: item.instructions,
      minWords: ARTICLE_WORD_RANGE.minWords,
      maxWords: ARTICLE_WORD_RANGE.maxWords,
      language: item.website.language,
    };

    try {
      await this.prisma.contentPlanItem.update({
        where: { id: item.id },
        data: { status: PlanItemStatus.WRITING },
      });

      const generated = await this.text.generate(brief);
      const article = validateArticle(generated.raw, {
        targetKeyword,
        minWords: brief.minWords,
        maxWords: brief.maxWords,
        language: brief.language,
      });

      const asset = await this.storeHero(job.websiteId, article);
      const saved = await this.saveArticle(
        job.websiteId,
        item.id,
        article,
        generated,
        asset.id,
        reason,
      );
      await this.prisma.contentPlanItem.update({
        where: { id: item.id },
        data: { status: PlanItemStatus.READY },
      });

      // S7: `autoPublish` on means this site publishes without a human, so the article is approved by
      // the queue itself and the push is enqueued right here. Off (the default) leaves it in review.
      if (item.website.autoPublish) {
        await this.queuePublish(job.websiteId, saved);
      }

      await this.prisma.activityLog.create({
        data: {
          websiteId: job.websiteId,
          kind: 'ARTICLE_DRAFTED',
          payload: {
            title: article.title,
            summary: `${article.wordCount} words drafted for "${targetKeyword}"`,
            href: '/content-plan',
            targetKeyword,
            model: generated.model,
            promptVersion: generated.promptVersion,
            thumbnailUrl: asset.url,
            status: 'review',
          } as never,
        },
      });
    } catch (error) {
      await this.markFailed(job, item.id);
      throw error;
    }
  }

  /**
   * The hero through the existing seams (S6): `ImageProvider` produces the bytes and the provenance,
   * `AssetsService` uploads and records them. No new storage code lives in this slice.
   */
  private async storeHero(websiteId: string, article: ValidatedArticle) {
    const rendered: RenderedImage = await this.images.render(article.imageSpec);
    return this.assets.create({
      websiteId,
      kind: AssetKind.HERO,
      bytes: rendered.bytes,
      mimeType: rendered.mimeType,
      alt: article.imageSpec.alt,
      meta: {
        provider: rendered.provider,
        model: rendered.model,
        prompt: rendered.prompt,
        seed: rendered.seed,
        bytes: rendered.bytes.length,
        width: rendered.width,
        height: rendered.height,
      },
    });
  }

  /**
   * Create or update the article of this plan item under the current prompt version. The update path
   * is what makes a retry safe; it never touches `approvedById`/`approvedAt`, because a redraft is
   * not an approval.
   */
  private async saveArticle(
    websiteId: string,
    planItemId: string,
    article: ValidatedArticle,
    generated: GeneratedText,
    heroAssetId: string,
    reason: 'regenerate' | null,
  ) {
    const fields = {
      title: article.title,
      slug: article.slug,
      bodyHtml: article.bodyHtml,
      metaTitle: article.metaTitle,
      metaDescription: article.metaDescription,
      wordCount: article.wordCount,
      model: generated.model,
      promptVersion: generated.promptVersion,
      heroAssetId,
      status: ArticleStatus.PENDING_REVIEW,
    };

    const existing = await this.prisma.article.findFirst({
      where: { websiteId, planItemId, promptVersion: generated.promptVersion },
      select: { id: true, bodyHtml: true },
    });

    if (existing) {
      // A redraft replaces a body the review may already hold, so the replaced text is kept as a
      // revision before the row is overwritten (the revisions route serves it). Only a redraft does
      // this: a retry of the same work replaces its own half-written attempt, which nobody read.
      if (reason === 'regenerate') {
        await this.prisma.articleRevision.create({
          data: { articleId: existing.id, bodyHtml: existing.bodyHtml, reason: 'regenerate' },
        });
      }
      return this.prisma.article.update({ where: { id: existing.id }, data: fields });
    }

    return this.prisma.article.create({
      data: { websiteId, planItemId, ...fields },
    });
  }

  /**
   * The `autoPublish` path of S7: approve and enqueue in one step. `approvedById` stays null and
   * `approvedAt` records the moment, which is exactly what the Overview's provenance documents for
   * an article that went out with nobody clicking approve.
   *
   * The push is enqueued even when no integration is connected: the failure then shows up in the
   * activity feed as a `FAILED` row naming `not_connected`, which is more honest than an article
   * that silently never went out.
   */
  private async queuePublish(
    websiteId: string,
    article: { id: string; slug: string; title: string; bodyHtml: string },
  ): Promise<void> {
    const approved = await this.prisma.article.update({
      where: { id: article.id },
      data: { status: ArticleStatus.APPROVED, approvedAt: new Date() },
    });

    await this.queue.enqueue({
      websiteId,
      kind: JobKind.PUBLISHING,
      idempotencyKey: publishingKey(approved.id, articleContentHash(approved)),
      payload: { articleId: approved.id },
    });
  }

  /**
   * A failed attempt leaves the item `WRITING` (the retry will simply write again) and only the
   * terminal one turns it `FAILED`, which is the value the calendar renders as `failed`. Marking it
   * on every attempt would flip a row to failed between two attempts that are still going.
   */
  private async markFailed(job: Job, planItemId: string): Promise<void> {
    if (job.attempts < job.maxAttempts) return;
    try {
      await this.prisma.contentPlanItem.update({
        where: { id: planItemId },
        data: { status: PlanItemStatus.FAILED },
      });
    } catch {
      // The job is already terminal; the item's status must not mask the original error.
    }
  }

  private planItemIdOf(payload: unknown): string {
    const value = (payload as Partial<WritingJobPayload> | null)?.planItemId;
    if (typeof value !== 'string' || value.trim() === '') {
      throw new WritingError(
        'plan_item_not_found',
        'the writing job payload carries no planItemId',
      );
    }
    return value;
  }

  /** Only `regenerate` is a recognised reason; anything else is an ordinary draft. */
  private reasonOf(payload: unknown): 'regenerate' | null {
    return (payload as Partial<WritingJobPayload> | null)?.reason === 'regenerate'
      ? 'regenerate'
      : null;
  }
}
