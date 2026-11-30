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
import { ArticlesController } from './articles.controller.js';
import { ArticlesService } from './articles.service.js';

/**
 * The article read routes and the `writing` handler. Same wiring as `PlanModule` — the guards verify
 * with `process.env.JWT_ACCESS_SECRET`, so `JwtModule.register({})` looks empty on purpose.
 *
 * `GET /articles/counts` is not here: it belongs to the plan controller (the counters are the S3
 * numbers), and `AppModule` registers `PlanModule` first so its route wins over `:articleId`.
 *
 * The handler is exported through `JOB_HANDLERS` rather than registered as a poller: this module says
 * *what* can be done, and `AppModule` owns the runner that drains the queue.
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
    {
      provide: JOB_HANDLERS,
      useFactory: (writing: ArticleWritingHandler) => [writing],
      inject: [ArticleWritingHandler],
    },
  ],
  exports: [ArticlesService, JOB_HANDLERS],
})
export class ArticlesModule {}
