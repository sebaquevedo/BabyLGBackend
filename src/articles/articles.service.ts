import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  ArticleStatus,
  IntegrationKind,
  IntegrationStatus,
  JobKind,
  JobStatus,
  PlanItemStatus,
} from '../prisma/generated/client.js';
import type { Prisma } from '../prisma/generated/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { JOB_QUEUE, publishingKey, writingKey, type JobQueue } from '../jobs/job-queue.js';
import { dayWindow } from '../websites/day-window.js';
import { parseDay } from '../plan/plan-day.js';
import {
  ARTICLE_STATUS_WIRE_VALUES,
  articleStatusesFor,
  articleStatusOf,
} from '../plan/plan-status.js';
import { PROMPT_VERSION } from '../text/text-provider.js';
import {
  META_DESCRIPTION_MAX_LENGTH,
  META_TITLE_MAX_LENGTH,
  SLUG_PATTERN,
  articleWordCount,
} from '../text/article.js';
import { articleContentHash } from './content-hash.js';
import type { ArticleQueryDto, UpdateArticleDto } from './articles.dto.js';
import type {
  ArticleDetailDto,
  ArticleJobAcceptedDto,
  ArticleListItemDto,
  ArticleListDto,
  ArticleRevisionsDto,
} from './articles.types.js';

/**
 * The list's columns. `bodyHtml` is absent on purpose: a list of articles must not ship every body,
 * so the text is what the detail adds.
 */
const LIST_SELECT = {
  id: true,
  planItemId: true,
  status: true,
  title: true,
  slug: true,
  metaTitle: true,
  metaDescription: true,
  wordCount: true,
  heroAssetId: true,
  wpPostId: true,
  publishedAt: true,
  createdAt: true,
  updatedAt: true,
  model: true,
  promptVersion: true,
} satisfies Prisma.ArticleSelect;

/** The detail is the same row plus the text, the structured data and the editorial trail. */
const DETAIL_SELECT = {
  ...LIST_SELECT,
  bodyHtml: true,
  jsonld: true,
  approvedById: true,
  approvedAt: true,
  // The count is what the dashboard shows; the revisions themselves are T7's route.
  _count: { select: { revisions: true } },
} satisfies Prisma.ArticleSelect;

type ListRow = Prisma.ArticleGetPayload<{ select: typeof LIST_SELECT }>;

/**
 * Articles of one website. `WebsiteGuard` already proved the caller's membership, so every query
 * narrows by `websiteId`: that narrowing is also what makes another site's article id answer 404
 * exactly like an id that never existed.
 *
 * The two filters live on different kinds of column and are not the same rule: `status` is the
 * schema enum behind the derived lowercase value (S3), while `from`/`to` are wall-clock days in the
 * site's own timezone that select `createdAt` *instants* — hence `dayWindow`, not `atDay`.
 */
@Injectable()
export class ArticlesService {
  constructor(
    private readonly prisma: PrismaService,
    // The publish request never pushes inside the request: it enqueues the contract's `publishing`
    // job and answers 202 (api-contract §Conventions: long work never blocks a request).
    @Inject(JOB_QUEUE) private readonly queue: JobQueue,
  ) {}

  async list(
    websiteId: string,
    timezone: string,
    query: ArticleQueryDto,
  ): Promise<ArticleListDto> {
    const statuses = this.statuses(query.status);
    const window = this.window(timezone, query.from, query.to);

    const rows = await this.prisma.article.findMany({
      where: {
        websiteId,
        ...(statuses ? { status: { in: statuses } } : {}),
        ...(window ? { createdAt: window } : {}),
      },
      // Newest first; `id` only breaks the tie, because two articles produced by one run can share
      // a `createdAt`.
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: LIST_SELECT,
    });

    return { data: rows.map((row) => this.toItem(row)) };
  }

