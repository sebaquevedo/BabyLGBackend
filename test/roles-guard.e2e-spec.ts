import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types.js';
import { randomBytes } from 'node:crypto';
import type { Server } from 'node:http';
import { AppModule } from '../src/app.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { AuthService } from '../src/auth/auth.service.js';

/**
 * R1/R2 regression: the shared `RolesGuard` used to answer 403 with code
 * `insufficient_role`, while every other role rejection in the API (and the frozen
 * API contract, docs/api-contract.md) says `403 forbidden_role`. This pins the
 * contract for every @Roles-protected route at HTTP level, through the guards.
 */
describe('RolesGuard 403 error code (contract: forbidden_role)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let auth: AuthService;
  let memberToken: string;

  const accountEmail = (tag: string) => `roles-guard-${tag}@example.test`;

  beforeEach(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    // Mirror main.ts: the global prefix lives outside AppModule, so without this the
    // /api/v1 routes 404 before any guard runs.
    app.setGlobalPrefix('api/v1');
    await app.init();
    prisma = app.get(PrismaService);
    auth = app.get(AuthService);
  });

  afterEach(async () => {
    await app.close();
  });

  it('an EDITOR gets 403 forbidden_role (HTTP), on a route guarded only by RolesGuard', async () => {
    const tag = randomBytes(6).toString('hex');
    const owner = await auth.register({
      email: accountEmail(`owner-${tag}`),
      password: 'correct-horse-42',
      name: 'Owner',
      accountName: `acc-${tag}`,
    });
    const ownerAccount = await prisma.membership.findFirstOrThrow({
      where: { userId: owner.user.id },
      select: { accountId: true },
    }).then((m) => m.accountId);
    const member = await auth.register({
      email: accountEmail(`editor-${tag}`),
      password: 'correct-horse-42',
      name: 'Editor',
    });
    const membership = await prisma.membership.create({
      data: { userId: member.user.id, accountId: ownerAccount, role: 'EDITOR' },
    });
    memberToken = (await auth.login({ email: accountEmail(`editor-${tag}`), password: 'correct-horse' + '-42' })).tokens.accessToken;
    // auth.login returns the flat shape: `{ user, accessToken, refreshExpiresAt }`.

    const website = await prisma.website.create({
      data: {
        accountId: ownerAccount,
        domain: `roles-${tag}.example.test`,
        name: 'Roles guard site',
      },
    });

    const res = await request(app.getHttpServer() as Server)
      .patch(`/api/v1/websites/${website.id}`)
      .set('Authorization', `Bearer ${memberToken}`)
      .send({ name: 'Renamed by editor' });

    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: 'forbidden_role' });
    await prisma.membership.delete({ where: { id: membership.id } });
  });
});
