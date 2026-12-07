import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { CommissionsService } from '../commissions/commissions.service';
import { TinyService } from '../tiny-erp/tiny.service';
import {
  DOC_SELECT,
  ORDER_ADJ_SELECT,
  ORDER_INVOICES_SELECT,
  ORDER_REVIEW_SELECT,
  VENDA_DIRETA,
  monthRange,
  orderCost,
  orderInvoicing,
} from './fiscal-close.service';
import {
  computeResultado,
  emptyCustos,
  formaKey,
  hasTaxas,
  readVigencias,
  sanitizeCustos,
  sanitizeTaxas,
  taxasVigentes,
  type PeriodBase,
  type PeriodCustos,
  type PeriodTaxas,
} from './period-result.util';
import { comprovanteStatus } from '../tiny-erp/receipt-status.util';
import { mesLabel } from './period-lock.service';

const DAY = 86_400_000;
const r2 = (n: number) => Math.round(n * 100) / 100;
const num = (v: unknown) => (v == null ? 0 : Number(v) || 0);

function assertMonth(month: unknown): string {
  const m = String(month ?? '');
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(m)) throw new BadRequestException('Mês inválido (use AAAA-MM)');
  return m;
}

/**
 * FECHAMENTO DO PERÍODO (mês do pedido).
 *
 * O dono informa os custos do mês — tráfego por plataforma, imposto apurado,
 * vendedores (comissão vinda da tela Comissões + salário) e outros custos — e
 * vê o resultado: faturamento − custo das notas (− abatimentos) − custos.
 * Ao FECHAR, a foto dos números fica salva (snapshot) e o mês TRAVA (ver
 * PeriodLockService) até o dono REABRIR para edição.
 */
/** Por que a forma de pagamento de um comprovante ficou "Não identificada". */
export type MotivoNaoIdentificada = 'falhou' | 'pendente' | 'ia' | 'manual';

function motivoNaoIdentificada(statusExtracao: string | null): MotivoNaoIdentificada {
  if (statusExtracao === 'falhou') return 'falhou'; // leitura por IA falhou (arquivo ilegível/formato não suportado/erro)
  if (statusExtracao === 'manual') return 'manual'; // editado à mão sem forma
  if (statusExtracao === 'ok') return 'ia'; // IA leu, mas não reconheceu a forma
  return 'pendente'; // leitura não concluída
}

/** Um comprovante válido do pedido, já com a forma normalizada. */
export interface PagamentoLinha {
  receiptId: string;
  forma: string;
  parcelas: number | null;
  valor: number;
  valorLido: boolean;
  motivo: MotivoNaoIdentificada | null;
  observacao: string | null;
  url: string;
  fileName: string | null;
}

@Injectable()
export class FiscalPeriodService {
  private readonly logger = new Logger(FiscalPeriodService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly commissions: CommissionsService,
    private readonly tiny: TinyService,
  ) {}

  /**
   * Apura no Tiny o frete dos pedidos do mês que ainda não foram lidos (até 120
   * por vez — o Tiny limita requisições). Mesma rotina da tela Comissões.
   * Recusado com o mês fechado (a foto não muda).
   */
  async refreshFreight(org: string, monthRaw: string) {
    const month = assertMonth(monthRaw);
    const cur = await this.prisma.fiscalPeriodClose.findUnique({
      where: { uq_fiscal_period_org_month: { organizationId: org, month } },
      select: { status: true },
    });
    if (cur?.status === 'CLOSED') throw new BadRequestException(`O fechamento de ${mesLabel(month)} está fechado. Reabra para apurar fretes.`);
    const { from, to } = monthRange(month);
    const r = await this.tiny.enrichFreight(org, { limit: 120, from, to });
    this.logger.log(`fechamento período: frete apurado org=${org} mes=${month} lidos=${r.checked} falhas=${r.failed}`);
    return { apuracao: r, periodo: await this.get(org, month) };
  }

  // ── Consulta ────────────────────────────────────────────────────────

