import { Inject, Injectable } from '@nestjs/common';
import {
  ArticleStatus,
  IntegrationKind,
  IntegrationStatus,
  JobKind,
  type Job,
} from '../prisma/generated/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { decryptCredentials } from '../integrations/crypto.js';
import type { WpDefaults } from '../websites/publishing.dto.js';
import type { JobHandler } from '../jobs/job-runner.service.js';
import {
  WORDPRESS_TRANSPORT,
  type WordPressCredentials,
  type WordPressTransport,
  wordpressTimeoutMs,
} from './wordpress.transport.js';

/** What the route stores in the job row; the key already names the article and the content hash. */
export interface PublishingJobPayload {
  articleId: string;
}

export type PublishingFailureCode =
  | 'article_not_found'
  | 'article_not_approved'
  | 'not_connected'
  | 'publish_failed';

/** A refusal the job's `FAILED` activity row can name: a bad payload, a wrong state, a dead push. */
export class PublishingError extends Error {
  constructor(
    readonly code: PublishingFailureCode,
    message: string,
  ) {
    super(message);
    this.name = 'PublishingError';
  }
}

/**
 * The `publishing` handler: the only place where an approved article becomes a post on somebody
 * else's WordPress.
 *
 * The credential path is transport A and nothing else (S7): `Integration.credentials` holds the
 * AES-GCM envelope `IntegrationsService` wrote, it is decrypted with `CREDENTIALS_ENCRYPTION_KEY`
 * here and nowhere else, and transport B (`mode: 'connector'`) fails typed instead of pretending —
 * the plugin protocol is a later slice.
 *
 * The write is an upsert by slug, so a retried claim after a crash between the two HTTP calls
 * updates the post it already created rather than leaving two. The article row is only touched
 * **after** WordPress answered, which is what keeps `wpPostId` honest: a push that never happened
 * cannot leave the row claiming a post id.
 *
 * `wpDefaults` that need a lookup on the site (category, tags, author, the featured image) are not
 * sent: they are stored as names and our hero would need a `/media` upload first. Sending a name
 * where WordPress expects a term id would make every publish fail with a 400, and staying silent
 * about it in the code would be worse — it is recorded as an open consequence in the feature doc.
 */
