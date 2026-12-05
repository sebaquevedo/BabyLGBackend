import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { PrismaModule } from '../prisma/prisma.module.js';
import { AssetsModule } from '../assets/assets.module.js';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard.js';
import { WebsiteGuard } from '../common/guards/website.guard.js';
import { JobsModule } from '../jobs/jobs.module.js';
import { JOB_HANDLERS } from '../jobs/job-runner.service.js';
import { MediaModule } from '../media/media.module.js';
import { TextModule } from '../text/text.module.js';
import { ArticleWritingHandler } from './article-writing.handler.js';
import { ArticlePublishingHandler } from './article-publishing.handler.js';
import { ArticlesController } from './articles.controller.js';
import { ArticlesService } from './articles.service.js';
import { WORDPRESS_TRANSPORT, createWordPressTransport } from './wordpress.transport.js';

/**
 * The article read routes and the `writing` handler. Same wiring as `PlanModule` — the guards verify
 * with `process.env.JWT_ACCESS_SECRET`, so `JwtModule.register({})` looks empty on purpose.
 *
 * `GET /articles/counts` is not here: it belongs to the plan controller (the counters are the S3
 * numbers), and `AppModule` registers `PlanModule` first so its route wins over `:articleId`.
 *
 * The handler is exported through `JOB_HANDLERS` rather than registered as a poller: this module says
 * *what* can be done, and `AppModule` owns the runner that drains the queue.
 *
 * `WORDPRESS_TRANSPORT` is a factory for the same reason `TEXT_PROVIDER` is: the implementation takes
 * an options object and env values, so Nest must not try to inject them as dependencies. Tests
 * override the token with a fake and never reach the network.
 */
@Module({
  imports: [
    PrismaModule,
    JwtModule.register({}),
    JobsModule,
    TextModule,
    MediaModule,
    AssetsModule,
  ],
  controllers: [ArticlesController],
  providers: [
    ArticlesService,
    JwtAuthGuard,
    WebsiteGuard,
    ArticleWritingHandler,
    ArticlePublishingHandler,
    {
      provide: WORDPRESS_TRANSPORT,
      useFactory: () => createWordPressTransport(),
    },
    {
      provide: JOB_HANDLERS,
      useFactory: (
        writing: ArticleWritingHandler,
        publishing: ArticlePublishingHandler,
      ) => [writing, publishing],
      inject: [ArticleWritingHandler, ArticlePublishingHandler],
    },
  ],
  exports: [ArticlesService, JOB_HANDLERS],
})
export class ArticlesModule {}
