import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { ApiBearerAuth, ApiConsumes, ApiOperation, ApiTags } from '@nestjs/swagger';
import { OrgRole } from '@prisma/client';
import { JwtAuthGuard, OrgGuard, RolesGuard } from '../../common/guards';
import { CurrentOrg, CurrentUser, Roles } from '../../common/decorators';
import { FiscalCloseService } from './fiscal-close.service';
import { FiscalPeriodService } from './fiscal-period.service';

/** ZIP de XMLs: até 30 MB (um mês de notas cabe com folga). */
const MAX_UPLOAD_BYTES = 30 * 1024 * 1024;

/**
 * Fechamento de faturas — notas fiscais do fornecedor × pedidos do CRM.
 * ACESSO EXCLUSIVO DO DONO DA CONTA (custos e margens são confidenciais;
 * vendedoras com papel ADMIN não acessam — mesmo critério de Comissões).
 */
@ApiTags('Fechamento de faturas')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, OrgGuard, RolesGuard)
@Roles(OrgRole.OWNER)
@Controller('fiscal-close')
export class FiscalCloseController {
  constructor(
    private readonly service: FiscalCloseService,
    private readonly period: FiscalPeriodService,
  ) {}

  // ── Fechamento do período (mês do pedido) ──────────────────────────

  @Get('period')
  @ApiOperation({ summary: 'Fechamento do mês (?month=AAAA-MM): números ao vivo, custos salvos, sugestão de vendedores, resultado e — se fechado — a foto' })
  getPeriod(@CurrentOrg('id') org: string, @Query('month') month: string) {
    return this.period.get(org, month);
  }

  @Put('period')
  @ApiOperation({ summary: 'Salva o rascunho dos custos do mês: { month, custos: { trafego:{meta,google,outros}, imposto, vendedores:[{vendedor,comissao,salario}], outros:[{descricao,valor}], observacao } }' })
  savePeriod(@CurrentOrg('id') org: string, @Body() body: { month: string; custos: unknown }) {
    return this.period.save(org, body?.month, body?.custos);
  }

  @Post('period/close')
  @ApiOperation({ summary: 'Fecha o mês: salva custos, congela os números e trava alterações. Com pendências exige aceitarPendencias=true' })
  closePeriod(
    @CurrentOrg('id') org: string,
    @CurrentUser('id') userId: string,
    @Body() body: { month: string; custos?: unknown; aceitarPendencias?: boolean },
  ) {
    return this.period.close(org, userId, body?.month, body?.custos, body?.aceitarPendencias === true);
  }

  @Post('period/refresh-freight')
  @ApiOperation({ summary: 'Apura no Tiny o frete dos pedidos do mês ainda não lidos (até 120 por vez)' })
  refreshPeriodFreight(@CurrentOrg('id') org: string, @Body('month') month: string) {
    return this.period.refreshFreight(org, month);
  }

  @Post('period/reopen')
  @ApiOperation({ summary: 'Reabre o mês fechado para edição (só o dono)' })
  reopenPeriod(@CurrentOrg('id') org: string, @CurrentUser('id') userId: string, @Body('month') month: string) {
    return this.period.reopen(org, userId, month);
  }

