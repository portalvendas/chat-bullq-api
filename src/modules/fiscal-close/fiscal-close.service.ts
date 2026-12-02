import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { isZip, readZipEntries, ZipReadError } from './zip-reader.util';
import { nameMatches, NfeParseError, parseNfeXml, type OrderRef, type ParsedNfe } from './nfe-parser.util';

/** Situações do Tiny que não são venda efetiva. */
const EXCLUIDOS = ['Cancelada', 'Dados Incompletos', 'Removido'];
/** Início padrão do controle de "pedido sem nota" (decidido: 01/09/2026, BRT). */
const DEFAULT_START = new Date('2026-09-01T03:00:00.000Z');
const DEFAULT_STALE_DAYS = 20;
const MAX_UPLOAD_XMLS = 3000;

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

  constructor(private readonly prisma: PrismaService) {}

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
    const m = await this.match(org, nfe.refs, nfe.statusSefaz);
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
      const m = await this.match(org, refs, p.statusSefaz);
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
   * Tudo que a tela precisa, num request:
   *  - notas a validar (sem vínculo / divergentes) — fila de trabalho, sem período;
   *  - pedidos com N+ dias sem nota (desde a data de início) — fila de trabalho;
   *  - pedidos com nota no MÊS (emissão da nota) com venda × custo × margem;
   *  - totais do mês.
   */
  async overview(org: string, month?: string) {
    const relinked = await this.relinkPending(org).catch(() => 0);
    const cfg = await this.getConfig(org);
    const { from, to } = monthRange(month);
    const now = Date.now();

    // 1) Notas a validar.
    const pendentes = await this.prisma.fiscalInvoice.findMany({
      where: { organizationId: org, status: { in: ['sem_vinculo', 'divergente'] } },
      orderBy: [{ emissao: 'desc' }],
      take: 500,
      select: { ...INVOICE_LIST_SELECT, tinyDocument: { select: DOC_SELECT } },
    });

    // 2) Pedidos sem nota há N+ dias.
    const limite = new Date(now - cfg.staleDays * 86400000);
    const semNota = await this.prisma.tinyDocument.findMany({
      where: {
        organizationId: org,
        kind: 'PEDIDO',
        isMarketplace: false,
        natureza: { contains: 'venda', mode: 'insensitive' },
        situacao: { notIn: EXCLUIDOS },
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

    // 3) Pedidos com nota no mês (pela emissão da nota).
    const notasMes = await this.prisma.fiscalInvoice.findMany({
      where: { organizationId: org, emissao: { gte: from, lte: to } },
      orderBy: { emissao: 'desc' },
      select: { ...INVOICE_LIST_SELECT, tinyDocument: { select: DOC_SELECT } },
    });
    // Custo do pedido = TODAS as notas vinculadas a ele (inclusive de outros meses).
    const docIds = [...new Set(notasMes.map((n) => n.tinyDocumentId).filter(Boolean))] as string[];
    const allForDocs = docIds.length
      ? await this.prisma.fiscalInvoice.findMany({
          where: { organizationId: org, tinyDocumentId: { in: docIds }, status: { in: ['vinculada', 'divergente'] } },
          select: { tinyDocumentId: true, numero: true, valorTotal: true },
        })
      : [];
    const custoByDoc = new Map<string, { custo: number; notas: string[] }>();
    for (const n of allForDocs) {
      const k = n.tinyDocumentId!;
      const c = custoByDoc.get(k) ?? { custo: 0, notas: [] };
      c.custo += num(n.valorTotal);
      if (n.numero) c.notas.push(n.numero);
      custoByDoc.set(k, c);
    }
    const pedidosMes = new Map<string, any>();
    for (const n of notasMes) {
      if (!n.tinyDocument || !['vinculada', 'divergente'].includes(n.status)) continue;
      const d = n.tinyDocument;
      if (pedidosMes.has(d.id)) continue;
      const venda = num(d.valor);
      const c = custoByDoc.get(d.id) ?? { custo: 0, notas: [] };
      pedidosMes.set(d.id, {
        pedidoId: d.id,
        pedido: d.numero,
        cliente: d.clienteNome,
        dataPedido: d.data,
        venda: r2(venda),
        custo: r2(c.custo),
        margem: r2(venda - c.custo),
        margemPct: venda > 0 ? Math.round(((venda - c.custo) / venda) * 1000) / 10 : null,
        notas: c.notas,
        divergente: n.status === 'divergente',
      });
    }
    const vinculados = [...pedidosMes.values()].sort((a, b) => (a.margemPct ?? 0) - (b.margemPct ?? 0));

    const totalNotas = notasMes.reduce((s, n) => s + num(n.valorTotal), 0);
    const venda = vinculados.reduce((s, p) => s + p.venda, 0);
    const custo = vinculados.reduce((s, p) => s + p.custo, 0);

    return {
      month: month ?? monthKey(new Date()),
      config: { startDate: cfg.startDate, staleDays: cfg.staleDays },
      relinked,
      totais: {
        notasMes: notasMes.length,
        valorNotasMes: r2(totalNotas),
        pedidosComNota: vinculados.length,
        venda: r2(venda),
        custo: r2(custo),
        margem: r2(venda - custo),
        margemPct: venda > 0 ? Math.round(((venda - custo) / venda) * 1000) / 10 : null,
        notasAValidar: pendentes.length,
        pedidosSemNota: semNota.length,
        valorPedidosSemNota: r2(semNota.reduce((s, d) => s + num(d.valor), 0)),
      },
      notasAValidar: pendentes.map((n) => this.invoiceOut(n)),
      pedidosSemNota: semNota.map((d) => {
        const dias = d.data ? Math.floor((now - d.data.getTime()) / 86400000) : null;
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
      pedidosComNota: vinculados,
      notasDoMes: notasMes.map((n) => this.invoiceOut(n)),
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
    const inv = await this.prisma.fiscalInvoice.findFirst({ where: { id, organizationId: org }, select: { id: true } });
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
    const nota = body.nota !== undefined ? { nota: body.nota?.trim() || null } : {};
    const who = { validatedById: userId, validatedAt: new Date() };
    if (body.acao === 'confirmar') {
      if (!inv.tinyDocumentId) throw new BadRequestException('Nota sem pedido: vincule antes de confirmar');
      await this.prisma.fiscalInvoice.update({ where: { id }, data: { status: 'vinculada', matchedBy: 'manual', ...nota, ...who } });
    } else if (body.acao === 'ignorar') {
      await this.prisma.fiscalInvoice.update({ where: { id }, data: { status: 'ignorada', tinyDocumentId: null, ...nota, ...who } });
    } else if (body.acao === 'reabrir') {
      const refs = (Array.isArray(inv.refs) ? inv.refs : []) as unknown as OrderRef[];
      const m = await this.match(org, refs, inv.statusSefaz);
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
    body: { noInvoiceNeeded?: boolean; nota?: string | null },
  ) {
    const doc = await this.prisma.tinyDocument.findFirst({
      where: { id: tinyDocumentId, organizationId: org, kind: 'PEDIDO' },
      select: { id: true },
    });
    if (!doc) throw new NotFoundException('Pedido não encontrado');
    const data = {
      ...(body.noInvoiceNeeded !== undefined ? { noInvoiceNeeded: !!body.noInvoiceNeeded } : {}),
      ...(body.nota !== undefined ? { nota: body.nota?.trim() || null } : {}),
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

  async invoiceXml(org: string, id: string): Promise<{ fileName: string; xml: string }> {
    const inv = await this.prisma.fiscalInvoice.findFirst({
      where: { id, organizationId: org },
      select: { chave: true, xml: true },
    });
    if (!inv) throw new NotFoundException('Nota não encontrada');
    return { fileName: `${inv.chave}-nfe.xml`, xml: inv.xml };
  }

  // ── Configuração ──────────────────────────────────────────────────────

  async getConfig(org: string): Promise<{ startDate: Date; staleDays: number }> {
    const c = await this.prisma.fiscalCloseConfig.findUnique({ where: { organizationId: org } });
    return { startDate: c?.startDate ?? DEFAULT_START, staleDays: c?.staleDays ?? DEFAULT_STALE_DAYS };
  }

  async updateConfig(org: string, body: { startDate?: string; staleDays?: number }) {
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
    await this.prisma.fiscalCloseConfig.upsert({
      where: { organizationId: org },
      create: { organizationId: org, startDate, staleDays },
      update: { startDate, staleDays },
    });
    return this.getConfig(org);
  }
}

// ── auxiliares ────────────────────────────────────────────────────────────

const DOC_SELECT = {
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

function monthKey(d: Date): string {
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
