import { Body, Controller, Delete, Get, HttpCode, Param, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard.js';
import { WebsiteGuard } from '../common/guards/website.guard.js';
import { RolesGuard } from '../common/guards/roles.guard.js';
import { CurrentUser } from '../common/decorators/current-user.decorator.js';
import { Roles } from '../common/decorators/roles.decorator.js';
import { IntegrationsService } from './integrations.service.js';
import { ConnectIntegrationDto } from './dto/integration.dto.js';

/**
 * Same two guard layers as `WebsitesController`: `JwtAuthGuard` proves who is calling,
 * `WebsiteGuard` answers 404 (never 403) for a site the caller can't see. Mutations add
 * `RolesGuard` with OWNER/ADMIN. The service repeats both checks below the HTTP layer, so the
 * rules hold for any future caller of the module too.
 */
@ApiTags('integrations')
@ApiBearerAuth()
@Controller('websites')
export class IntegrationsController {
  constructor(private readonly integrations: IntegrationsService) {}

  @Get(':id/integrations')
  @UseGuards(JwtAuthGuard, WebsiteGuard)
  @ApiOperation({ summary: 'Integrations of one site (never the credentials)' })
  list(@CurrentUser('sub') userId: string, @Param('id') websiteId: string) {
    return this.integrations.list(userId, websiteId);
  }

  @Post(':id/integrations/:kind/connect')
  @UseGuards(JwtAuthGuard, WebsiteGuard, RolesGuard)
  @Roles('OWNER', 'ADMIN')
  @ApiOperation({ summary: 'Save credentials for an integration and mark it PENDING' })
  connect(
    @CurrentUser('sub') userId: string,
    @Param('id') websiteId: string,
    @Param('kind') kind: string,
    @Body() dto: ConnectIntegrationDto,
  ) {
    return this.integrations.connect(userId, websiteId, kind, dto);
  }

  @Post(':id/integrations/:kind/test')
  @UseGuards(JwtAuthGuard, WebsiteGuard, RolesGuard)
  @Roles('OWNER', 'ADMIN')
  @ApiOperation({ summary: 'Run the validation ping; PENDING → CONNECTED or ERROR' })
  test(
    @CurrentUser('sub') userId: string,
    @Param('id') websiteId: string,
    @Param('kind') kind: string,
  ) {
    return this.integrations.test(userId, websiteId, kind);
  }

  @Delete(':id/integrations/:kind')
  @UseGuards(JwtAuthGuard, WebsiteGuard, RolesGuard)
  @Roles('OWNER', 'ADMIN')
  @HttpCode(204)
  @ApiOperation({ summary: 'Disconnect: wipe the credentials, keep lastSyncAt' })
  async disconnect(
    @CurrentUser('sub') userId: string,
    @Param('id') websiteId: string,
    @Param('kind') kind: string,
  ): Promise<void> {
    await this.integrations.disconnect(userId, websiteId, kind);
  }
}