  @Post('upload')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_UPLOAD_BYTES } }))
  @ApiConsumes('multipart/form-data')
  @ApiOperation({ summary: 'Envia um .zip com XMLs de NF-e (ou um .xml) e vincula cada nota ao pedido citado' })
  upload(
    @CurrentOrg('id') org: string,
    @CurrentUser('id') userId: string,
    @UploadedFile() file?: { buffer: Buffer; originalname?: string },
  ) {
    if (!file?.buffer?.length) throw new BadRequestException('Envie o arquivo no campo "file"');
    return this.service.upload(org, userId, file);
  }

  @Get('overview')
  @ApiOperation({ summary: 'Fechamento do mês (?month=AAAA-MM): pedidos do mês × notas (qualquer emissão), notas a validar (?pendencias=todas), pedidos sem nota e fatura da fábrica' })
  overview(
    @CurrentOrg('id') org: string,
    @Query('month') month?: string,
    @Query('pendencias') pendencias?: string,
  ) {
    return this.service.overview(org, month, { pendencias: pendencias === 'todas' ? 'todas' : 'mes' });
  }

  @Patch('invoices/:id/link')
  @ApiOperation({ summary: 'Vincula (tinyDocumentId) ou desvincula (null) uma nota a um pedido' })
  link(
    @CurrentOrg('id') org: string,
    @CurrentUser('id') userId: string,
    @Param('id') id: string,
    @Body('tinyDocumentId') tinyDocumentId?: string | null,
    @Body('nota') nota?: string | null,
  ) {
    return this.service.linkInvoice(org, userId, id, { tinyDocumentId: tinyDocumentId ?? null, nota });
  }

  @Patch('invoices/:id/review')
  @ApiOperation({ summary: 'Confirma divergência, ignora a nota ou reabre (acao = confirmar | ignorar | reabrir)' })
  reviewInvoice(
    @CurrentOrg('id') org: string,
    @CurrentUser('id') userId: string,
    @Param('id') id: string,
    @Body('acao') acao: 'confirmar' | 'ignorar' | 'reabrir',
    @Body('nota') nota?: string | null,
  ) {
    return this.service.reviewInvoice(org, userId, id, { acao, nota });
  }

  @Get('invoices/:id/suggestions')
  @ApiOperation({ summary: 'Pedidos sugeridos para a nota (nome, número parecido, itens que faltam em pedidos parciais)' })
  suggestions(@CurrentOrg('id') org: string, @Param('id') id: string) {
    return this.service.invoiceSuggestions(org, id);
  }

  @Get('invoices/:id')
  @ApiOperation({ summary: 'Detalhe da nota (itens, observação, totais, transporte, protocolo) + conferência com o pedido' })
  invoice(@CurrentOrg('id') org: string, @Param('id') id: string) {
    return this.service.invoiceDetail(org, id);
  }

  @Get('invoices/:id/xml')
  @ApiOperation({ summary: 'Baixa o XML original da nota' })
  async xml(@CurrentOrg('id') org: string, @Param('id') id: string, @Res() res: Response) {
    const { fileName, xml } = await this.service.invoiceXml(org, id);
    res.set({ 'Content-Type': 'application/xml; charset=utf-8', 'Content-Disposition': `attachment; filename="${fileName}"` });
    res.end(xml);
  }

  @Patch('orders/:tinyDocumentId/review')
  @ApiOperation({ summary: 'Pedido: "não precisa de NF", observação e faturamento (invoicingComplete: true = completo, false = aguardar outra nota, null = automático)' })
  reviewOrder(
    @CurrentOrg('id') org: string,
    @CurrentUser('id') userId: string,
    @Param('tinyDocumentId') tinyDocumentId: string,
    @Body('noInvoiceNeeded') noInvoiceNeeded?: boolean,
    @Body('nota') nota?: string | null,
    @Body('invoicingComplete') invoicingComplete?: boolean | null,
  ) {
    if (invoicingComplete !== undefined && invoicingComplete !== null && typeof invoicingComplete !== 'boolean') {
      throw new BadRequestException('invoicingComplete deve ser true, false ou null');
    }
    return this.service.reviewOrder(org, userId, tinyDocumentId, { noInvoiceNeeded, nota, invoicingComplete });
  }

  @Post('orders/:tinyDocumentId/adjustments')
  @ApiOperation({ summary: 'Abatimento de custo concedido pela fábrica (reduz o custo/margem do pedido). abatidoMes = AAAA-MM da fatura em que foi descontado' })
  addAdjustment(
    @CurrentOrg('id') org: string,
    @CurrentUser('id') userId: string,
    @Param('tinyDocumentId') tinyDocumentId: string,
    @Body() body: { valor?: number; motivo?: string; abatidoMes?: string | null },
  ) {
    return this.service.addAdjustment(org, userId, tinyDocumentId, body ?? {});
  }

  @Patch('adjustments/:id')
  @ApiOperation({ summary: 'Altera um abatimento ou marca em qual fatura (mês) foi descontado (abatidoMes null = a abater)' })
  updateAdjustment(
    @CurrentOrg('id') org: string,
    @Param('id') id: string,
    @Body() body: { valor?: number; motivo?: string; abatidoMes?: string | null },
  ) {
    return this.service.updateAdjustment(org, id, body ?? {});
  }

  @Delete('adjustments/:id')
  @ApiOperation({ summary: 'Remove um abatimento' })
  deleteAdjustment(@CurrentOrg('id') org: string, @Param('id') id: string) {
    return this.service.deleteAdjustment(org, id);
  }

  @Get('orders/search')
  @ApiOperation({ summary: 'Busca pedidos (número ou cliente) para o vínculo manual' })
  search(@CurrentOrg('id') org: string, @Query('q') q: string) {
    return this.service.searchOrders(org, q);
  }

  @Get('config')
  @ApiOperation({ summary: 'Data de início do controle e dias até "pedido sem nota"' })
  config(@CurrentOrg('id') org: string) {
    return this.service.getConfig(org);
  }

  @Put('config')
  @ApiOperation({ summary: 'Atualiza data de início (AAAA-MM-DD), dias sem nota e taxas de pagamento por vigência' })
  updateConfig(
    @CurrentOrg('id') org: string,
    @Body('startDate') startDate?: string,
    @Body('staleDays') staleDays?: number,
    @Body('taxas') taxas?: unknown,
    @Body('removerTaxasDesde') removerTaxasDesde?: string,
  ) {
    return this.service.updateConfig(org, { startDate, staleDays, taxas, removerTaxasDesde });
  }
}