  async detail(websiteId: string, articleId: string): Promise<ArticleDetailDto> {
    // `findFirst` with both keys, not `findUnique` by id: an article of another site matches no row
    // and answers the same 404 as an id that never existed.
    const row = await this.prisma.article.findFirst({
      where: { id: articleId, websiteId },
      select: DETAIL_SELECT,
    });
    if (!row) throw articleNotFound();

    return {
      ...this.toItem(row),
      bodyHtml: row.bodyHtml,
      jsonld: row.jsonld,
      approvedById: row.approvedById,
      approvedAt: this.iso(row.approvedAt),
      revisionCount: row._count.revisions,
    };
  }

  /**
   * `PATCH /articles/:articleId`: the editor's save (S10). It changes text and metadata and nothing
   * else — an edit is not an approval, a re-attribution or a publication.
   *
   * So the write below names only the five editable columns. `status`, the approval trail
   * (`approvedById`/`approvedAt`), provenance (`model`/`promptVersion`), `wpPostId`/`publishedAt`,
   * `heroAssetId` and `planItemId` are never set here, and none of them is on the DTO either: the
   * global pipe refuses a body that carries one. A published article therefore stays published, and
   * the site keeps the previous body until the next `publish` upserts it (L14(c)).
   *
   * S5's rules deliberately do **not** apply: the word range, the required headings and the keyword
   * requirement are the generator's contract. Applying them here would make the save button unable
   * to save a paragraph an editor shortened.
   */
  async edit(
    websiteId: string,
    articleId: string,
    dto: UpdateArticleDto,
  ): Promise<ArticleDetailDto> {
    // `findFirst` with both keys, exactly like `detail`: another site's article is a 404 and never
    // a cross-tenant write.
    const article = await this.prisma.article.findFirst({
      where: { id: articleId, websiteId },
      select: { id: true },
    });
    if (!article) throw articleNotFound();

    const data = await this.editData(websiteId, article, dto);

    await this.prisma.article.update({ where: { id: article.id }, data });

    // The detail read after the write: the client gets the same shape the GET serves.
    return this.detail(websiteId, articleId);
  }

  /**
   * The validated columns of one patch. Every rule is checked before anything is written, so a
   * rejected field leaves the whole row untouched instead of half-saved.
   */
  private async editData(
    websiteId: string,
    article: { id: string },
    dto: UpdateArticleDto,
  ): Promise<Prisma.ArticleUpdateInput> {
    const { title, bodyHtml, metaTitle, metaDescription, slug } = dto;

    // `undefined` is "not in the patch"; an empty string is present and therefore validated — that
    // distinction is what makes a stale form answer `article_title_invalid` instead of silence.
    if (
      title === undefined &&
      bodyHtml === undefined &&
      metaTitle === undefined &&
      metaDescription === undefined &&
      slug === undefined
    ) {
      throw new BadRequestException({
        code: 'article_patch_empty',
        message:
          'At least one of `title`, `bodyHtml`, `metaTitle`, `metaDescription` or `slug` is required.',
      });
    }

    if (title !== undefined && title.trim() === '') {
      throw new BadRequestException({
        code: 'article_title_invalid',
        message: '`title` must be a non-empty string.',
      });
    }

    if (bodyHtml !== undefined && bodyHtml.trim() === '') {
      throw new BadRequestException({
        code: 'article_body_invalid',
        message: '`bodyHtml` must be a non-empty string.',
      });
    }

    if (metaTitle !== undefined && metaTitle.length > META_TITLE_MAX_LENGTH) {
      throw new BadRequestException({
        code: 'article_meta_title_invalid',
        message: `\`metaTitle\` is ${metaTitle.length} characters, the limit is ${META_TITLE_MAX_LENGTH}.`,
      });
    }

    if (metaDescription !== undefined && metaDescription.length > META_DESCRIPTION_MAX_LENGTH) {
      throw new BadRequestException({
        code: 'article_meta_description_invalid',
        message: `\`metaDescription\` is ${metaDescription.length} characters, the limit is ${META_DESCRIPTION_MAX_LENGTH}.`,
      });
    }

    if (slug !== undefined) {
      // S5's own rule, not a copy of it: one definition of "lowercase kebab-case" for the generator
      // and the editor alike.
      if (!SLUG_PATTERN.test(slug)) {
        throw new BadRequestException({
          code: 'article_slug_invalid',
          message: `slug "${slug}" is not lowercase kebab-case (a-z, 0-9 and single hyphens)`,
        });
      }

      // `@@unique([websiteId, slug])` said out loud. `NOT: { id }` is what lets an article save its
      // own slug; narrowing to `websiteId` is what keeps another site's slug out of the way.
      const taken = await this.prisma.article.findFirst({
        where: { websiteId, slug, NOT: { id: article.id } },
        select: { id: true },
      });
      if (taken) {
        throw new ConflictException({
          code: 'article_slug_taken',
          message: 'Another article of this website already uses that `slug`.',
        });
      }
    }

    return {
      ...(title === undefined ? {} : { title }),
      ...(bodyHtml === undefined ? {} : { bodyHtml, wordCount: articleWordCount(bodyHtml) }),
      ...(metaTitle === undefined ? {} : { metaTitle }),
      ...(metaDescription === undefined ? {} : { metaDescription }),
      ...(slug === undefined ? {} : { slug }),
    };
  }

