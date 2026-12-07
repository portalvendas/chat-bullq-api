import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { TinyService } from '../tiny-erp/tiny.service';
import { PeriodLockService, mesLabel } from './period-lock.service';
import { faturamento, somaQuantidades, type Faturamento } from './invoicing-status.util';
import { conferirItens, type ConferenciaItens, type NotaItem, type PedidoItem } from './item-match.util';
import { sugerir, type Sugestao, type SugestaoCandidato, type SugestaoNota } from './suggest.util';
import { isZip, readZipEntries, ZipReadError } from './zip-reader.util';
import { readVigencias, sanitizeVigencia, upsertVigencia, type TaxaVigencia } from './period-result.util';
import { nameMatches, NfeParseError, parseNfeDetail, parseNfeXml, type NfeDetail, type OrderRef, type ParsedNfe } from './nfe-parser.util';

/** Situações do Tiny que não são venda efetiva. */
const EXCLUIDOS = ['Cancelada', 'Dados Incompletos', 'Removido'];
/** Início padrão do controle de "pedido sem nota" (decidido: 01/09/2026, BRT). */
const DEFAULT_START = new Date('2026-09-01T03:00:00.000Z');
const DEFAULT_STALE_DAYS = 20;
const MAX_UPLOAD_XMLS = 3000;
/** Pedido parcial sem nota nova há N+ dias = destacar para cobrar a fábrica (~tempo de fabricação). */
const PARTIAL_ALERT_DAYS = 10;
const DAY_MS = 86400000;

type InvoiceStatus = 'vinculada' | 'divergente' | 'sem_vinculo' | 'ignorada';

interface MatchResult {
  tinyDocumentId: string | null;
  status: InvoiceStatus;
  alerta: string | null;
}

export interface UploadReport {
  arquivos: number;
  notas: number;
  novas: number;
  atualizadas: number;
  vinculadas: number;
  divergentes: number;
  semVinculo: number;
  erros: Array<{ arquivo: string; erro: string }>;
}

const r2 = (n: number) => Math.round(n * 100) / 100;
const num = (v: unknown) => (v == null ? 0 : Number(v) || 0);
const fmtDia = (d: Date | null | undefined) =>
  d ? d.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' }) : '—';

/**
 * FECHAMENTO DE FATURAS — notas fiscais do fornecedor (XML da fábrica) ×
 * pedidos de venda do CRM (Tiny).
 *
 * 1) Upload de ZIP (ou XML avulso): cada NF-e é lida, salva (idempotente pela
 *    chave de acesso) e vinculada ao pedido citado na observação da nota.
 * 2) Notas sem vínculo ou com divergência ficam listadas COM a observação do
 *    que conferir; o admin vincula à mão, ignora ou corrige.
 * 3) Pedidos de venda direta com N dias (padrão 20) sem nota ficam listados
 *    com observação; o admin pode marcar "não precisa de NF".
 * 4) Para cada pedido com nota: venda × custo da(s) nota(s) = margem.
 *
 * Acesso: só o dono da conta (controller com @Roles(OWNER)).
 */
@Injectable()
export class FiscalCloseService {
  private readonly logger = new Logger(FiscalCloseService.name);