  /**
   * Tudo da tela: números do mês (ao vivo), custos salvos, sugestão de
   * vendedores (comissão do mês), resultado e — se fechado — a foto.
   */
  async get(org: string, monthRaw: string) {
    const month = assertMonth(monthRaw);
    const [row, base, sugestao] = await Promise.all([
      this.prisma.fiscalPeriodClose.findUnique({
        where: { uq_fiscal_period_org_month: { organizationId: org, month } },
      }),
      this.base(org, month),
      this.vendedoresSugeridos(org, month).catch((e) => {
        this.logger.warn(`fechamento período: comissões indisponíveis org=${org} ${month}: ${e?.message ?? e}`);
        return [] as PeriodCustos['vendedores'];
      }),
    ]);
    let custos = row ? this.readCustos(row.custos) : null;
    const closed = row?.status === 'CLOSED';
    // Taxas: as cadastradas em "Configurar" (vigência) valem para os meses abertos.
    // Sem vigência cadastrada → as salvas no mês ou, em branco, as do último mês que tem.
    let taxasHerdadasDe: string | null = null;
    let taxasDesde: string | null = null;
    const vig = closed ? null : await this.taxasDoMes(org, month);
    if (vig) {
      taxasDesde = vig.desde;
      custos = { ...(custos ?? { ...emptyCustos(), vendedores: sugestao.map((v) => ({ ...v })) }), taxas: vig.taxas };
    } else if (!closed && !hasTaxas(custos?.taxas)) {
      const prev = await this.taxasAnteriores(org, month);
      if (prev) {
        taxasHerdadasDe = prev.month;
        custos = { ...(custos ?? { ...emptyCustos(), vendedores: sugestao.map((v) => ({ ...v })) }), taxas: prev.taxas };
      }
    }
    // Notas que chegaram para pedidos do mês DEPOIS do fechamento (não entram na foto).
    const notasDepois =
      closed && row?.closedAt
        ? await this.prisma.fiscalInvoice.count({
            where: {
              organizationId: org,
              createdAt: { gt: row.closedAt },
              tinyDocument: { data: { gte: monthRange(month).from, lte: monthRange(month).to } },
            },
          })
        : 0;
    return {
      month,
      status: (row?.status ?? 'OPEN') as 'OPEN' | 'CLOSED',
      custos: custos ?? { ...emptyCustos(), vendedores: sugestao.map((v) => ({ ...v })) },
      salvo: !!row,
      sugestaoVendedores: sugestao,
      base: base.base,
      pendencias: base.pendencias,
      pagamentos: base.pagamentos,
      taxasHerdadasDe,
      taxasDesde,
      resultado: computeResultado(base.base, custos ?? { ...emptyCustos(), vendedores: sugestao }),
      snapshot: closed ? (row!.snapshot as any) : null,
      closedAt: row?.closedAt ?? null,
      closedById: row?.closedById ?? null,
      reopenedAt: row?.reopenedAt ?? null,
      notasDepois,
    };
  }

  /** Salva o rascunho dos custos (recusado com o mês fechado). */
  async save(org: string, monthRaw: string, rawCustos: unknown) {
    const month = assertMonth(monthRaw);
    let custos: PeriodCustos;
    try {
      custos = sanitizeCustos(rawCustos);
    } catch (e: any) {
      throw new BadRequestException(e.message);
    }
    const cur = await this.prisma.fiscalPeriodClose.findUnique({
      where: { uq_fiscal_period_org_month: { organizationId: org, month } },
      select: { status: true },
    });
    if (cur?.status === 'CLOSED') throw new BadRequestException(`O fechamento de ${mesLabel(month)} está fechado. Reabra para editar.`);
    const vig = await this.taxasDoMes(org, month);
    if (vig) custos.taxas = vig.taxas;
    await this.prisma.fiscalPeriodClose.upsert({
      where: { uq_fiscal_period_org_month: { organizationId: org, month } },
      create: { organizationId: org, month, custos: custos as unknown as Prisma.InputJsonValue },
      update: { custos: custos as unknown as Prisma.InputJsonValue },
    });
    return this.get(org, month);
  }