  /**
   * `POST /articles/:articleId/approve`: the human gate of S7. `autoPublish` is off by default, so a
   * drafted article waits in `PENDING_REVIEW` until someone accepts it, and the row records who and
   * when — that is the provenance the dashboard's feed shows for a published article.
   *
   * The contract's table says "DRAFT → APPROVED". `PENDING_REVIEW` is accepted too because it is
   * the status the `writing` handler produces: a gate that only took `DRAFT` could never approve a
   * generated article. Anything else is a conflict, not a silent no-op: approving an already
   * published article is not a state the client should be able to reach.
   */
  async approve(
    websiteId: string,
    articleId: string,
    approvedById: string,
  ): Promise<ArticleDetailDto> {
    const row = await this.prisma.article.findFirst({
      where: { id: articleId, websiteId },
      select: { id: true, status: true },
    });
    if (!row) throw articleNotFound();

    if (row.status !== ArticleStatus.DRAFT && row.status !== ArticleStatus.PENDING_REVIEW) {
      throw new ConflictException({
        code: 'article_not_reviewable',
        message: `The article is \`${articleStatusOf(row.status)}\`: only \`draft\` and \`review\` can be approved.`,
      });
    }

    await this.prisma.article.update({
      where: { id: row.id },
      data: {
        status: ArticleStatus.APPROVED,
        approvedById,
        approvedAt: new Date(),
      },
    });

    // The detail read after the write, so the client gets the same shape the GET returns instead of
    // a second vocabulary for "the article, but just after an action".
    return this.detail(websiteId, articleId);
  }