  /** Orgs com leitura de itens do Tiny em andamento (evita rodadas paralelas). */
  private readonly itemsSyncRunning = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly tiny: TinyService,
    private readonly lock: PeriodLockService,
  ) {}

  /**
   * Vínculo automático respeitando o mês fechado: nota que cita pedido de mês
   * FECHADO fica sem vínculo, com aviso (a foto do fechamento não muda sozinha).
   */
  private async matchOpen(org: string, refs: OrderRef[], statusSefaz: string | null): Promise<MatchResult> {
    const m = await this.match(org, refs, statusSefaz);
    if (!m.tinyDocumentId) return m;
    const closed = await this.lock.closedMonthOfOrder(org, m.tinyDocumentId);
    if (!closed) return m;
    return {
      tinyDocumentId: null,
      status: 'sem_vinculo',
      alerta: `A nota cita um pedido de ${mesLabel(closed)}, mês já fechado. Para vincular, reabra o fechamento desse mês.`,
    };
  }

  // ── Itens do pedido (faturamento parcial) ────────────────────────────

  /**
   * Dispara, sem bloquear a resposta, a leitura dos itens dos pedidos que têm
   * nota vinculada (para saber se a fábrica já faturou tudo). Uma rodada por
   * org de cada vez; o que faltar fica para a próxima chamada.
   */
  private kickItemsSync(org: string) {
    if (this.itemsSyncRunning.has(org)) return;
    this.itemsSyncRunning.add(org);
    this.syncOrderItems(org)
      .catch((e) => this.logger.warn(`fechamento: leitura de itens falhou org=${org}: ${e?.message ?? e}`))
      .finally(() => this.itemsSyncRunning.delete(org));
  }

  /**
   * Lê do Tiny os itens dos pedidos com nota vinculada ainda sem snapshot (ou
   * cujo valor mudou desde a leitura). Falha numa leitura → espera 6h para
   * tentar o mesmo pedido de novo. @returns quantos pedidos foram lidos.
   */
  async syncOrderItems(org: string, limit = 40): Promise<number> {
    const pend = await this.prisma.$queryRaw<Array<{ id: string; valor: Prisma.Decimal | null }>>`
      SELECT d.id, d.valor
      FROM tiny_documents d
      LEFT JOIN fiscal_order_reviews r ON r.tiny_document_id = d.id
      WHERE d.organization_id = ${org} AND d.kind = 'PEDIDO'
        AND EXISTS (SELECT 1 FROM fiscal_invoices f
                    WHERE f.tiny_document_id = d.id AND f.status IN ('vinculada', 'divergente'))
        AND (r.id IS NULL OR r.itens_checked_at IS NULL OR r.itens_valor_ref IS DISTINCT FROM d.valor)
        AND (r.itens_erro_em IS NULL OR r.itens_erro_em < now() - interval '6 hours')
      LIMIT ${limit}`;
    let ok = 0;
    for (const d of pend) {
      if (await this.ensureOrderItems(org, d.id, d.valor)) ok++;
    }
    if (pend.length) this.logger.log(`fechamento: itens lidos do Tiny org=${org} ${ok}/${pend.length}`);
    return ok;
  }

  /** Lê (e guarda) os itens de UM pedido no Tiny. true = leu; false = falhou. */
  private async ensureOrderItems(org: string, tinyDocumentId: string, valor: Prisma.Decimal | number | null): Promise<boolean> {
    try {
      const res = await this.tiny.getItems(org, tinyDocumentId);
      const itens = (res?.items ?? []).map((it: any) => ({
        descricao: it.descricao ?? null,
        sku: it.sku ?? null,
        quantidade: Number(it.quantidade) || 0,
      }));
      const data = {
        itensPedido: itens as unknown as Prisma.InputJsonValue,
        itensQtd: itens.reduce((s: number, it: { quantidade: number }) => s + it.quantidade, 0),
        itensValorRef: valor == null ? null : num(valor),
        itensCheckedAt: new Date(),
        itensErroEm: null,
      };
      await this.prisma.fiscalOrderReview.upsert({
        where: { tinyDocumentId },
        create: { organizationId: org, tinyDocumentId, ...data },
        update: data,
      });
      return true;
    } catch (e: any) {
      this.logger.warn(`fechamento: itens do pedido ${tinyDocumentId} não lidos (org ${org}): ${e?.message ?? e}`);
      await this.prisma.fiscalOrderReview
        .upsert({
          where: { tinyDocumentId },
          create: { organizationId: org, tinyDocumentId, itensErroEm: new Date() },
          update: { itensErroEm: new Date() },
        })
        .catch(() => undefined);
      return false;
    }
  }

  // ── Upload ─────────────────────────────────────────────────────────────

  /**
   * Processa um ZIP com XMLs (ou um XML só). Reenviar o mesmo arquivo não
   * duplica nada: a nota é atualizada e o vínculo MANUAL/ignorada é mantido.
   * @example → { arquivos: 28, notas: 28, novas: 28, vinculadas: 26, divergentes: 1, semVinculo: 1, erros: [] }
   */
  async upload(
    org: string,
    userId: string,
    file: { buffer: Buffer; originalname?: string },
  ): Promise<UploadReport> {
    const name = file.originalname || 'arquivo';
    let xmls: Array<{ name: string; content: string }>;
    try {
      if (isZip(file.buffer)) {
        xmls = readZipEntries(file.buffer, { only: /\.xml$/i, maxEntries: MAX_UPLOAD_XMLS }).map((e) => ({
          name: e.name,
          content: e.data.toString('utf8'),
        }));
      } else {
        const content = file.buffer.toString('utf8');
        if (!/<\s*(\w+:)?(nfeProc|NFe)\b/.test(content)) {
          throw new BadRequestException('Envie um arquivo .zip com XMLs de NF-e ou um XML de NF-e');
        }
        xmls = [{ name, content }];
      }
    } catch (err: any) {
      if (err instanceof ZipReadError) throw new BadRequestException(err.message);
      throw err;
    }
    if (!xmls.length) throw new BadRequestException('Nenhum XML encontrado no arquivo');

    const rep: UploadReport = {
      arquivos: xmls.length,
      notas: 0,
      novas: 0,
      atualizadas: 0,
      vinculadas: 0,
      divergentes: 0,
      semVinculo: 0,
      erros: [],
    };

    for (const x of xmls) {
      let nfe: ParsedNfe;
      try {
        nfe = parseNfeXml(x.content);
      } catch (err: any) {
        rep.erros.push({ arquivo: x.name, erro: err instanceof NfeParseError ? err.message : 'XML ilegível' });
        continue;
      }
      try {
        const r = await this.saveInvoice(org, userId, nfe, x.name, x.content);
        rep.notas++;
        if (r.created) rep.novas++;
        else rep.atualizadas++;
        if (r.status === 'vinculada') rep.vinculadas++;
        else if (r.status === 'divergente') rep.divergentes++;
        else if (r.status === 'sem_vinculo') rep.semVinculo++;
      } catch (err: any) {
        this.logger.warn(`fechamento: falha ao salvar NF ${nfe.chave} (${x.name}): ${err?.message ?? err}`);
        rep.erros.push({ arquivo: x.name, erro: 'Falha ao salvar a nota' });
      }
    }
    this.logger.log(
      `fechamento org=${org} arquivo=${name} notas=${rep.notas} novas=${rep.novas} vinculadas=${rep.vinculadas} divergentes=${rep.divergentes} sem_vinculo=${rep.semVinculo} erros=${rep.erros.length}`,
    );
    this.kickItemsSync(org);
    return rep;
  }

  private async saveInvoice(
    org: string,
    userId: string,
    nfe: ParsedNfe,
    fileName: string,
    xml: string,
  ): Promise<{ created: boolean; status: InvoiceStatus }> {
    const existing = await this.prisma.fiscalInvoice.findUnique({
      where: { uq_fiscal_invoice_org_chave: { organizationId: org, chave: nfe.chave } },
      select: { id: true, status: true, matchedBy: true, tinyDocumentId: true },
    });
    const data = {
      numero: nfe.numero,
      serie: nfe.serie,
      emissao: nfe.emissao,
      emitenteCnpj: nfe.emitenteCnpj,
      emitenteNome: nfe.emitenteNome,
      destinatarioDoc: nfe.destinatarioDoc,
      destinatarioNome: nfe.destinatarioNome,
      valorTotal: nfe.valorTotal as any,
      valorProdutos: nfe.valorProdutos as any,
      valorFrete: nfe.valorFrete as any,
      statusSefaz: nfe.statusSefaz,
      observacao: nfe.observacao,
      refs: nfe.refs as unknown as Prisma.InputJsonValue,
      itens: nfe.itens as unknown as Prisma.InputJsonValue,
      fileName,
      xml,
    };
    // Decisão do admin (vínculo manual ou "ignorar") nunca é desfeita pelo reenvio.
    const keepDecision = existing && (existing.matchedBy === 'manual' || existing.status === 'ignorada');
    if (keepDecision) {
      await this.prisma.fiscalInvoice.update({ where: { id: existing!.id }, data });
      return { created: false, status: existing!.status as InvoiceStatus };
    }
    const m = await this.matchOpen(org, nfe.refs, nfe.statusSefaz);
    const matchData = {
      status: m.status,
      alerta: m.alerta,
      tinyDocumentId: m.tinyDocumentId,
      matchedBy: m.tinyDocumentId ? 'auto' : null,
    };
    if (existing) {
      await this.prisma.fiscalInvoice.update({ where: { id: existing.id }, data: { ...data, ...matchData } });
      return { created: false, status: m.status };
    }
    await this.prisma.fiscalInvoice.create({ data: { organizationId: org, chave: nfe.chave, ...data, ...matchData } });
    return { created: true, status: m.status };
  }

  // ── Vínculo automático ────────────────────────────────────────────────

  /**
   * Vincula pelo NÚMERO do pedido citado na nota e confere o NOME do cliente.
   *  - não achou o número → sem_vinculo (com observação);
   *  - achou, nome confere → vinculada;
   *  - achou, nome diferente / pedido cancelado / nota não autorizada /
   *    mais de um pedido citado → divergente (vinculada, mas para conferir).
   * Número que existe em mais de uma empresa (conta do Tiny): desempata pelo nome.
   */
  private async match(org: string, refs: OrderRef[], statusSefaz: string | null): Promise<MatchResult> {
    const avisos: string[] = [];
    if (statusSefaz && statusSefaz !== '100') {
      avisos.push(`Nota não autorizada na SEFAZ (status ${statusSefaz}).`);
    }
    if (!refs.length) {
      return {
        tinyDocumentId: null,
        status: 'sem_vinculo',
        alerta: ['Observação da nota sem número de pedido — vincule manualmente.', ...avisos].join(' '),
      };
    }

    let found: { doc: DocLite; ref: OrderRef } | null = null;
    const naoAchados: string[] = [];
    const outros: string[] = [];
    for (const ref of refs) {
      const cands = await this.prisma.tinyDocument.findMany({
        where: { organizationId: org, kind: 'PEDIDO', numero: ref.numero, situacao: { not: 'Removido' } },
        select: DOC_SELECT,
      });
      let doc: DocLite | null = null;
      if (cands.length === 1) doc = cands[0];
      else if (cands.length > 1) {
        const byName = cands.filter((c) => nameMatches(ref.nome, c.clienteNome) === true);
        if (byName.length === 1) doc = byName[0];
        else {
          avisos.push(
            `Pedido ${ref.numero} existe em mais de uma empresa e o nome não desempata — escolha o pedido certo.`,
          );
          continue;
        }
      }
      if (!doc) {
        naoAchados.push(`${ref.numero}${ref.nome ? ` (${ref.nome})` : ''}`);
        continue;
      }
      if (!found) found = { doc, ref };
      else if (found.doc.id !== doc.id) outros.push(ref.numero);
    }

    if (!found) {
      return {
        tinyDocumentId: null,
        status: 'sem_vinculo',
        alerta: [
          naoAchados.length
            ? `Pedido ${naoAchados.join(', ')} não encontrado no CRM — pode ainda não ter sincronizado do Tiny ou o número na nota está errado.`
            : null,
          ...avisos,
        ]
          .filter(Boolean)
          .join(' '),
      };
    }

    const { doc, ref } = found;
    if (nameMatches(ref.nome, doc.clienteNome) === false) {
      avisos.push(`Nome na nota (${ref.nome}) diferente do cliente do pedido (${doc.clienteNome ?? '—'}).`);
    }
    if (doc.situacao && EXCLUIDOS.includes(doc.situacao)) {
      avisos.push(`Pedido ${doc.numero} está "${doc.situacao}" no Tiny.`);
    }
    if (outros.length) avisos.push(`A nota também cita o(s) pedido(s) ${outros.join(', ')}.`);
    return {
      tinyDocumentId: doc.id,
      status: avisos.length ? 'divergente' : 'vinculada',
      alerta: avisos.length ? avisos.join(' ') : null,
    };
  }

  /**
   * Re-tenta o vínculo das notas sem pedido (o pedido pode ter chegado do Tiny
   * depois do upload). Só as automáticas — decisão manual não é tocada.
   */
  private async relinkPending(org: string): Promise<number> {
    const pend = await this.prisma.fiscalInvoice.findMany({
      where: { organizationId: org, status: 'sem_vinculo', matchedBy: null },
      select: { id: true, refs: true, statusSefaz: true },
      take: 300,
    });
    let n = 0;
    for (const p of pend) {
      const refs = (Array.isArray(p.refs) ? p.refs : []) as unknown as OrderRef[];
      if (!refs.length) continue;
      const m = await this.matchOpen(org, refs, p.statusSefaz);
      if (!m.tinyDocumentId) continue;
      await this.prisma.fiscalInvoice.update({
        where: { id: p.id },
        data: { status: m.status, alerta: m.alerta, tinyDocumentId: m.tinyDocumentId, matchedBy: 'auto' },
      });
      n++;
    }
    return n;
  }

  // ── Visão geral ───────────────────────────────────────────────────────

  /**
   * FECHAMENTO POR MÊS DO PEDIDO (competência da venda). O pedido é feito no
   * mês M e a fábrica fatura em até ~10 dias — muitas vezes já no mês M+1. Por
   * isso o fechamento de M junta os pedidos CRIADOS em M com as notas
   * vinculadas a eles, QUALQUER que seja o mês de emissão da nota.
   * O mês M fica pronto para fechar quando passou o prazo (fim do mês + N dias)
   * e não há pedido aguardando/sem nota.
   *
   * Em paralelo, a visão por EMISSÃO ("fatura da fábrica") lista as notas
   * emitidas em M — o que a fábrica cobra no mês — indicando o mês do pedido
   * de cada uma (notas de outubro de pedidos de setembro, por exemplo).
   *
   * `pendencias`: 'mes' (padrão) = notas a validar emitidas em M;
   *               'todas' = todas as notas a validar.
   */
  async overview(org: string, month?: string, opts?: { pendencias?: 'mes' | 'todas' }) {
    const relinked = await this.relinkPending(org).catch(() => 0);
    this.kickItemsSync(org);
    const cfg = await this.getConfig(org);
    const { from, to } = monthRange(month);
    const now = Date.now();
    const DAY = 86400000;
    const allPend = opts?.pendencias === 'todas';

    // 1) PEDIDOS DO MÊS (venda direta criada em M) × notas vinculadas (qualquer emissão).
    const docs = await this.prisma.tinyDocument.findMany({
      where: { ...VENDA_DIRETA, organizationId: org, data: { gte: from, lte: to } },
      orderBy: { data: 'asc' },
      take: 3000,
      select: {
        ...DOC_SELECT,
        vendedor: true,
        integration: { select: { label: true } },
        fiscalReview: { select: ORDER_REVIEW_SELECT },
        fiscalInvoices: ORDER_INVOICES_SELECT,
        fiscalAdjustments: ORDER_ADJ_SELECT,
      },
    });
    type PedStatus = 'com_nota' | 'parcial' | 'conferir' | 'aguardando' | 'sem_nota' | 'dispensado';
    const pedidos = docs.map((d) => {
      const venda = num(d.valor);
      // Custo = notas − abatimentos concedidos pela fábrica (nunca negativo).
      const { custoNotas, abatimentos, custo } = orderCost(d);
      const dias = d.data ? Math.floor((now - d.data.getTime()) / DAY) : null;
      let status: PedStatus;
      // Faturamento parcial: itens do pedido (Tiny) × itens das notas (total e item a item).
      const { fat, faltando } = orderInvoicing(d);
      if (d.fiscalInvoices.length) {
        status = d.fiscalInvoices.some((n) => n.status === 'divergente')
          ? 'conferir'
          : fat?.status === 'parcial'
            ? 'parcial'
            : 'com_nota';
      } else if (d.fiscalReview?.noInvoiceNeeded) status = 'dispensado';
      else status = dias != null && dias >= cfg.staleDays ? 'sem_nota' : 'aguardando';
      const temNota = d.fiscalInvoices.length > 0;
      return {
        pedidoId: d.id,
        pedido: d.numero,
        empresa: d.integration?.label ?? null,
        cliente: d.clienteNome,
        vendedor: d.vendedor,
        data: d.data,
        dias,
        venda: r2(venda),
        custo: temNota ? r2(custo) : null,
        /** Soma das notas (antes dos abatimentos). */
        custoNotas: temNota ? r2(custoNotas) : null,
        abatimentos: r2(abatimentos),
        ajustes: d.fiscalAdjustments.map(adjOut),
        margem: temNota ? r2(venda - custo) : null,
        margemPct: temNota && venda > 0 ? Math.round(((venda - custo) / venda) * 1000) / 10 : null,
        notas: d.fiscalInvoices.map((n) => ({
          id: n.id,
          numero: n.numero,
          emissao: n.emissao,
          valor: r2(num(n.valorTotal)),
          // Nota emitida em outro mês que não o do pedido (normal: fatura no mês seguinte).
          outroMes: !!n.emissao && monthKey(n.emissao) !== monthKey(d.data ?? n.emissao),
        })),
        status,
        faturamento: fat,
        /** O que falta faturar, item a item (só quando a conferência é confiável). */
        itensFaltando: faltando,
        /** Parcial: margem só com as notas que chegaram — fica fora da margem do mês. */
        margemProvisoria: fat?.status === 'parcial',
        observacao:
          fat?.status === 'parcial'
            ? parcialTexto(fat, faltando)
            : status === 'sem_nota'
            ? `Pedido de ${fmtDia(d.data)} há ${dias} dias sem nota fiscal do fornecedor.`
            : status === 'aguardando'
              ? `Dentro do prazo de faturamento (${dias ?? 0} de ${cfg.staleDays} dias).`
              : null,
        nota: d.fiscalReview?.nota ?? null,
      };
    });

    const sumBy = (xs: typeof pedidos, f: (p: (typeof pedidos)[number]) => number) => r2(xs.reduce((s, p) => s + f(p), 0));
    // Margem do mês = só pedidos com faturamento COMPLETO (parcial fica de fora até completar).
    const parciais = pedidos.filter((p) => p.faturamento?.status === 'parcial');
    const comNota = pedidos.filter(
      (p) => (p.status === 'com_nota' || p.status === 'conferir') && p.faturamento?.status !== 'parcial',
    );
    const aguardando = pedidos.filter((p) => p.status === 'aguardando');
    const semNotaMes = pedidos.filter((p) => p.status === 'sem_nota');
    const dispensados = pedidos.filter((p) => p.status === 'dispensado');
    const vendaComNota = sumBy(comNota, (p) => p.venda);
    const custo = sumBy(comNota, (p) => p.custo ?? 0);
    const base = pedidos.length - dispensados.length;
    // Prazo para fechar M: fim do mês + N dias (tempo de fabricação/faturamento).
    const prazo = new Date(to.getTime() + cfg.staleDays * DAY);
    const fechamento = {
      prazo,
      prazoPassou: now > prazo.getTime(),
      pronto: now > prazo.getTime() && aguardando.length === 0 && semNotaMes.length === 0 && parciais.length === 0,
    };

    // 2) Notas a validar (sem vínculo / conferir): emitidas em M, ou todas.
    const pendentes = await this.prisma.fiscalInvoice.findMany({
      where: {
        organizationId: org,
        status: { in: ['sem_vinculo', 'divergente'] },
        ...(allPend ? {} : { emissao: { gte: from, lte: to } }),
      },
      orderBy: [{ emissao: 'desc' }],
      take: 500,
      select: { ...INVOICE_LIST_SELECT, itens: true, tinyDocument: { select: DOC_SELECT } },
    });
    // Sugestão de pedido para as notas SEM vínculo (1 clique para vincular).
    // (limite de 60 notas por carga: o diálogo de vínculo calcula sob demanda para as demais)
    const semVinculo = pendentes.filter((n) => n.status === 'sem_vinculo').slice(0, 60);
    const sugestoes = semVinculo.length
      ? await this.suggestionsFor(org, semVinculo, 3).catch((e) => {
          this.logger.warn(`fechamento: sugestões falharam org=${org}: ${e?.message ?? e}`);
          return new Map<string, Sugestao[]>();
        })
      : new Map<string, Sugestao[]>();

    // 2b) FATURAMENTO PARCIAL de todos os meses (desde a data de início) — fila de trabalho.
    const parciaisTodos = await this.partialQueue(org, cfg.startDate, now);

    // 3) Pedidos sem nota de TODOS os meses (desde a data de início) — fila de trabalho.
    const limite = new Date(now - cfg.staleDays * DAY);
    const semNota = await this.prisma.tinyDocument.findMany({
      where: {
        ...VENDA_DIRETA,
        organizationId: org,
        data: { gte: cfg.startDate, lte: limite },
        fiscalInvoices: { none: { status: { in: ['vinculada', 'divergente'] } } },
        OR: [{ fiscalReview: null }, { fiscalReview: { noInvoiceNeeded: false } }],
      },
      orderBy: { data: 'asc' },
      take: 1000,
      select: {
        ...DOC_SELECT,
        vendedor: true,
        integration: { select: { label: true } },
        fiscalReview: { select: { nota: true } },
      },
    });

    // 4) FATURA DA FÁBRICA: notas EMITIDAS em M (o que o fornecedor cobra no mês).
    const notasMes = await this.prisma.fiscalInvoice.findMany({
      where: { organizationId: org, emissao: { gte: from, lte: to } },
      orderBy: { emissao: 'desc' },
      select: { ...INVOICE_LIST_SELECT, tinyDocument: { select: DOC_SELECT } },
    });
    const keyM = monthKey(from);
    const valorFatura = notasMes.reduce((s, n) => s + num(n.valorTotal), 0);
    // Abatimentos: descontados na fatura DESTE mês e ainda a abater (todos os meses).
    const [abatidosMes, creditosPendentes] = await Promise.all([
      this.prisma.fiscalCostAdjustment.findMany({
        where: { organizationId: org, abatidoMes: keyM },
        orderBy: { createdAt: 'asc' },
        select: ADJ_LIST_SELECT,
      }),
      this.prisma.fiscalCostAdjustment.findMany({
        where: { organizationId: org, abatidoMes: null },
        orderBy: { createdAt: 'asc' },
        select: ADJ_LIST_SELECT,
      }),
    ]);
    const valorAbatidoMes = abatidosMes.reduce((s, a) => s + num(a.valor), 0);
    const doMesAnterior = notasMes.filter(
      (n) => n.tinyDocument?.data && monthKey(n.tinyDocument.data) < keyM,
    );

    const periodoRow = await this.prisma.fiscalPeriodClose.findUnique({
      where: { uq_fiscal_period_org_month: { organizationId: org, month: monthKey(from) } },
      select: { status: true, closedAt: true },
    });
    return {
      month: monthKey(from),
      /** Fechamento do período deste mês: CLOSED = travado para alterações. */
      periodo: { status: (periodoRow?.status ?? 'OPEN') as 'OPEN' | 'CLOSED', closedAt: periodoRow?.closedAt ?? null },
      config: { startDate: cfg.startDate, staleDays: cfg.staleDays },
      relinked,
      fechamento,
      totais: {
        // Mês do pedido (competência da venda)
        pedidosMes: pedidos.length,
        vendaMes: sumBy(pedidos, (p) => p.venda),
        pedidosComNota: comNota.length,
        vendaComNota,
        custo,
        margem: r2(vendaComNota - custo),
        margemPct: vendaComNota > 0 ? Math.round(((vendaComNota - custo) / vendaComNota) * 1000) / 10 : null,
        coberturaPct: base > 0 ? Math.round((comNota.length / base) * 1000) / 10 : null,
        aguardando: aguardando.length,
        valorAguardando: sumBy(aguardando, (p) => p.venda),
        parciais: parciais.length,
        valorParciais: sumBy(parciais, (p) => p.venda),
        semNotaMes: semNotaMes.length,
        valorSemNotaMes: sumBy(semNotaMes, (p) => p.venda),
        dispensados: dispensados.length,
        // Filas de trabalho
        notasAValidar: pendentes.length,
        parciaisTodos: parciaisTodos.length,
        parciaisAtrasados: parciaisTodos.filter((p) => p.atrasado).length,
        pedidosSemNota: semNota.length,
        valorPedidosSemNota: r2(semNota.reduce((s, d) => s + num(d.valor), 0)),
        // Mês de emissão (fatura da fábrica)
        notasMes: notasMes.length,
        valorNotasMes: r2(valorFatura),
        valorAbatidoMes: r2(valorAbatidoMes),
        /** Fatura da fábrica a pagar = notas emitidas no mês − abatimentos descontados nela. */
        valorAPagarMes: r2(valorFatura - valorAbatidoMes),
        creditosPendentes: creditosPendentes.length,
        valorCreditosPendentes: r2(creditosPendentes.reduce((s, a) => s + num(a.valor), 0)),
        notasDePedidosAnteriores: doMesAnterior.length,
        valorNotasDePedidosAnteriores: r2(doMesAnterior.reduce((s, n) => s + num(n.valorTotal), 0)),
      },
      pedidosDoMes: pedidos,
      notasAValidar: pendentes.map((n) => ({ ...this.invoiceOut(n), sugestoes: sugestoes.get(n.id) ?? [] })),
      parciais: parciaisTodos,
      parcialAlertaDias: PARTIAL_ALERT_DAYS,
      pedidosSemNota: semNota.map((d) => {
        const dias = d.data ? Math.floor((now - d.data.getTime()) / DAY) : null;
        return {
          pedidoId: d.id,
          pedido: d.numero,
          empresa: d.integration?.label ?? null,
          cliente: d.clienteNome,
          vendedor: d.vendedor,
          data: d.data,
          dias,
          valor: r2(num(d.valor)),
          situacao: d.situacao,
          observacao: `Pedido de ${fmtDia(d.data)} há ${dias ?? '?'} dias sem nota fiscal do fornecedor.`,
          nota: d.fiscalReview?.nota ?? null,
        };
      }),
      notasDoMes: notasMes.map((n) => this.invoiceOut(n)),
      creditos: {
        abatidosNoMes: abatidosMes.map(adjListOut),
        pendentes: creditosPendentes.map(adjListOut),
      },
    };
  }

  private invoiceOut(n: any) {
    const refs = (Array.isArray(n.refs) ? n.refs : []) as OrderRef[];
    return {
      id: n.id,
      numero: n.numero,
      serie: n.serie,
      emissao: n.emissao,
      emitente: n.emitenteNome,
      destinatario: n.destinatarioNome,
      valor: r2(num(n.valorTotal)),
      status: n.status,
      alerta: n.alerta,
      nota: n.nota,
      matchedBy: n.matchedBy,
      referencia: refs.map((r) => [r.nome, r.numero, r.transportadora].filter(Boolean).join(' ')).join(' · ') || null,
      /** Mês (AAAA-MM) do pedido vinculado — nota de outubro de pedido de setembro etc. */
      mesPedido: n.tinyDocument?.data ? monthKey(n.tinyDocument.data) : null,
      pedido: n.tinyDocument
        ? {
            id: n.tinyDocument.id,
            numero: n.tinyDocument.numero,
            cliente: n.tinyDocument.clienteNome,
            valor: r2(num(n.tinyDocument.valor)),
            data: n.tinyDocument.data,
            situacao: n.tinyDocument.situacao,
          }
        : null,
    };
  }

  // ── Ações do admin ───────────────────────────────────────────────────

  /** Vincula (ou desvincula, com null) uma nota a um pedido — decisão manual. */
  async linkInvoice(org: string, userId: string, id: string, body: { tinyDocumentId?: string | null; nota?: string | null }) {
    const inv = await this.prisma.fiscalInvoice.findFirst({
      where: { id, organizationId: org },
      select: { id: true, tinyDocumentId: true },
    });
    if (!inv) throw new NotFoundException('Nota não encontrada');
    let docId: string | null = null;
    if (body.tinyDocumentId) {
      const doc = await this.prisma.tinyDocument.findFirst({
        where: { id: body.tinyDocumentId, organizationId: org, kind: 'PEDIDO' },
        select: { id: true },
      });
      if (!doc) throw new BadRequestException('Pedido não encontrado');
      docId = doc.id;
    }
    // Tirar de um pedido de mês fechado ou pôr num deles altera o resultado congelado.
    await this.lock.assertOpen(org, [inv.tinyDocumentId, docId]);
    await this.prisma.fiscalInvoice.update({
      where: { id },
      data: {
        tinyDocumentId: docId,
        status: docId ? 'vinculada' : 'sem_vinculo',
        matchedBy: 'manual',
        alerta: docId ? null : 'Desvinculada manualmente.',
        ...(body.nota !== undefined ? { nota: body.nota?.trim() || null } : {}),
        validatedById: userId,
        validatedAt: new Date(),
      },
    });
    this.kickItemsSync(org);
    return { ok: true };
  }

  /**
   * Confirma uma divergência (mantém o vínculo, vira "vinculada"), ignora a
   * nota (não é de pedido de cliente) ou desfaz o "ignorar" (volta ao automático).
   */
  async reviewInvoice(
    org: string,
    userId: string,
    id: string,
    body: { acao: 'confirmar' | 'ignorar' | 'reabrir'; nota?: string | null },
  ) {
    const inv = await this.prisma.fiscalInvoice.findFirst({
      where: { id, organizationId: org },
      select: { id: true, tinyDocumentId: true, refs: true, statusSefaz: true },
    });
    if (!inv) throw new NotFoundException('Nota não encontrada');
    await this.lock.assertOpen(org, [inv.tinyDocumentId]);
    const nota = body.nota !== undefined ? { nota: body.nota?.trim() || null } : {};
    const who = { validatedById: userId, validatedAt: new Date() };
    if (body.acao === 'confirmar') {
      if (!inv.tinyDocumentId) throw new BadRequestException('Nota sem pedido: vincule antes de confirmar');
      await this.prisma.fiscalInvoice.update({ where: { id }, data: { status: 'vinculada', matchedBy: 'manual', ...nota, ...who } });
    } else if (body.acao === 'ignorar') {
      await this.prisma.fiscalInvoice.update({ where: { id }, data: { status: 'ignorada', tinyDocumentId: null, ...nota, ...who } });
    } else if (body.acao === 'reabrir') {
      const refs = (Array.isArray(inv.refs) ? inv.refs : []) as unknown as OrderRef[];
      const m = await this.matchOpen(org, refs, inv.statusSefaz);
      await this.prisma.fiscalInvoice.update({
        where: { id },
        data: {
          status: m.status,
          alerta: m.alerta,
          tinyDocumentId: m.tinyDocumentId,
          matchedBy: m.tinyDocumentId ? 'auto' : null,
          ...nota,
          validatedById: null,
          validatedAt: null,
        },
      });
    } else {
      throw new BadRequestException('Ação inválida');
    }
    return { ok: true };
  }

  /** Pedido sem nota: "não precisa de NF" (sai da lista) e/ou observação do admin. */
  async reviewOrder(
    org: string,
    userId: string,
    tinyDocumentId: string,
    body: { noInvoiceNeeded?: boolean; nota?: string | null; invoicingComplete?: boolean | null },
  ) {
    const doc = await this.prisma.tinyDocument.findFirst({
      where: { id: tinyDocumentId, organizationId: org, kind: 'PEDIDO' },
      select: { id: true },
    });
    if (!doc) throw new NotFoundException('Pedido não encontrado');
    // Observação é livre; o que muda o custo/pendência do mês respeita a trava.
    if (body.noInvoiceNeeded !== undefined || body.invoicingComplete !== undefined) {
      await this.lock.assertOpen(org, [doc.id]);
    }
    const data = {
      ...(body.noInvoiceNeeded !== undefined ? { noInvoiceNeeded: !!body.noInvoiceNeeded } : {}),
      ...(body.nota !== undefined ? { nota: body.nota?.trim() || null } : {}),
      // true = faturamento completo; false = aguardar outra nota; null = automático.
      ...(body.invoicingComplete !== undefined ? { invoicingComplete: body.invoicingComplete } : {}),
      reviewedById: userId,
      reviewedAt: new Date(),
    };
    await this.prisma.fiscalOrderReview.upsert({
      where: { tinyDocumentId },
      create: { organizationId: org, tinyDocumentId, ...data },
      update: data,
    });
    return { ok: true };
  }

  // ── Abatimentos de custo (concedidos pela fábrica) ───────────────────

  /**
   * Registra um abatimento no pedido: reduz o custo (margem). `abatidoMes`
   * (AAAA-MM) = mês da fatura em que a fábrica já descontou; vazio = a abater.
   * Ex.: { valor: 450, motivo: 'NF 20929 com produto diferente — crédito na próxima fatura' }
   */
  async addAdjustment(
    org: string,
    userId: string,
    tinyDocumentId: string,
    body: { valor?: number; motivo?: string; abatidoMes?: string | null },
  ) {
    const doc = await this.prisma.tinyDocument.findFirst({
      where: { id: tinyDocumentId, organizationId: org, kind: 'PEDIDO' },
      select: { id: true },
    });
    if (!doc) throw new NotFoundException('Pedido não encontrado');
    await this.lock.assertOpen(org, [doc.id]);
    const data = validateAdjustment(body, true);
    const adj = await this.prisma.fiscalCostAdjustment.create({
      data: {
        organizationId: org,
        tinyDocumentId,
        valor: data.valor!,
        motivo: data.motivo!,
        abatidoMes: data.abatidoMes ?? null,
        createdById: userId,
      },
      select: ORDER_ADJ_SELECT.select,
    });
    this.logger.log(`fechamento: abatimento org=${org} pedido=${tinyDocumentId} valor=${data.valor} por=${userId}`);
    return adjOut(adj);
  }

  /** Altera valor/motivo ou marca em qual fatura (mês) foi abatido (null = a abater). */
  async updateAdjustment(org: string, id: string, body: { valor?: number; motivo?: string; abatidoMes?: string | null }) {
    const cur = await this.prisma.fiscalCostAdjustment.findFirst({
      where: { id, organizationId: org },
      select: { id: true, tinyDocumentId: true },
    });
    if (!cur) throw new NotFoundException('Abatimento não encontrado');
    const data = validateAdjustment(body, false);
    // Marcar em qual fatura foi descontado é livre; valor/motivo mudam o custo do mês.
    if (data.valor !== undefined || data.motivo !== undefined) await this.lock.assertOpen(org, [cur.tinyDocumentId]);
    const adj = await this.prisma.fiscalCostAdjustment.update({
      where: { id },
      data: {
        ...(data.valor !== undefined ? { valor: data.valor } : {}),
        ...(data.motivo !== undefined ? { motivo: data.motivo } : {}),
        ...(data.abatidoMes !== undefined ? { abatidoMes: data.abatidoMes } : {}),
      },
      select: ORDER_ADJ_SELECT.select,
    });
    return adjOut(adj);
  }

  async deleteAdjustment(org: string, id: string) {
    const cur = await this.prisma.fiscalCostAdjustment.findFirst({
      where: { id, organizationId: org },
      select: { tinyDocumentId: true },
    });
    if (!cur) throw new NotFoundException('Abatimento não encontrado');
    await this.lock.assertOpen(org, [cur.tinyDocumentId]);
    const r = await this.prisma.fiscalCostAdjustment.deleteMany({ where: { id, organizationId: org } });
    if (!r.count) throw new NotFoundException('Abatimento não encontrado');
    return { ok: true };
  }

  /** Busca de pedidos para o vínculo manual (número ou cliente). */
  async searchOrders(org: string, q: string) {
    const s = String(q ?? '').trim();
    if (s.length < 2) return [];
    const rows = await this.prisma.tinyDocument.findMany({
      where: {
        organizationId: org,
        kind: 'PEDIDO',
        situacao: { not: 'Removido' },
        OR: [{ numero: { startsWith: s } }, { clienteNome: { contains: s, mode: 'insensitive' } }],
      },
      orderBy: { data: 'desc' },
      take: 20,
      select: { ...DOC_SELECT, integration: { select: { label: true } } },
    });
    return rows.map((d) => ({
      id: d.id,
      numero: d.numero,
      cliente: d.clienteNome,
      data: d.data,
      valor: r2(num(d.valor)),
      situacao: d.situacao,
      empresa: d.integration?.label ?? null,
    }));
  }

  /**
   * Detalhe da nota para conferência na tela (estilo DANFE): dados do XML
   * original (itens, observação, totais, transporte, cobrança, protocolo) +
   * o vínculo com o pedido e a conferência venda × custo.
   * O XML é relido aqui (não na listagem) — só ao abrir a nota.
   */
  async invoiceDetail(org: string, id: string) {
    const inv = await this.prisma.fiscalInvoice.findFirst({
      where: { id, organizationId: org },
      select: {
        ...INVOICE_LIST_SELECT,
        chave: true,
        statusSefaz: true,
        fileName: true,
        createdAt: true,
        validatedAt: true,
        xml: true,
        tinyDocument: {
          select: {
            ...DOC_SELECT,
            vendedor: true,
            integration: { select: { label: true } },
            fiscalInvoices: {
              where: { status: { in: ['vinculada', 'divergente'] } },
              select: { id: true, numero: true, emissao: true, valorTotal: true, status: true, itens: true },
              orderBy: { emissao: 'asc' },
            },
            fiscalReview: {
              select: { invoicingComplete: true, itensQtd: true, itensPedido: true, itensCheckedAt: true, itensValorRef: true },
            },
            fiscalAdjustments: ORDER_ADJ_SELECT,
          },
        },
      },
    });
    if (!inv) throw new NotFoundException('Nota não encontrada');

    let nfe: NfeDetail | null = null;
    let erroLeitura: string | null = null;
    try {
      nfe = parseNfeDetail(inv.xml);
    } catch (e) {
      // XML salvo já passou pelo parser no upload; falha aqui é inesperada.
      erroLeitura = (e as Error).message;
      this.logger.warn(`invoiceDetail: falha ao reler XML da nota ${id} (org ${org}): ${erroLeitura}`);
    }

    const doc = inv.tinyDocument;
    const refs = (Array.isArray(inv.refs) ? inv.refs : []) as unknown as OrderRef[];
    let conferencia: {
      venda: number;
      custo: number;
      custoNotas: number;
      abatimentos: number;
      ajustes: ReturnType<typeof adjOut>[];
      margem: number;
      margemPct: number | null;
      nomeConfere: boolean | null;
      notasDoPedido: Array<{ id: string; numero: string | null; emissao: Date | null; valor: number; atual: boolean; itens: number }>;
      faturamento: Faturamento | null;
      itensPedido: Array<{ descricao: string | null; sku: string | null; quantidade: number }> | null;
      itensConferencia: ConferenciaItens | null;
    } | null = null;
    if (doc) {
      // Itens do pedido ainda não lidos (ou o pedido mudou): lê agora — 1 chamada ao Tiny.
      let review = doc.fiscalReview;
      const stale = !review?.itensCheckedAt || num(review.itensValorRef) !== num(doc.valor);
      if (stale && doc.fiscalInvoices.length && (await this.ensureOrderItems(org, doc.id, doc.valor))) {
        review = await this.prisma.fiscalOrderReview.findUnique({
          where: { tinyDocumentId: doc.id },
          select: { invoicingComplete: true, itensQtd: true, itensPedido: true, itensCheckedAt: true, itensValorRef: true },
        });
      }
      const venda = num(doc.valor);
      // Custo do pedido = TODAS as notas vinculadas a ele (pode haver mais de uma).
      const notas = doc.fiscalInvoices.length ? doc.fiscalInvoices : [];
      const { custoNotas, abatimentos, custo } = orderCost(doc);
      conferencia = {
        venda: r2(venda),
        custo: r2(custo),
        custoNotas: r2(custoNotas),
        abatimentos: r2(abatimentos),
        ajustes: doc.fiscalAdjustments.map(adjOut),
        margem: r2(venda - custo),
        margemPct: venda > 0 && notas.length ? Math.round(((venda - custo) / venda) * 1000) / 10 : null,
        nomeConfere: refs.length ? nameMatches(refs[0].nome, doc.clienteNome) : null,
        notasDoPedido: notas.map((n) => ({
          id: n.id,
          numero: n.numero,
          emissao: n.emissao,
          valor: r2(num(n.valorTotal)),
          atual: n.id === inv.id,
          itens: somaQuantidades(n.itens),
        })),
        faturamento: notas.length
          ? faturamento({
              itensPedido: review?.itensQtd != null ? num(review.itensQtd) : null,
              itensNotas: notas.reduce((s, n) => s + somaQuantidades(n.itens), 0),
              manual: review?.invoicingComplete ?? null,
            })
          : null,
        itensPedido: Array.isArray(review?.itensPedido) ? (review!.itensPedido as any[]) : null,
        // Item a item: o que cada nota cobriu e o que falta.
        itensConferencia: Array.isArray(review?.itensPedido) && (review!.itensPedido as any[]).length
          ? conferirItens(review!.itensPedido as unknown as PedidoItem[], notasItens(notas))
          : null,
      };
    }

    return {
      ...this.invoiceOut(inv),
      chave: inv.chave,
      statusSefaz: inv.statusSefaz,
      arquivo: inv.fileName,
      enviadaEm: inv.createdAt,
      validadaEm: inv.validatedAt,
      refs,
      pedido: doc
        ? {
            id: doc.id,
            numero: doc.numero,
            cliente: doc.clienteNome,
            valor: r2(num(doc.valor)),
            data: doc.data,
            situacao: doc.situacao,
            vendedor: doc.vendedor,
            empresa: doc.integration?.label ?? null,
          }
        : null,
      conferencia,
      nfe,
      erroLeitura,
    };
  }

  /** Sugestões de pedido para UMA nota (diálogo de vínculo). Exclui o pedido já vinculado. */
  async invoiceSuggestions(org: string, id: string): Promise<Sugestao[]> {
    const inv = await this.prisma.fiscalInvoice.findFirst({
      where: { id, organizationId: org },
      select: { id: true, refs: true, emissao: true, itens: true, numero: true, tinyDocumentId: true },
    });
    if (!inv) throw new NotFoundException('Nota não encontrada');
    const map = await this.suggestionsFor(org, [inv], 5);
    return (map.get(inv.id) ?? []).filter((s) => s.pedidoId !== inv.tinyDocumentId);
  }

  /**
   * Sugestões em lote: carrega UMA vez os pedidos candidatos (sem nota ou com
   * faturamento parcial, na janela de datas das notas) e pontua cada nota.
   */
  private async suggestionsFor(
    org: string,
    invoices: Array<{ id: string; refs: unknown; emissao: Date | null; itens: unknown; numero: string | null }>,
    limite: number,
  ): Promise<Map<string, Sugestao[]>> {
    const out = new Map<string, Sugestao[]>();
    if (!invoices.length) return out;
    const datas = invoices.map((i) => i.emissao?.getTime()).filter((t): t is number => t != null);
    const max = datas.length ? Math.max(...datas) : Date.now();
    const min = datas.length ? Math.min(...datas) : Date.now();
    const docs = await this.prisma.tinyDocument.findMany({
      where: {
        ...VENDA_DIRETA,
        organizationId: org,
        data: { gte: new Date(min - 120 * DAY_MS), lte: new Date(max + 5 * DAY_MS) },
      },
      take: 5000,
      orderBy: { data: 'desc' },
      select: {
        ...DOC_SELECT,
        integration: { select: { label: true } },
        fiscalReview: { select: { ...ORDER_REVIEW_SELECT, noInvoiceNeeded: true } },
        fiscalInvoices: ORDER_INVOICES_SELECT,
      },
    });
    const candidatos: SugestaoCandidato[] = [];
    for (const d of docs) {
      const temNota = d.fiscalInvoices.length > 0;
      const { fat, faltando } = orderInvoicing(d);
      const parcial = fat?.status === 'parcial';
      if (temNota ? !parcial : !!d.fiscalReview?.noInvoiceNeeded) continue; // só sem nota ou parcial
      candidatos.push({
        id: d.id,
        numero: d.numero,
        cliente: d.clienteNome,
        data: d.data,
        valor: r2(num(d.valor)),
        empresa: d.integration?.label ?? null,
        parcial,
        itensPedido: pedidoItens(d.fiscalReview?.itensPedido),
        faltando,
      });
    }
    for (const inv of invoices) {
      const refs = (Array.isArray(inv.refs) ? inv.refs : []) as OrderRef[];
      const nota: SugestaoNota = {
        ref: refs[0] ? { numero: refs[0].numero, nome: refs[0].nome } : null,
        emissao: inv.emissao,
        itens: notaItens(inv.itens, inv.numero),
      };
      out.set(inv.id, sugerir(nota, candidatos, limite));
    }
    return out;
  }

  /**
   * Fila "Faturamento parcial": pedidos (desde a data de início) com nota
   * vinculada mas faturamento incompleto, com o que falta e há quantos dias
   * chegou a última nota (≥ PARTIAL_ALERT_DAYS = atrasado, cobrar a fábrica).
   */
  private async partialQueue(org: string, startDate: Date, now: number) {
    const docs = await this.prisma.tinyDocument.findMany({
      where: {
        ...VENDA_DIRETA,
        organizationId: org,
        data: { gte: startDate },
        fiscalInvoices: { some: { status: { in: ['vinculada', 'divergente'] } } },
      },
      take: 3000,
      orderBy: { data: 'asc' },
      select: {
        ...DOC_SELECT,
        vendedor: true,
        integration: { select: { label: true } },
        fiscalReview: { select: { ...ORDER_REVIEW_SELECT, nota: true } },
        fiscalInvoices: ORDER_INVOICES_SELECT,
        fiscalAdjustments: ORDER_ADJ_SELECT,
      },
    });
    const rows = [];
    for (const d of docs) {
      const { fat, faltando } = orderInvoicing(d);
      if (fat?.status !== 'parcial') continue;
      const ultima = d.fiscalInvoices.reduce<Date | null>(
        (m, n) => (n.emissao && (!m || n.emissao > m) ? n.emissao : m),
        null,
      );
      const diasUltimaNota = ultima ? Math.floor((now - ultima.getTime()) / DAY_MS) : null;
      rows.push({
        pedidoId: d.id,
        pedido: d.numero,
        empresa: d.integration?.label ?? null,
        cliente: d.clienteNome,
        vendedor: d.vendedor,
        data: d.data,
        venda: r2(num(d.valor)),
        custo: r2(orderCost(d).custo),
        notas: d.fiscalInvoices.map((n) => ({ id: n.id, numero: n.numero, emissao: n.emissao, valor: r2(num(n.valorTotal)) })),
        faturamento: fat,
        itensFaltando: faltando,
        ultimaNota: ultima,
        diasUltimaNota,
        atrasado: diasUltimaNota != null && diasUltimaNota >= PARTIAL_ALERT_DAYS,
        observacao: parcialTexto(fat, faltando),
        nota: d.fiscalReview?.nota ?? null,
      });
    }
    // Mais atrasados primeiro.
    return rows.sort((a, b) => (b.diasUltimaNota ?? 0) - (a.diasUltimaNota ?? 0));
  }

  async invoiceXml(org: string, id: string): Promise<{ fileName: string; xml: string }> {
    const inv = await this.prisma.fiscalInvoice.findFirst({
      where: { id, organizationId: org },
      select: { chave: true, xml: true },
    });
    if (!inv) throw new NotFoundException('Nota não encontrada');
    return { fileName: `${inv.chave}-nfe.xml`, xml: inv.xml };
  }

  // ── Configuração ──────────────────────────────────────────────────────

  async getConfig(org: string): Promise<{ startDate: Date; staleDays: number; taxas: TaxaVigencia[] }> {
    const c = await this.prisma.fiscalCloseConfig.findUnique({ where: { organizationId: org } });
    return { startDate: c?.startDate ?? DEFAULT_START, staleDays: c?.staleDays ?? DEFAULT_STALE_DAYS, taxas: readVigencias(c?.taxas) };
  }

  /**
   * Data de início, dias sem nota e taxas de pagamento. `taxas` inclui/substitui
   * a vigência daquele mês; `removerTaxasDesde` apaga uma vigência. Meses já
   * fechados não mudam (as taxas deles estão na foto).
   */
  async updateConfig(org: string, body: { startDate?: string; staleDays?: number; taxas?: unknown; removerTaxasDesde?: string }) {
    const cur = await this.getConfig(org);
    let startDate = cur.startDate;
    if (body.startDate) {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(body.startDate);
      if (!m) throw new BadRequestException('Data de início inválida (AAAA-MM-DD)');
      startDate = new Date(`${body.startDate}T03:00:00.000Z`);
    }
    const staleDays = body.staleDays != null ? Math.round(Number(body.staleDays)) : cur.staleDays;
    if (!Number.isFinite(staleDays) || staleDays < 1 || staleDays > 365) {
      throw new BadRequestException('Dias sem nota deve ser entre 1 e 365');
    }
    let taxas = cur.taxas;
    if (body.taxas != null) {
      try {
        taxas = upsertVigencia(taxas, sanitizeVigencia(body.taxas));
      } catch (e: any) {
        throw new BadRequestException(e.message);
      }
    }
    if (body.removerTaxasDesde) taxas = taxas.filter((v) => v.desde !== body.removerTaxasDesde);
    const taxasJson = taxas as unknown as Prisma.InputJsonValue;
    await this.prisma.fiscalCloseConfig.upsert({
      where: { organizationId: org },
      create: { organizationId: org, startDate, staleDays, taxas: taxasJson },
      update: { startDate, staleDays, taxas: taxasJson },
    });
    return this.getConfig(org);
  }
}