@Injectable()
export class ArticlePublishingHandler implements JobHandler {
  readonly kind = JobKind.PUBLISHING;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(WORDPRESS_TRANSPORT) private readonly wordpress: WordPressTransport,
  ) {}

  async handle(job: Job): Promise<void> {
    const articleId = this.articleIdOf(job.payload);

    const article = await this.prisma.article.findFirst({
      where: { id: articleId, websiteId: job.websiteId },
      select: {
        id: true,
        status: true,
        title: true,
        slug: true,
        bodyHtml: true,
        metaDescription: true,
        model: true,
        promptVersion: true,
        approvedById: true,
        _count: { select: { revisions: true } },
      },
    });
    if (!article) {
      throw new PublishingError(
        'article_not_found',
        `article_not_found: article ${articleId} does not belong to website ${job.websiteId}`,
      );
    }
    // Both accepted: `APPROVED` is the human gate, `PUBLISHED` is a re-push of edited content. The
    // route refuses anything else, so reaching this branch means the row changed under the job.
    if (article.status !== ArticleStatus.APPROVED && article.status !== ArticleStatus.PUBLISHED) {
      throw new PublishingError(
        'article_not_approved',
        `article_not_approved: article ${article.id} is ${article.status}, not approved`,
      );
    }

    const target = await this.pushTarget(job.websiteId);

    let post;
    try {
      post = await this.wordpress.upsertPost({
        credentials: target.credentials,
        title: article.title,
        slug: article.slug,
        contentHtml: article.bodyHtml,
        excerpt: article.metaDescription,
        status: target.status,
        timeoutMs: wordpressTimeoutMs(),
      });
    } catch (error) {
      // The seam's own codes are the reason this failed; the activity row names them and never the
      // credentials.
      if (error instanceof Error && 'code' in error) {
        throw new PublishingError('publish_failed', `${String(error.code)}: ${error.message}`);
      }
      throw new PublishingError('publish_failed', error instanceof Error ? error.message : 'unknown');
    }

    // A `draft` push is an accepted push that is not live: the row keeps its editorial status and
    // gets the post id, so a later publish updates that same post instead of creating a second one.
    const live = post.status === 'publish';
    await this.prisma.article.update({
      where: { id: article.id },
      data: {
        wpPostId: post.id,
        ...(live
          ? { status: ArticleStatus.PUBLISHED, publishedAt: post.publishedAt ?? new Date() }
          : {}),
      },
    });

    await this.prisma.activityLog.create({
      data: {
        websiteId: job.websiteId,
        kind: 'ARTICLE_PUBLISHED',
        payload: {
          articleId: article.id,
          title: article.title,
          summary: live
            ? `Published on ${target.siteUrl}`
            : `Saved as a draft on ${target.siteUrl}`,
          href: '/content-plan',
          status: live ? 'published' : 'draft',
          targetKeyword: null,
          wpPostId: post.id,
          model: article.model,
          promptVersion: article.promptVersion,
          revisionCount: article._count.revisions,
          // `null` on the `autoPublish` path, which is exactly what the Overview's provenance
          // documents for an article no human approved.
          approvedBy: await this.approver(article.approvedById),
        } as never,
      },
    });
  }

  /**
   * Who pushed it: the integration row, the transport-A envelope in it, and the site-level
   * `wpDefaults` that the push honours.
   */
  private async pushTarget(websiteId: string): Promise<{
    siteUrl: string;
    credentials: WordPressCredentials;
    status: 'publish' | 'draft';
  }> {
    const integration = await this.prisma.integration.findUnique({
      where: { websiteId_kind: { websiteId, kind: IntegrationKind.WORDPRESS } },
      select: { status: true, credentials: true, meta: true },
    });

    if (
      !integration ||
      integration.status !== IntegrationStatus.CONNECTED ||
      typeof integration.credentials !== 'string'
    ) {
      throw new PublishingError(
        'not_connected',
        'not_connected: the site has no connected WordPress integration to publish through',
      );
    }

    const meta = (integration.meta ?? {}) as Record<string, unknown>;
    // `meta` is a JSON column: the url is only usable when it is actually a string.
    const storedUrl = meta.url;
    const siteUrl = typeof storedUrl === 'string' ? storedUrl : '';
    const wpDefaults = (meta.wpDefaults ?? null) as WpDefaults | null;

    const credentials = this.decrypt(integration.credentials);
    if (!siteUrl) {
      throw new PublishingError('not_connected', 'not_connected: the integration record carries no site url');
    }

    return {
      siteUrl,
      credentials: { siteUrl, ...credentials },
      status: wpDefaults?.defaultStatus === 'draft' ? 'draft' : 'publish',
    };
  }

  /**
   * Transport A only. A `mode: 'connector'` envelope, a missing username or a broken envelope is a
   * typed refusal — never a fabricated success and never a leaked secret in the message.
   */
  private decrypt(envelope: string): { username: string; appPassword: string } {
    const key = process.env.CREDENTIALS_ENCRYPTION_KEY;
    if (!key) {
      throw new PublishingError(
        'publish_failed',
        'credentials_encryption_key_invalid: CREDENTIALS_ENCRYPTION_KEY is not set',
      );
    }

    let stored: Record<string, unknown>;
    try {
      stored = decryptCredentials(envelope, key);
    } catch {
      throw new PublishingError('publish_failed', 'credentials_unreadable: the envelope did not open');
    }

    const username = stored.username;
    const appPassword = stored.appPassword;
    if (stored.mode !== 'app-password' || typeof username !== 'string' || typeof appPassword !== 'string') {
      throw new PublishingError(
        'not_connected',
        'not_connected: transport B is not implemented yet: connect the site over transport A',
      );
    }

    return { username, appPassword };
  }

  private async approver(
    approvedById: string | null,
  ): Promise<{ id: string; name: string } | null> {
    if (approvedById === null) return null;
    const user = await this.prisma.user.findUnique({
      where: { id: approvedById },
      select: { id: true, name: true },
    });
    return user === null ? null : { id: user.id, name: user.name };
  }

  private articleIdOf(payload: unknown): string {
    const value = (payload as Partial<PublishingJobPayload> | null)?.articleId;
    if (typeof value !== 'string' || value.trim() === '') {
      throw new PublishingError(
        'article_not_found',
        'article_not_found: the publishing job payload carries no articleId',
      );
    }
    return value;
  }
}
