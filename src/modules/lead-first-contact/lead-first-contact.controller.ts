import { Body, Controller, Get, Put, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { OrgRole } from '@prisma/client';
import { JwtAuthGuard, OrgGuard, RolesGuard } from '../../common/guards';
import { CurrentOrg, Roles } from '../../common/decorators';
import { LeadFirstContactService } from './lead-first-contact.service';

/** Configuração do 1º contato automático de leads de formulário (dono/admin). */
@ApiTags('1º contato automático')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, OrgGuard, RolesGuard)
@Roles(OrgRole.OWNER, OrgRole.ADMIN)
@Controller('lead-first-contact')
export class LeadFirstContactController {
  constructor(private readonly service: LeadFirstContactService) {}

  @Get('config')
  @ApiOperation({ summary: 'Config + opções (oficiais, modelos aprovados, etapas) + resumo de 7 dias' })
  get(@CurrentOrg('id') org: string) {
    return this.service.getConfig(org);
  }

  @Put('config')
  @ApiOperation({ summary: 'Salva { enabled, delayMinutes, channelId, templateId, toStageId }' })
  save(@CurrentOrg('id') org: string, @Body() body: unknown) {
    return this.service.saveConfig(org, body ?? {});
  }
}