// ── auxiliares ────────────────────────────────────────────────────────────

/** Pedido de venda direta (mesma regra de Pedidos & Orçamentos e Comissões). */
export const VENDA_DIRETA = {
  kind: 'PEDIDO',
  isMarketplace: false,
  natureza: { contains: 'venda', mode: 'insensitive' as const },
  situacao: { notIn: EXCLUIDOS },
};

export const DOC_SELECT = {
  id: true,
  numero: true,
  clienteNome: true,
  valor: true,
  data: true,
  situacao: true,
} as const;
type DocLite = { id: string; numero: string | null; clienteNome: string | null; valor: any; data: Date | null; situacao: string | null };

const INVOICE_LIST_SELECT = {
  id: true,
  numero: true,
  serie: true,
  emissao: true,
  emitenteNome: true,
  destinatarioNome: true,
  valorTotal: true,
  status: true,
  alerta: true,
  nota: true,
  matchedBy: true,
  refs: true,
  tinyDocumentId: true,
} as const;

export function monthKey(d: Date): string {
  const s = d.toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' }); // AAAA-MM-DD
  return s.slice(0, 7);
}

/** Mês AAAA-MM em BRT → intervalo UTC. Sem mês = mês atual. */
export function monthRange(month?: string): { from: Date; to: Date } {
  const key = month && /^\d{4}-\d{2}$/.test(month) ? month : monthKey(new Date());
  const [y, m] = key.split('-').map(Number);
  const from = new Date(Date.UTC(y, m - 1, 1, 3, 0, 0));
  const to = new Date(Date.UTC(y, m, 1, 3, 0, 0) - 1);
  return { from, to };
}

