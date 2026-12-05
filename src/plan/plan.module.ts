import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { PrismaModule } from '../prisma/prisma.module.js';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard.js';
import { WebsiteGuard } from '../common/guards/website.guard.js';
import { RolesGuard } from '../common/guards/roles.guard.js';
import { JobsModule } from '../jobs/jobs.module.js';
import { PlanController } from './plan.controller.js';
import { PlanService } from './plan.service.js';

/**
 * The content plan: the calendar, its items, the article counters and the `generate` enqueue.
 * `JwtModule.register({})` looks empty on purpose: the guards verify with
 * `process.env.JWT_ACCESS_SECRET` explicitly, exactly like the other feature modules.
 *
 * `JobsModule` is imported for the queue alone — enqueueing never starts a poller.
 */
@Module({
  imports: [PrismaModule, JwtModule.register({}), JobsModule],
  controllers: [PlanController],
  providers: [PlanService, JwtAuthGuard, WebsiteGuard, RolesGuard],
  exports: [PlanService],
})
export class PlanModule {}