  /**
   * `POST /articles/:articleId/publish`: enqueue and answer 202. The article must be approved
   * (either by a human or by `autoPublish`), and the site must be connected over transport A,
   * because a job that cannot read credentials would only burn three attempts to say so.
   *
   * Repeats follow the same rule as `generate`, with one difference the contract's `<hash>` key
   * forces: `DONE` is *not* a conflict here. Pushing the same text twice is an upsert of the same
   * post, so a repeat answers the stored job instead of inventing a second version of the work;
   * edited content hashes differently and is new work on its own.
   */
  async publish(websiteId: string, articleId: string): Promise<ArticleJobAcceptedDto> {
    const article = await this.prisma.article.findFirst({
      where: { id: articleId, websiteId },
      select: { id: true, status: true, slug: true, title: true, bodyHtml: true },
    });
    if (!article) throw articleNotFound();

    if (article.status !== ArticleStatus.APPROVED && article.status !== ArticleStatus.PUBLISHED) {
      throw new ConflictException({
        code: 'article_not_approved',
        message: `The article is \`${articleStatusOf(article.status)}\`: approve it before publishing.`,
      });
    }

    await this.requireConnectedSite(websiteId);

    const job = await this.queue.enqueue({
      websiteId,
      kind: JobKind.PUBLISHING,
      idempotencyKey: publishingKey(article.id, articleContentHash(article)),
      payload: { articleId: article.id },
    });

    // `FAILED` is the owner asking again for work that already gave up: re-arm the same row, exactly
    // like `generate` does, because a new key would mean a new version of the content.
    if (job.status === JobStatus.FAILED) {
      const retried = await this.queue.retry(job.id);
      return { articleId: article.id, jobId: retried.id };
    }

    return { articleId: article.id, jobId: job.id };
  }

  /**
   * `POST /articles/:articleId/regenerate`: write the article again, keeping the plan item.
   *
   * The `writing` key is the contract's `writing:<planItemId>:<promptVersion>` plus the revision
   * ordinal (`+rev<n>`), because the contract's third segment identifies *a unit of work* and a
   * redraft of the same prompt version is a new one: with the bare key the `DONE` job of the first
   * generation would make every regenerate a silent no-op.
   *
   * The ordinal is counted from the revisions already on record, so a repeat of the same click is
   * the same key and therefore the same job — the revision snapshot happens in the handler, exactly
   * once, when it is about to overwrite the body.
   */
  async regenerate(websiteId: string, articleId: string): Promise<ArticleJobAcceptedDto> {
    const article = await this.prisma.article.findFirst({
      where: { id: articleId, websiteId },
      select: {
        id: true,
        planItemId: true,
        promptVersion: true,
        _count: { select: { revisions: true } },
      },
    });
    if (!article) throw articleNotFound();

    if (article.planItemId === null) {
      throw new ConflictException({
        code: 'article_not_regenerable',
        message: 'article_not_regenerable: the article is not linked to a plan item.',
      });
    }

    const version = article.promptVersion ?? PROMPT_VERSION;
    const ordinal = article._count.revisions + 1;

    const job = await this.queue.enqueue({
      websiteId,
      kind: JobKind.WRITING,
      idempotencyKey: writingKey(article.planItemId, `${version}+rev${ordinal}`),
      // The reason travels in the payload: it is what tells the handler to keep the body it is
      // about to replace as a revision, and it keeps that decision out of the route.
      payload: { planItemId: article.planItemId, reason: 'regenerate' },
    });

    if (job.status === JobStatus.FAILED) {
      const retried = await this.queue.retry(job.id);
      return { articleId: article.id, jobId: retried.id };
    }

    // Same as `generate`: the calendar shows the row as `queued` until a worker claims it.
    await this.prisma.contentPlanItem.update({
      where: { id: article.planItemId },
      data: { status: PlanItemStatus.QUEUED },
    });

    return { articleId: article.id, jobId: job.id };
  }

  /** `GET /articles/:articleId/revisions`: the bodies a redraft replaced, newest first. */
  async revisions(websiteId: string, articleId: string): Promise<ArticleRevisionsDto> {
    const article = await this.prisma.article.findFirst({
      where: { id: articleId, websiteId },
      select: { id: true },
    });
    if (!article) throw articleNotFound();

    const rows = await this.prisma.articleRevision.findMany({
      where: { articleId: article.id },
      // `id` breaks the tie, exactly like the article list: one redraft can write two rows in the
      // same instant.
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { id: true, reason: true, bodyHtml: true, createdAt: true },
    });

    return {
      data: rows.map((row) => ({
        id: row.id,
        reason: row.reason,
        bodyHtml: row.bodyHtml,
        createdAt: row.createdAt.toISOString(),
      })),
    };
  }

