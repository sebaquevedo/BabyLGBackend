import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard.js';
import { WebsiteGuard } from '../common/guards/website.guard.js';
import { RolesGuard } from '../common/guards/roles.guard.js';
import { Roles } from '../common/decorators/roles.decorator.js';
import { PublishingService } from './publishing.service.js';
import { UpdatePublishingSettingsDto } from './publishing.dto.js';

/**
 * Same two-layer guard discipline as `WebsitesController`: `WebsiteGuard` resolves the site
 * through a membership and answers 404 (never 403) for a foreign site; mutations add
 * `RolesGuard`, which reads the membership the previous guard attached.
 */
@ApiTags('websites')
@ApiBearerAuth()
@Controller('websites')
export class PublishingController {
  constructor(private readonly publishing: PublishingService) {}

  @Get(':id/settings/publishing')
  @UseGuards(JwtAuthGuard, WebsiteGuard)
  @ApiOperation({ summary: 'Publishing policy and WordPress defaults for one site' })
  settings(@Param('id') id: string) {
    return this.publishing.getSettings(id);
  }

  @Patch(':id/settings/publishing')
  @UseGuards(JwtAuthGuard, WebsiteGuard, RolesGuard)
  @Roles('OWNER', 'ADMIN')
  @ApiOperation({ summary: 'Change the publishing policy or the WordPress defaults' })
  update(@Param('id') id: string, @Body() dto: UpdatePublishingSettingsDto) {
    return this.publishing.updateSettings(id, dto);
  }
}
