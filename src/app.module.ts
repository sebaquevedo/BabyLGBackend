import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { ArticlesModule } from './articles/articles.module.js';
import { AuthModule } from './auth/auth.module.js';
import { IntegrationsModule } from './integrations/integrations.module.js';
import { JobsModule } from './jobs/jobs.module.js';
import { KeywordsModule } from './keywords/keywords.module.js';
import { MediaModule } from './media/media.module.js';
import { PlanModule } from './plan/plan.module.js';
import { AssetsModule } from './assets/assets.module.js';
import { PrismaModule } from './prisma/prisma.module.js';
import { TextModule } from './text/text.module.js';
import { WebsitesModule } from './websites/websites.module.js';

@Module({
  imports: [
    // `env.example` is the template; a local `.env` is gitignored. Every module reads
    // `process.env` directly, so making this global is enough — no ConfigService plumbing.
    ConfigModule.forRoot({ isGlobal: true, envFilePath: ['.env'] }),
    PrismaModule,
    AuthModule,
    WebsitesModule,
    KeywordsModule,
    IntegrationsModule,
    MediaModule,
    TextModule,
    AssetsModule,
    JobsModule,
    // `PlanModule` must stay ahead of `ArticlesModule`: Nest matches routes in registration order,
    // and `GET /websites/:websiteId/articles/counts` lives on the plan controller, so it has to be
    // declared before this slice's `:articleId` route.
    PlanModule,
    ArticlesModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