  /**
   * Transport A only (S7): the WordPress integration row must exist, be `CONNECTED` and still carry
   * an encrypted credential envelope. The envelope is not decrypted here — that is the handler's
   * job, and decrypting on the request path would only add a way for a bad key to answer 500 to a
   * request that changes nothing.
   */
  private async requireConnectedSite(websiteId: string): Promise<void> {
    const integration = await this.prisma.integration.findUnique({
      where: { websiteId_kind: { websiteId, kind: IntegrationKind.WORDPRESS } },
      select: { status: true, credentials: true },
    });

    if (
      !integration ||
      integration.status !== IntegrationStatus.CONNECTED ||
      typeof integration.credentials !== 'string'
    ) {
      throw new ConflictException({
        code: 'not_connected',
        message: 'Connect the site over transport A before publishing.',
      });
    }
  }

  /**
   * `null` means "no status filter". An unknown value is a 400 rather than a silently empty list:
   * the caller named a status the API cannot produce, and `PENDING_REVIEW` is not a member of this
   * vocabulary either — the filter speaks the derived, lowercase values only.
   */
  private statuses(value: string | undefined): ArticleStatus[] | null {
    if (value === undefined) return null;

    const raw = articleStatusesFor(value);
    if (raw.length === 0) {
      throw new BadRequestException({
        code: 'article_status_invalid',
        message: `\`status\` must be one of: ${ARTICLE_STATUS_WIRE_VALUES.join(', ')}.`,
      });
    }
    return raw;
  }

  /**
   * The instant window the named days cover in the site's timezone. `createdAt` is a timestamp, so
   * the boundaries come from `dayWindow` (the Overview's counterpart); `plan-day.ts` is for plain
   * `@db.Date` columns and would be wrong here.
   */
  private window(
    timezone: string,
    from: string | undefined,
    to: string | undefined,
  ): { gte: Date; lt: Date } | null {
    const fromDay = from === undefined ? null : this.requireDay(from, 'from');
    const toDay = to === undefined ? null : this.requireDay(to, 'to');

    if (fromDay === null && toDay === null) return null;

    if (fromDay !== null && toDay !== null) {
      if (toDay < fromDay) {
        throw new BadRequestException({
          code: 'article_range_invalid',
          message: '`from` must be the same day as `to` or an earlier one.',
        });
      }
      return { gte: dayWindow(fromDay, timezone).start, lt: dayWindow(toDay, timezone).end };
    }

    // A lone bound is a single day, exactly like the plan calendar: absent `to` does not mean
    // "everything after `from`", it means "that day".
    const single = fromDay ?? toDay;
    if (single === null) return null;
    const day = dayWindow(single, timezone);
    return { gte: day.start, lt: day.end };
  }

  private requireDay(value: string, field: string): string {
    const parsed = parseDay(value);
    if (!parsed) {
      throw new BadRequestException({
        code: 'article_day_invalid',
        message: `\`${field}\` must be a real day in YYYY-MM-DD form.`,
      });
    }
    return parsed;
  }

  private toItem(row: ListRow): ArticleListItemDto {
    return {
      id: row.id,
      planItemId: row.planItemId,
      // S3: the derived lowercase value, never `row.status`.
      status: articleStatusOf(row.status),
      title: row.title,
      slug: row.slug,
      metaTitle: row.metaTitle,
      metaDescription: row.metaDescription,
      wordCount: row.wordCount,
      heroAssetId: row.heroAssetId,
      wpPostId: row.wpPostId,
      publishedAt: this.iso(row.publishedAt),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      provenance: { model: row.model, promptVersion: row.promptVersion },
    };
  }

  private iso(at: Date | null): string | null {
    return at === null ? null : at.toISOString();
  }
}

function articleNotFound(): NotFoundException {
  return new NotFoundException({
    code: 'article_not_found',
    message: 'The article was not found.',
  });
}
