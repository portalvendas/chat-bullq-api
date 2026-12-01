import { TinyReportService } from './tiny-report.service';
import {
  Controller,
  Get,
  Post,
  Delete,
  Query,
  Param,
  Res,
  Logger,
  UseGuards,
  UseInterceptors,
  UploadedFile,
  BadRequestException,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiConsumes } from '@nestjs/swagger';
import { FileInterceptor } from '@nestjs/platform-express';
import { ConfigService } from '@nestjs/config';
import { Response } from 'express';
import {
  Body,
  Put,
  Patch,
} from '@nestjs/common';
import { JwtAuthGuard, OrgGuard } from '../../common/guards';
import { Public, CurrentOrg, CurrentUser } from '../../common/decorators';
import { TinyService } from './tiny.service';
import { UnassignedLeadsService } from './unassigned-leads.service';
import { TinyReceiptsService } from './tiny-receipts.service';
import { UploadsService } from '../messaging/messages/uploads.service';
import { MetaCapiService, MetaCapiConfigInput } from './meta-capi/meta-capi.service';

/** Normaliza query param repetível (?channel=a&channel=b) em array. */
function toArray(v?: string | string[]): string[] | undefined {
  if (v == null) return undefined;
  const arr = Array.isArray(v) ? v : v.split(',');
  const out = arr.map((x) => x.trim()).filter(Boolean);
  return out.length ? out : undefined;
}

/**
 * Integração com o ERP Olist Tiny (rotas autenticadas).
 *  - GET /tiny/oauth/start      → URL de consentimento
 *  - GET /tiny/status           → estado da conexão
 *  - POST /tiny/sync            → sincroniza agora (manual)
 *  - GET /tiny/documents?contactId= → pedidos/orçamentos do lead
 *  - DELETE /tiny/connection    → desconecta
 *
 * O callback do OAuth é PÚBLICO (o Tiny redireciona o browser sem nosso JWT)
 * e vive no {@link TinyOAuthCallbackController} pra não colidir com os guards.
 */
@ApiTags('Tiny ERP')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, OrgGuard)
@Controller('tiny')
export class TinyController {
  constructor(
    private readonly service: TinyService,
    private readonly capi: MetaCapiService,
    private readonly receipts: TinyReceiptsService,
    private readonly unassigned: UnassignedLeadsService,
    private readonly report: TinyReportService,
  ) {}

  // ── Comprovantes de pagamento do pedido ──────────────────────────────

  @Get('documents/:id/comprovantes')
  @ApiOperation({ summary: 'Lista os comprovantes de pagamento do pedido' })
  listComprovantes(
    @CurrentOrg('id') orgId: string,
    @Param('id') id: string,
  ) {
    return this.receipts.list(orgId, id);
  }

