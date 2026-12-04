import { Body, Controller, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { OrgRole } from '@prisma/client';
import { JwtAuthGuard, OrgGuard, RolesGuard } from '../../common/guards';
import { CurrentOrg, CurrentUser } from '../../common/decorators';
import { LeadCallbacksService, type CreateCallbackInput, type UpdateCallbackInput } from './lead-callbacks.service';

/**
 * Rechamadas de lead. Vendedor agenda/gerencia as próprias; OWNER/ADMIN veem
 * todas (scope=all) e podem agendar para outro vendedor.
 */
@ApiTags('Rechamadas')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, OrgGuard, RolesGuard)
@Controller('callbacks')
export class LeadCallbacksController {
  constructor(private readonly service: LeadCallbacksService) {}

  @Post()
  @ApiOperation({ summary: 'Agenda rechamada: { conversationId | cardId, scheduledAt (ISO), note?, assignedToId? }' })
  create(
    @CurrentOrg('id') org: string,
    @CurrentOrg('userRole') role: OrgRole,
    @CurrentUser('id') userId: string,
    @Body() body: CreateCallbackInput,
  ) {
    return this.service.create(org, { id: userId, role }, body ?? {});
  }

  @Get()
  @ApiOperation({ summary: 'Minhas rechamadas (scope=all para gestores; status=pending|done; userId opcional)' })
  list(
    @CurrentOrg('id') org: string,
    @CurrentOrg('userRole') role: OrgRole,
    @CurrentUser('id') userId: string,
    @Query('scope') scope?: string,
    @Query('status') status?: string,
    @Query('userId') filterUser?: string,
  ) {
    return this.service.list(org, { id: userId, role }, { scope, status, userId: filterUser });
  }

  @Get('for')
  @ApiOperation({ summary: 'Rechamadas pendentes de um lead (conversationId e/ou cardId)' })
  forTarget(
    @CurrentOrg('id') org: string,
    @Query('conversationId') conversationId?: string,
    @Query('cardId') cardId?: string,
  ) {
    return this.service.forTarget(org, { conversationId, cardId });
  }

  @Post('next-by-cards')
  @ApiOperation({ summary: 'Próxima rechamada pendente de cada card (selo no funil): { cardIds: [] } → { [cardId]: ISO }' })
  nextByCards(@CurrentOrg('id') org: string, @Body('cardIds') cardIds: string[]) {
    return this.service.nextByCards(org, Array.isArray(cardIds) ? cardIds.map(String) : []);
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Remarcar (scheduledAt), editar nota, trocar vendedor, concluir (status=DONE) ou cancelar (CANCELED)' })
  update(
    @CurrentOrg('id') org: string,
    @CurrentOrg('userRole') role: OrgRole,
    @CurrentUser('id') userId: string,
    @Param('id') id: string,
    @Body() body: UpdateCallbackInput,
  ) {
    return this.service.update(org, { id: userId, role }, id, body ?? {});
  }
}
