import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';

/** "2026-09-15T…" → "2026-09" no fuso de Brasília (mesma regra do fechamento). */
export function monthKeyBR(d: Date): string {
  return d.toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' }).slice(0, 7);
}

/** "2026-09" → "set/2026". */
export function mesLabel(key: string): string {
  const [y, m] = key.split('-').map(Number);
  const nomes = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
  return `${nomes.at(m - 1) ?? key}/${y}`;
}

/**
 * TRAVA DO MÊS FECHADO. Depois que o dono fecha o período, nada que mude o
 * custo/resultado dos pedidos daquele mês é aceito até ele reabrir:
 * vínculo de nota, confirmar/ignorar/reabrir nota, "não precisa de NF",
 * faturamento completo/aguardar, abatimentos (valor e motivo).
 * Sem dependência do restante do módulo (evita import circular).
 */
@Injectable()
export class PeriodLockService {
  constructor(private readonly prisma: PrismaService) {}

  async closedMonths(org: string): Promise<Set<string>> {
    const rows = await this.prisma.fiscalPeriodClose.findMany({
      where: { organizationId: org, status: 'CLOSED' },
      select: { month: true },
    });
    return new Set(rows.map((r) => r.month));
  }

  /** Mês (AAAA-MM) do pedido, se estiver fechado; senão null. */
  async closedMonthOfOrder(org: string, tinyDocumentId: string | null | undefined): Promise<string | null> {
    if (!tinyDocumentId) return null;
    const doc = await this.prisma.tinyDocument.findFirst({
      where: { id: tinyDocumentId, organizationId: org },
      select: { data: true },
    });
    if (!doc?.data) return null;
    const key = monthKeyBR(doc.data);
    const row = await this.prisma.fiscalPeriodClose.findUnique({
      where: { uq_fiscal_period_org_month: { organizationId: org, month: key } },
      select: { status: true },
    });
    return row?.status === 'CLOSED' ? key : null;
  }

  /**
   * Recusa a alteração se algum dos pedidos for de mês fechado.
   * Ex.: assertOpen(org, [pedidoId]) → BadRequest "O fechamento de set/2026 está fechado…"
   */
  async assertOpen(org: string, tinyDocumentIds: Array<string | null | undefined>): Promise<void> {
    const ids = [...new Set(tinyDocumentIds.filter((x): x is string => !!x))];
    if (!ids.length) return;
    const closed = await this.closedMonths(org);
    if (!closed.size) return;
    const docs = await this.prisma.tinyDocument.findMany({
      where: { id: { in: ids }, organizationId: org },
      select: { data: true },
    });
    for (const d of docs) {
      if (d.data && closed.has(monthKeyBR(d.data))) {
        throw new BadRequestException(
          `O fechamento de ${mesLabel(monthKeyBR(d.data))} está fechado. Para alterar, o dono precisa reabrir o mês para edição (aba “Fechamento do mês”).`,
        );
      }
    }
  }
}
