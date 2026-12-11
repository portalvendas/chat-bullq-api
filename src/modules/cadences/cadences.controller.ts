import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { CurrentOrg, CurrentUser } from '../../common/decorators';
import { JwtAuthGuard, OrgGuard } from '../../common/guards';
import { CadencesService, CadenceInput } from './cadences.service';

@ApiTags('Cadences')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, OrgGuard)
@Controller('cadences')
export class CadencesController {
  constructor(private readonly service: CadencesService) {}

  @Get()
  @ApiOperation({ summary: 'Lista as cadências da org' })
  list(@CurrentOrg('id') orgId: string) {
    return this.service.list(orgId);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Detalhe de uma cadência' })
  get(@Param('id') id: string, @CurrentOrg('id') orgId: string) {
    return this.service.get(id, orgId);
  }

  @Post()
  @ApiOperation({ summary: 'Cria uma cadência' })
  create(@CurrentOrg('id') orgId: string, @Body() dto: CadenceInput) {
    return this.service.create(orgId, dto);
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Edita uma cadência' })
  update(
    @Param('id') id: string,
    @CurrentOrg('id') orgId: string,
    @Body() dto: CadenceInput,
  ) {
    return this.service.update(id, orgId, dto);
  }

  @Delete(':id')
  @ApiOperation({ summary: 'Remove uma cadência' })
  remove(@Param('id') id: string, @CurrentOrg('id') orgId: string) {
    return this.service.remove(id, orgId);
  }

  @Post(':id/duplicate')
  @ApiOperation({ summary: 'Duplicar salesbot (nasce pausado)' })
  duplicate(@Param('id') id: string, @CurrentOrg('id') orgId: string) {
    return this.service.duplicate(id, orgId);
  }

  @Get('active/:conversationId')
  @ApiOperation({ summary: 'Salesbots ativos (rodando) numa conversa' })
  active(
    @CurrentOrg('id') orgId: string,
    @Param('conversationId') conversationId: string,
  ) {
    return this.service.activeForConversation(orgId, conversationId);
  }

  @Post('runs/:runId/stop')
  @ApiOperation({ summary: 'Para uma execução de salesbot (por runId)' })
  stopRun(@Param('runId') runId: string, @CurrentOrg('id') orgId: string) {
    return this.service.stopRun(runId, orgId);
  }

  @Post(':id/start')
  @ApiOperation({ summary: 'Inicia a cadência numa conversa' })
  start(
    @Param('id') id: string,
    @CurrentOrg('id') orgId: string,
    @Body() body: { conversationId: string },
    @CurrentUser('id') userId?: string,
  ) {
    return this.service.start(id, orgId, body?.conversationId, userId);
  }

  @Post('proposal-preview')
  @ApiOperation({ summary: 'Prévia do gatilho por orçamento: quantos orçamentos entrariam agora + amostra' })
  proposalPreview(
    @CurrentOrg('id') orgId: string,
    @Body() body: { triggerConfig?: unknown; cadenceId?: string | null },
  ) {
    return this.service.previewProposals(orgId, body?.triggerConfig ?? {}, body?.cadenceId ?? null);
  }

  @Post('import-kommo')
  @ApiOperation({ summary: 'Importa bots exportados do Kommo como Salesbots' })
  importKommo(
    @CurrentOrg('id') orgId: string,
    @Body() body: { files: Array<{ name: string; model: any }> },
  ) {
    return this.service.importKommo(orgId, body?.files ?? []);
  }

  @Post(':id/auto-link-templates')
  @ApiOperation({
    summary:
      'Vincula os nós de mensagem aos templates APROVADOS por similaridade de texto. execute=false (padrão) = prévia; execute=true = aplica.',
  })
  autoLinkTemplates(
    @Param('id') id: string,
    @CurrentOrg('id') orgId: string,
    @Query('execute') execute?: string,
  ) {
    return this.service.autoLinkTemplates(
      id,
      orgId,
      execute === 'true' || execute === '1',
    );
  }
}