// ── Faturamento do pedido (compartilhado por mês, fila de parciais e sugestões) ──

export const ORDER_REVIEW_SELECT = {
  noInvoiceNeeded: true,
  nota: true,
  invoicingComplete: true,
  itensQtd: true,
  itensPedido: true,
} as const;

export const ORDER_INVOICES_SELECT = {
  where: { status: { in: ['vinculada', 'divergente'] } },
  select: { id: true, numero: true, emissao: true, valorTotal: true, status: true, itens: true },
  orderBy: { emissao: 'asc' as const },
};

/** Itens do pedido salvos no snapshot (JSON) → PedidoItem[]. */
function pedidoItens(json: unknown): PedidoItem[] | null {
  if (!Array.isArray(json) || !json.length) return null;
  return json.map((it: any) => ({ descricao: it?.descricao ?? null, sku: it?.sku ?? null, quantidade: Number(it?.quantidade) || 0 }));
}

/** Itens de UMA nota (JSON salvo no upload) → NotaItem[] com o número da NF. */
function notaItens(json: unknown, numero: string | null): NotaItem[] {
  if (!Array.isArray(json)) return [];
  return json.map((it: any) => ({
    descricao: it?.descricao ?? null,
    codigo: it?.codigo ?? null,
    quantidade: Number(it?.quantidade) || 0,
    nota: numero,
  }));
}