  /**
   * Fecha o mês: salva os custos enviados, tira a foto e trava. Com pedidos
   * pendentes (sem nota, aguardando, parcial, nota a conferir), exige
   * `aceitarPendencias: true` — a foto registra o que estava pendente.
   */
  async close(org: string, userId: string, monthRaw: string, rawCustos: unknown, aceitarPendencias: boolean) {
    const month = assertMonth(monthRaw);
    const cur = await this.prisma.fiscalPeriodClose.findUnique({
      where: { uq_fiscal_period_org_month: { organizationId: org, month } },
      select: { status: true, custos: true },
    });
    if (cur?.status === 'CLOSED') throw new BadRequestException(`${mesLabel(month)} já está fechado.`);
    let custos: PeriodCustos;
    try {
      custos = rawCustos !== undefined ? sanitizeCustos(rawCustos) : this.readCustos(cur?.custos) ?? emptyCustos();
    } catch (e: any) {
      throw new BadRequestException(e.message);
    }
    const vig = await this.taxasDoMes(org, month);
    if (vig) custos.taxas = vig.taxas; // a foto guarda as taxas vigentes no fechamento
    const { base, pendencias } = await this.base(org, month);
    const totalPend = pendencias.semNota + pendencias.aguardando + pendencias.parciais + pendencias.notasConferir;
    if (totalPend > 0 && !aceitarPendencias) {
      throw new BadRequestException(
        `${mesLabel(month)} ainda tem ${totalPend} pendência(s) (pedidos sem nota, parciais ou notas a conferir). Confirme para fechar assim mesmo.`,
      );
    }
    const resultado = computeResultado(base, custos);
    const now = new Date();
    const snapshot = { base, custos, resultado, pendencias, fechadoEm: now.toISOString() };
    await this.prisma.fiscalPeriodClose.upsert({
      where: { uq_fiscal_period_org_month: { organizationId: org, month } },
      create: {
        organizationId: org,
        month,
        status: 'CLOSED',
        custos: custos as unknown as Prisma.InputJsonValue,
        snapshot: snapshot as unknown as Prisma.InputJsonValue,
        closedAt: now,
        closedById: userId,
      },
      update: {
        status: 'CLOSED',
        custos: custos as unknown as Prisma.InputJsonValue,
        snapshot: snapshot as unknown as Prisma.InputJsonValue,
        closedAt: now,
        closedById: userId,
      },
    });
    this.logger.log(`fechamento período FECHADO org=${org} mes=${month} resultado=${resultado.totais.resultado} por=${userId}`);
    return this.get(org, month);
  }

  /** Reabre para edição (só o dono — o controller já exige OWNER). A foto antiga é descartada. */
  async reopen(org: string, userId: string, monthRaw: string) {
    const month = assertMonth(monthRaw);
    const cur = await this.prisma.fiscalPeriodClose.findUnique({
      where: { uq_fiscal_period_org_month: { organizationId: org, month } },
      select: { status: true },
    });
    if (cur?.status !== 'CLOSED') throw new BadRequestException(`${mesLabel(month)} não está fechado.`);
    await this.prisma.fiscalPeriodClose.update({
      where: { uq_fiscal_period_org_month: { organizationId: org, month } },
      data: { status: 'OPEN', snapshot: Prisma.DbNull, reopenedAt: new Date(), reopenedById: userId },
    });
    this.logger.log(`fechamento período REABERTO org=${org} mes=${month} por=${userId}`);
    return this.get(org, month);
  }

  /** Status de vários meses (selo no seletor de mês / faixa da tela). */
  async statusOf(org: string, month: string) {
    const row = await this.prisma.fiscalPeriodClose.findUnique({
      where: { uq_fiscal_period_org_month: { organizationId: org, month } },
      select: { status: true, closedAt: true },
    });
    return { status: (row?.status ?? 'OPEN') as 'OPEN' | 'CLOSED', closedAt: row?.closedAt ?? null };
  }

  // ── internos ────────────────────────────────────────────────────────