  @Post('documents/:id/comprovante')
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: UploadsService.MAX_MEDIA_BYTES },
    }),
  )
  @ApiConsumes('multipart/form-data')
  @ApiOperation({
    summary:
      'Anexa um comprovante (PDF/JPG) ao pedido; lê forma de pagamento/valor/data por IA.',
  })
  uploadComprovante(
    @CurrentOrg('id') orgId: string,
    @CurrentUser('id') userId: string,
    @Param('id') id: string,
    @UploadedFile()
    file?: { buffer: Buffer; mimetype: string; originalname?: string },
  ) {
    if (!file) throw new BadRequestException('file é obrigatório');
    return this.receipts.upload(orgId, id, file, userId);
  }

  @Patch('documents/:id/comprovante/:receiptId')
  @ApiOperation({ summary: 'Edita forma de pagamento/valor/data de um comprovante' })
  updateComprovante(
    @CurrentOrg('id') orgId: string,
    @Param('id') id: string,
    @Param('receiptId') receiptId: string,
    @Body()
    dto: {
      valor?: number | null;
      metodo?: string | null;
      parcelas?: number | null;
      dataPagamento?: string | null;
    },
  ) {
    return this.receipts.update(orgId, id, receiptId, dto ?? {});
  }

  @Delete('documents/:id/comprovante/:receiptId')
  @ApiOperation({ summary: 'Remove um comprovante do pedido' })
  removeComprovante(
    @CurrentOrg('id') orgId: string,
    @Param('id') id: string,
    @Param('receiptId') receiptId: string,
  ) {
    return this.receipts.remove(orgId, id, receiptId);
  }

  @Get('capi/config')
  @ApiOperation({ summary: 'Config da integração Meta CAPI (token mascarado)' })
  getCapiConfig(@CurrentOrg('id') orgId: string) {
    return this.capi.getConfig(orgId);
  }

  @Put('capi/config')
  @ApiOperation({ summary: 'Atualiza a config da Meta CAPI' })
  updateCapiConfig(
    @CurrentOrg('id') orgId: string,
    @Body() dto: MetaCapiConfigInput,
  ) {
    return this.capi.updateConfig(orgId, dto);
  }

  @Get('oauth/start')
  @ApiOperation({
    summary:
      'URL de consentimento OAuth do Tiny. ?integrationId= reconecta uma conta; ?label= (sem id) conecta uma NOVA conta (outra empresa).',
  })
  start(
    @CurrentOrg('id') orgId: string,
    @Query('integrationId') integrationId?: string,
    @Query('label') label?: string,
  ): Promise<{ url: string; integrationId: string }> {
    return this.service.startOAuth(orgId, { integrationId, label });
  }

  @Post('oauth/start')
  @ApiOperation({
    summary:
      'Inicia o OAuth de uma conta do Tiny com o APP PRÓPRIO da empresa (client_id/secret no corpo, nunca na URL).',
  })
  startWithApp(
    @CurrentOrg('id') orgId: string,
    @Body('integrationId') integrationId?: string,
    @Body('label') label?: string,
    @Body('clientId') clientId?: string,
    @Body('clientSecret') clientSecret?: string,
  ): Promise<{ url: string; integrationId: string }> {
    return this.service.startOAuth(orgId, { integrationId, label, clientId, clientSecret });
  }

  @Get('status')
  @ApiOperation({ summary: 'Estado das conexões Tiny (conta principal + lista `accounts`)' })
  status(@CurrentOrg('id') orgId: string) {
    return this.service.getStatus(orgId);
  }

  @Get('accounts')
  @ApiOperation({ summary: 'Contas do Tiny conectadas (uma por empresa/ERP)' })
  accounts(@CurrentOrg('id') orgId: string) {
    return this.service.listAccounts(orgId);
  }

  @Patch('accounts/:integrationId')
  @ApiOperation({ summary: 'Renomeia a empresa de uma conta do Tiny' })
  renameAccount(
    @CurrentOrg('id') orgId: string,
    @Param('integrationId') integrationId: string,
    @Body('label') label: string,
  ) {
    return this.service.renameAccount(orgId, integrationId, label);
  }

  @Delete('accounts/:integrationId')
  @ApiOperation({ summary: 'Remove uma conta do Tiny que nunca importou documentos' })
  removeAccount(@CurrentOrg('id') orgId: string, @Param('integrationId') integrationId: string) {
    return this.service.removeAccount(orgId, integrationId);
  }

  @Post('sync')
  @ApiOperation({ summary: 'Sincroniza pedidos e orçamentos de todas as contas do Tiny (ou só ?integrationId=)' })
  sync(@CurrentOrg('id') orgId: string, @Query('integrationId') integrationId?: string) {
    return this.service.syncNow(orgId, { integrationId: integrationId || undefined });
  }

  @Post('backfill-dates')
  @ApiOperation({
    summary:
      'Backfill único: corrige o fuso da data dos pedidos/orçamentos já salvos (relê do raw). Idempotente.',
  })
  backfillDates(@CurrentOrg('id') orgId: string) {
    return this.service.backfillDates(orgId);
  }

  @Post('backfill-vendedores-orcamento')
  @ApiOperation({
    summary:
      'Backfill único: preenche o vendedor das propostas que ficaram sem nome (resolve id->nome pelos pedidos). Idempotente.',
  })
  backfillVendedoresOrcamento(@CurrentOrg('id') orgId: string) {
    return this.service.backfillVendedoresOrcamento(orgId);
  }

  @Post('enrich-contacts')
  @ApiOperation({
    summary:
      'Enriquece os leads vinculados com e-mail/CPF/endereço dos orçamentos/pedidos (não sobrescreve). Idempotente.',
  })
  enrichContacts(@CurrentOrg('id') orgId: string) {
    return this.service.enrichLinkedContacts(orgId, { limit: 5000 });
  }

  @Post('reconcile-deleted')
  @ApiOperation({
    summary:
      'Reconciliação: marca como Removido os pedidos excluídos no Tiny (órfãos) que ainda contam nos totais. Idempotente.',
  })
  reconcileDeleted(@CurrentOrg('id') orgId: string) {
    return this.service.reconcileDeletedPedidos(orgId);
  }

  @Get('documents')
  @ApiOperation({ summary: 'Pedidos e orçamentos vinculados a um lead' })
  documents(
    @CurrentOrg('id') orgId: string,
    @Query('contactId') contactId: string,
  ) {
    if (!contactId) throw new BadRequestException('contactId é obrigatório');
    return this.service.listForContact(orgId, contactId);
  }

  @Get('lead-channels')
  @ApiOperation({ summary: 'Origens (canais) possíveis para o filtro por canal' })
  leadChannels() {
    return this.service.leadChannelsList();
  }

  @Get('summary')
  @ApiOperation({ summary: 'Totais de pedidos e propostas + por vendedor (cards do topo)' })
  summary(
    @CurrentOrg('id') orgId: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('vendedor') vendedor?: string,
    @Query('channel') channel?: string | string[],
    @Query('empresa') empresa?: string | string[],
  ) {
    return this.service.summary(orgId, from, to, vendedor, toArray(channel), toArray(empresa));
  }

  @Get('leads-no-response')
  @ApiOperation({
    summary:
      'Lista paginada dos leads SEM RESPOSTA do período (drill-down do card) com origem e link pro inbox',
  })
  leadsNoResponse(
    @CurrentOrg('id') orgId: string,
    @Query('page') page = '1',
    @Query('limit') limit = '50',
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('channel') channel?: string | string[],
  ) {
    return this.service.leadsNoResponseList(
      orgId,
      from,
      to,
      Number(page) || 1,
      Number(limit) || 50,
      toArray(channel),
    );
  }

  @Get('leads-unassigned')
  @ApiOperation({
    summary:
      'Lista paginada dos leads SEM VENDEDOR do período, com motivo (distribuição/origem) e link pro inbox',
  })
  leadsUnassigned(
    @CurrentOrg('id') orgId: string,
    @Query('page') page = '1',
    @Query('limit') limit = '50',
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.unassigned.list(
      orgId,
      this.service.rangeFrom(from, to),
      Number(page) || 1,
      Number(limit) || 50,
    );
  }

  @Get('leads-by-channel')
  @ApiOperation({
    summary: 'Origem dos leads por canal + tempo de resposta (geral ou de um vendedor da tabela)',
  })
  leadsByChannel(
    @CurrentOrg('id') orgId: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('vendedor') vendedor?: string,
  ) {
    return this.service.leadsByChannel(orgId, from, to, vendedor);
  }

  @Get('vendors')
  @ApiOperation({ summary: 'Vendedores distintos no período (opções do filtro)' })
  vendors(
    @CurrentOrg('id') orgId: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.service.vendors(orgId, from, to);
  }

  @Get('export')
  @ApiOperation({
    summary:
      'Relatório .xlsx de Pedidos & Propostas com os MESMOS filtros da tela (período, vendedor, comprovante)',
  })
  async exportReport(
    @CurrentOrg('id') orgId: string,
    @Res() res: Response,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('vendedor') vendedor?: string,
    @Query('comprovante') comprovante?: string,
  ) {
    const buf = await this.report.build(orgId, { from, to, vendedor, comprovante });
    const d = (v?: string) => (v ? new Date(v).toISOString().slice(0, 10) : 'tudo');
    res.set({
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="vendas_${d(from)}_a_${d(to)}.xlsx"`,
      'Content-Length': String(buf.length),
    });
    res.end(buf);
  }

  @Get('orders')
  @ApiOperation({ summary: 'Lista paginada de pedidos/orçamentos com o lead vinculado' })
  orders(
    @CurrentOrg('id') orgId: string,
    @Query('kind') kind: 'PEDIDO' | 'ORCAMENTO',
    @Query('page') page = '1',
    @Query('limit') limit = '30',
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('vendedor') vendedor?: string,
    @Query('comprovante') comprovante?: string,
    @Query('channel') channel?: string | string[],
    @Query('empresa') empresa?: string | string[],
  ) {
    const k = kind === 'ORCAMENTO' ? 'ORCAMENTO' : 'PEDIDO';
    return this.service.listDocuments(
      orgId,
      k,
      Number(page) || 1,
      Number(limit) || 30,
      from,
      to,
      vendedor,
      comprovante,
      toArray(channel),
      toArray(empresa),
    );
  }

  @Patch('documents/:id/vendedor')
  @ApiOperation({
    summary:
      'Define manualmente o vendedor de um pedido/orçamento (o sync do Tiny não sobrescreve).',
  })
  setVendedor(
    @CurrentOrg('id') orgId: string,
    @Param('id') id: string,
    @Body() dto: { vendedor?: string | null },
  ) {
    return this.service.setVendedor(orgId, id, dto?.vendedor ?? null);
  }

  @Get('lead-search')
  @ApiOperation({ summary: 'Busca leads do CRM (nome/telefone/CPF/e-mail) p/ vínculo manual' })
  leadSearch(
    @CurrentOrg('id') orgId: string,
    @Query('q') q = '',
    @Query('limit') limit = '10',
  ) {
    return this.service.searchLeads(orgId, q, Number(limit) || 10);
  }

  @Patch('documents/:id/lead')
  @ApiOperation({
    summary:
      'Vincula (ou desvincula, com contactId null) manualmente o lead do pedido/orçamento — o sync do Tiny não sobrescreve.',
  })
  setLead(
    @CurrentOrg('id') orgId: string,
    @Param('id') id: string,
    @Body() dto: { contactId?: string | null },
  ) {
    return this.service.setMatch(orgId, id, dto?.contactId ?? null);
  }

  @Get('documents/:id/items')
  @ApiOperation({ summary: 'Itens de um pedido/orçamento (sob demanda)' })
  items(@CurrentOrg('id') orgId: string, @Param('id') id: string) {
    return this.service.getItems(orgId, id);
  }

  @Post('documents/:id/conversation')
  @ApiOperation({
    summary:
      'Abre (ou inicia) a conversa do lead vinculado ao pedido/orçamento',
  })
  openConversation(@CurrentOrg('id') orgId: string, @Param('id') id: string) {
    return this.service.resolveOrStartConversation(orgId, id);
  }

  @Delete('connection')
  @ApiOperation({ summary: 'Desconecta uma conta do Tiny (?integrationId=) ou todas' })
  async disconnect(@CurrentOrg('id') orgId: string, @Query('integrationId') integrationId?: string) {
    await this.service.disconnect(orgId, integrationId || undefined);
    return { ok: true };
  }
}

/**
 * Callback OAuth do Tiny — PÚBLICO. O Tiny redireciona o browser pra cá
 * (sem JWT); identificamos a org pelo `state` assinado e voltamos pro front.
 * Controller separado porque `@Public()` não desliga guards aplicados via
 * `@UseGuards` de classe — só o guard global. Sem guards de classe aqui, o
 * `@Public()` cobre a rota.
 */
@ApiTags('Tiny ERP')
@Controller('tiny/oauth')
export class TinyOAuthCallbackController {
  private readonly logger = new Logger(TinyOAuthCallbackController.name);

  constructor(
    private readonly service: TinyService,
    private readonly config: ConfigService,
  ) {}

  @Get('callback')
  @Public()
  @ApiOperation({ summary: 'Callback OAuth do Tiny (redireciona pro front)' })
  async callback(
    @Query('code') code: string,
    @Query('state') state: string,
    @Res() res: Response,
  ): Promise<void> {
    const webUrl = (this.config.get<string>('CORS_ORIGIN') || '').split(',')[0].trim().replace(/\/$/, '');
    const done = (q: string) => res.redirect(`${webUrl}/settings/integracoes?${q}`);
    try {
      if (!code || !state) throw new Error('code/state ausentes');
      await this.service.handleCallback(code, state);
      return done('tiny=connected');
    } catch (err: any) {
      this.logger.error(`Callback OAuth Tiny falhou: ${err?.message ?? err}`);
      // Mesma conta conectada 2x → mensagem específica na tela de integrações.
      const m = String(err?.message);
      return done(/já conectada/i.test(m) ? 'tiny=duplicate' : /diferente/i.test(m) ? 'tiny=wrong_account' : 'tiny=error');
    }
  }
}