/** Itens de TODAS as notas vinculadas a um pedido. */
function notasItens(notas: Array<{ numero: string | null; itens: unknown }>): NotaItem[] {
  return notas.flatMap((n) => notaItens(n.itens, n.numero));
}

/**
 * Faturamento de um pedido: completo/parcial (total de itens ou decisão
 * manual) + o que falta item a item, quando a conferência é confiável.
 */
export function orderInvoicing(d: {
  fiscalInvoices: Array<{ numero: string | null; itens: unknown }>;
  fiscalReview?: { invoicingComplete: boolean | null; itensQtd: Prisma.Decimal | null; itensPedido: unknown } | null;
}): { fat: Faturamento | null; faltando: Array<{ descricao: string | null; quantidade: number }> | null } {
  if (!d.fiscalInvoices.length) return { fat: null, faltando: null };
  const fat = faturamento({
    itensPedido: d.fiscalReview?.itensQtd != null ? num(d.fiscalReview.itensQtd) : null,
    itensNotas: d.fiscalInvoices.reduce((s, n) => s + somaQuantidades(n.itens), 0),
    manual: d.fiscalReview?.invoicingComplete ?? null,
  });
  let faltando: Array<{ descricao: string | null; quantidade: number }> | null = null;
  const itens = pedidoItens(d.fiscalReview?.itensPedido);
  if (fat.status === 'parcial' && itens) {
    const conf = conferirItens(itens, notasItens(d.fiscalInvoices));
    if (conf.confiavel) {
      faltando = conf.itens.filter((i) => i.falta > 0).map((i) => ({ descricao: i.descricao, quantidade: i.falta }));
      if (!faltando.length) faltando = null;
    }
  }
  return { fat, faltando };
}