  private readCustos(json: unknown): PeriodCustos | null {
    if (!json || typeof json !== 'object' || !Object.keys(json as object).length) return null;
    try {
      return sanitizeCustos(json);
    } catch {
      return null;
    }
  }

  /** Taxas do último mês anterior que as tem cadastradas. */
  /** Taxas cadastradas em "Configurar" que valem no mês (vigência), ou null. */
  private async taxasDoMes(org: string, month: string): Promise<{ taxas: PeriodTaxas; desde: string } | null> {
    const cfg = await this.prisma.fiscalCloseConfig.findUnique({ where: { organizationId: org }, select: { taxas: true } });
    const v = taxasVigentes(readVigencias(cfg?.taxas), month);
    return v ? { taxas: { pix: v.pix, boleto: v.boleto, credito: [...v.credito] }, desde: v.desde } : null;
  }

  private async taxasAnteriores(org: string, month: string): Promise<{ month: string; taxas: PeriodTaxas } | null> {
    const rows = await this.prisma.fiscalPeriodClose.findMany({
      where: { organizationId: org, month: { lt: month } },
      orderBy: { month: 'desc' },
      take: 24,
      select: { month: true, custos: true },
    });
    for (const r of rows) {
      try {
        const t = sanitizeTaxas((r.custos as any)?.taxas);
        if (hasTaxas(t)) return { month: r.month, taxas: t };
      } catch {
        /* taxas inválidas salvas — ignora esse mês */
      }
    }
    return null;
  }

  /** Comissão do mês por vendedor (tela Comissões) — salário começa em 0. */
  private async vendedoresSugeridos(org: string, month: string): Promise<PeriodCustos['vendedores']> {
    const rep = await this.commissions.report(org, month);
    return rep.rows
      .filter((r) => r.vendedor !== 'Sem vendedor' && (r.calc || r.pedidos > 0))
      .map((r) => ({ vendedor: r.vendedor, comissao: r2(r.calc?.total ?? 0), salario: 0 }));
  }

