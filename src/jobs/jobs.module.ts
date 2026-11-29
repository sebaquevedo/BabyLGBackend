import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { JOB_QUEUE } from './job-queue.js';
import { PostgresJobQueue } from './postgres.job-queue.js';

/**
 * The queue alone. The runner is wired by the module that registers the first handler, so importing
 * the queue never starts a poller (a feature enqueues work; only the app drains it).
 *
 * Built by a factory on purpose: the implementation takes an options object for tests, and Nest
 * would try to inject that parameter if the class were used as a provider directly.
 */
@Module({
  imports: [PrismaModule],
  providers: [
    {
      provide: JOB_QUEUE,
      useFactory: (prisma: PrismaService) => new PostgresJobQueue(prisma),
      inject: [PrismaService],
    },
  ],
  exports: [JOB_QUEUE],
})
export class JobsModule {}