/** "Falta: 3× Nicho 40cm, 1× Painel" ou "Faturamento parcial: 2 de 5 itens nas notas." */
function parcialTexto(fat: Faturamento, faltando: Array<{ descricao: string | null; quantidade: number }> | null): string {
  if (fat.origem === 'manual') return 'Aguardando outra nota da fábrica (marcado por você).';
  if (faltando?.length) {
    return `Falta: ${faltando.map((f) => `${f.quantidade.toLocaleString('pt-BR')}× ${f.descricao ?? 'item'}`).join(', ')}.`;
  }
  return `Faturamento parcial: ${fat.itensNotas.toLocaleString('pt-BR')} de ${fat.itensPedido?.toLocaleString('pt-BR')} itens nas notas.`;
}

// ── Abatimentos de custo ──

export const ORDER_ADJ_SELECT = {
  select: { id: true, valor: true, motivo: true, abatidoMes: true, createdAt: true },
  orderBy: { createdAt: 'asc' as const },
};

const ADJ_LIST_SELECT = {
  ...ORDER_ADJ_SELECT.select,
  tinyDocument: { select: { id: true, numero: true, clienteNome: true, data: true } },
} as const;

function adjOut(a: { id: string; valor: Prisma.Decimal; motivo: string; abatidoMes: string | null; createdAt: Date }) {
  return { id: a.id, valor: r2(num(a.valor)), motivo: a.motivo, abatidoMes: a.abatidoMes, criadoEm: a.createdAt };
}

