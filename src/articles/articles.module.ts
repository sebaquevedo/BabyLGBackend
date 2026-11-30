import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { PrismaModule } from '../prisma/prisma.module.js';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard.js';
import { WebsiteGuard } from '../common/guards/website.guard.js';
import { ArticlesController } from './articles.controller.js';
import { ArticlesService } from './articles.service.js';

/**
 * The article read routes: the list and the detail. Same wiring as `PlanModule` — the guards verify
 * with `process.env.JWT_ACCESS_SECRET`, so `JwtModule.register({})` looks empty on purpose.
 *
 * `GET /articles/counts` is not here: it belongs to the plan controller (the counters are the S3
 * numbers), and `AppModule` registers `PlanModule` first so its route wins over `:articleId`.
 */
@Module({
  imports: [PrismaModule, JwtModule.register({})],
  controllers: [ArticlesController],
  providers: [ArticlesService, JwtAuthGuard, WebsiteGuard],
  exports: [ArticlesService],
})
export class ArticlesModule {}
