import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { PrismaModule } from '../prisma/prisma.module.js';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard.js';
import { WebsiteGuard } from '../common/guards/website.guard.js';
import { RolesGuard } from '../common/guards/roles.guard.js';
import { KeywordsController } from './keywords.controller.js';
import { ClustersController } from './clusters.controller.js';
import { KeywordsService } from './keywords.service.js';
import { ClustersService } from './clusters.service.js';

/**
 * Keyword intake and the cluster list. `JwtModule.register({})` looks empty on purpose: the
 * guards verify with `process.env.JWT_ACCESS_SECRET` explicitly, exactly like the other
 * feature modules.
 */
@Module({
  imports: [PrismaModule, JwtModule.register({})],
  controllers: [KeywordsController, ClustersController],
  providers: [KeywordsService, ClustersService, JwtAuthGuard, WebsiteGuard, RolesGuard],
  exports: [KeywordsService, ClustersService],
})
export class KeywordsModule {}