function adjListOut(a: {
  id: string;
  valor: Prisma.Decimal;
  motivo: string;
  abatidoMes: string | null;
  createdAt: Date;
  tinyDocument: { id: string; numero: string | null; clienteNome: string | null; data: Date | null };
}) {
  return {
    ...adjOut(a),
    pedido: { id: a.tinyDocument.id, numero: a.tinyDocument.numero, cliente: a.tinyDocument.clienteNome, data: a.tinyDocument.data },
  };
}

/** Custo do pedido = notas vinculadas − abatimentos (mínimo 0). */
export function orderCost(d: {
  fiscalInvoices: Array<{ valorTotal: Prisma.Decimal | null }>;
  fiscalAdjustments?: Array<{ valor: Prisma.Decimal }>;
}): { custoNotas: number; abatimentos: number; custo: number } {
  const custoNotas = d.fiscalInvoices.reduce((s, n) => s + num(n.valorTotal), 0);
  const abatimentos = (d.fiscalAdjustments ?? []).reduce((s, a) => s + num(a.valor), 0);
  return { custoNotas, abatimentos, custo: Math.max(0, custoNotas - abatimentos) };
}

/** Valida o corpo de um abatimento. `full` = criação (valor e motivo obrigatórios). */
function validateAdjustment(
  body: { valor?: unknown; motivo?: unknown; abatidoMes?: unknown },
  full: boolean,
): { valor?: number; motivo?: string; abatidoMes?: string | null } {
  const out: { valor?: number; motivo?: string; abatidoMes?: string | null } = {};
  if (body.valor !== undefined || full) {
    const v = Number(body.valor);
    if (!Number.isFinite(v) || v <= 0 || v > 1_000_000) throw new BadRequestException('Informe o valor do abatimento (maior que zero)');
    out.valor = Math.round(v * 100) / 100;
  }
  if (body.motivo !== undefined || full) {
    const m = String(body.motivo ?? '').trim();
    if (m.length < 3) throw new BadRequestException('Descreva o motivo do abatimento');
    out.motivo = m.slice(0, 1000);
  }
  if (body.abatidoMes !== undefined) {
    if (body.abatidoMes === null || body.abatidoMes === '') out.abatidoMes = null;
    else if (typeof body.abatidoMes === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(body.abatidoMes)) out.abatidoMes = body.abatidoMes;
    else throw new BadRequestException('Mês do abatimento inválido (use AAAA-MM)');
  }
  return out;
}