  /** Números do mês ao vivo + pendências que impedem um fechamento "limpo". */
  private async base(org: string, month: string): Promise<{
    base: PeriodBase;
    pagamentos: {
      porForma: Array<{ forma: string; valor: number; pedidos: number }>;
      semComprovante: { pedidos: number; valor: number };
      pedidos: Array<{
        pedidoId: string;
        pedido: string | null;
        cliente: string | null;
        data: Date | null;
        venda: number;
        comprovante: 'sem' | 'parcial' | 'confere' | 'excedente' | 'na';
        invalidos: number;
        pagamentos: PagamentoLinha[];
      }>;
    };
    pendencias: { semNota: number; aguardando: number; parciais: number; notasConferir: number; dispensados: number; valorSemCusto: number };
  }> {
    const { from, to } = monthRange(month);
    const cfg = await this.prisma.fiscalCloseConfig.findUnique({ where: { organizationId: org }, select: { staleDays: true } });
    const staleDays = cfg?.staleDays ?? 20;
    const docs = await this.prisma.tinyDocument.findMany({
      where: { ...VENDA_DIRETA, organizationId: org, data: { gte: from, lte: to } },
      take: 5000,
      select: {
        ...DOC_SELECT,
        valorFrete: true,
        valorProdutos: true,
        freteCheckedAt: true,
        freteValorRef: true,
        fiscalReview: { select: ORDER_REVIEW_SELECT },
        fiscalInvoices: ORDER_INVOICES_SELECT,
        fiscalAdjustments: ORDER_ADJ_SELECT,
        clienteNome: true,
        receipts: {
          select: { id: true, url: true, fileName: true, valor: true, metodo: true, parcelas: true, ehComprovante: true, statusExtracao: true, observacao: true },
          orderBy: { createdAt: 'asc' },
        },
      },
      orderBy: [{ data: 'asc' }, { numero: 'asc' }],
    });
    const now = Date.now();
    // Pagamentos (comprovantes anexados nos pedidos): forma, parcelas e valor.
    const porForma: Record<string, number> = {};
    const pedidosPorForma: Record<string, number> = {};
    let semComprovante = 0;
    let valorSemComprovante = 0;
    const pedidosPg: Array<{
      pedidoId: string;
      pedido: string | null;
      cliente: string | null;
      data: Date | null;
      venda: number;
      comprovante: 'sem' | 'parcial' | 'confere' | 'excedente' | 'na';
      invalidos: number;
      pagamentos: PagamentoLinha[];
    }> = [];
    let faturamento = 0;
    let frete = 0;
    let fretePendentes = 0;
    let custoNotas = 0;
    let abatimentos = 0;
    let semNota = 0;
    let aguardando = 0;
    let parciais = 0;
    let notasConferir = 0;
    let dispensados = 0;
    let valorSemCusto = 0;
    for (const d of docs) {
      const venda = num(d.valor);
      faturamento += venda;
      const validos = d.receipts.filter((r) => r.ehComprovante !== false);
      const soma = validos.reduce((s, r) => s + num(r.valor), 0);
      const pagamentos = validos.map((r) => {
        // Valor não lido do arquivo: com 1 comprovante só, vale o valor do pedido.
        const lido = r.valor != null;
        const valor = lido ? num(r.valor) : validos.length === 1 ? venda : 0;
        const forma = formaKey(r.metodo, r.parcelas);
        return {
          receiptId: r.id,
          forma,
          parcelas: r.parcelas ?? null,
          valor: r2(valor),
          valorLido: lido,
          motivo: forma === 'desconhecido' ? motivoNaoIdentificada(r.statusExtracao) : null,
          observacao: r.observacao,
          url: r.url,
          fileName: r.fileName,
        };
      });
      const formasDoPedido = new Set<string>();
      for (const p of pagamentos) {
        porForma[p.forma] = r2((porForma[p.forma] ?? 0) + p.valor);
        formasDoPedido.add(p.forma);
      }
      for (const f of formasDoPedido) pedidosPorForma[f] = (pedidosPorForma[f] ?? 0) + 1;
      if (!validos.length) {
        semComprovante++;
        valorSemComprovante += venda;
      }
      pedidosPg.push({
        pedidoId: d.id,
        pedido: d.numero,
        cliente: d.clienteNome,
        data: d.data,
        venda: r2(venda),
        comprovante: comprovanteStatus('PEDIDO', venda, validos.length, soma),
        invalidos: d.receipts.length - validos.length,
        pagamentos,
      });
      // Frete só vale quando apurado PARA O VALOR ATUAL do pedido (mesma regra de Comissões).
      const apurado = d.freteCheckedAt != null && d.valorProdutos != null && d.freteValorRef != null && num(d.freteValorRef) === venda;
      if (apurado) frete += num(d.valorFrete);
      else fretePendentes++;
      if (d.fiscalInvoices.length) {
        const c = orderCost(d);
        custoNotas += c.custoNotas;
        abatimentos += c.abatimentos;
        if (orderInvoicing(d).fat?.status === 'parcial') parciais++;
        notasConferir += d.fiscalInvoices.filter((n) => n.status === 'divergente').length;
      } else if (d.fiscalReview?.noInvoiceNeeded) {
        dispensados++;
      } else {
        valorSemCusto += venda;
        const dias = d.data ? (now - d.data.getTime()) / DAY : 0;
        if (dias >= staleDays) semNota++;
        else aguardando++;
      }
    }
    return {
      base: {
        faturamento: r2(faturamento),
        pedidos: docs.length,
        custoNotas: r2(custoNotas),
        abatimentos: r2(abatimentos),
        frete: r2(frete),
        fretePendentes,
        porForma,
      },
      pagamentos: {
        porForma: Object.entries(porForma)
          .map(([forma, valor]) => ({ forma, valor, pedidos: pedidosPorForma[forma] ?? 0 }))
          .sort((a, b) => b.valor - a.valor),
        semComprovante: { pedidos: semComprovante, valor: r2(valorSemComprovante) },
        pedidos: pedidosPg,
      },
      pendencias: { semNota, aguardando, parciais, notasConferir, dispensados, valorSemCusto: r2(valorSemCusto) },
    };
  }
}
