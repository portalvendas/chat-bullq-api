import { Injectable, Logger } from '@nestjs/common';
import { NotificationType } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { humanOutboundSql } from '../../common/waiting-reply.sql';
import {
  businessMinutesBetween,
  type ExpedienteOrg,
} from '../../common/business-hours/business-hours.util';

/** Degraus do alerta (horas de EXPEDIENTE sem contato humano). */
export const NO_CONTACT_LEVELS = [1, 2, 3] as const;
const MAX_LEVEL = NO_CONTACT_LEVELS[NO_CONTACT_LEVELS.length - 1];
/** Só cards recentes (não "acorda" carteira antiga). */
const LOOKBACK_DAYS = 3;
const BATCH = 500;

/**
 * Expediente usado quando a empresa está como 24/7 ou sem grade cadastrada:
 * seg–sáb 08h–20h (mesma janela do alerta "lead esperando resposta"). Assim a
 * contagem é sempre em horário comercial, como decidido.
 */
export const FALLBACK_SCHEDULE = {
  monday: { enabled: true, windows: [['08:00', '20:00']] },
  tuesday: { enabled: true, windows: [['08:00', '20:00']] },
  wednesday: { enabled: true, windows: [['08:00', '20:00']] },
  thursday: { enabled: true, windows: [['08:00', '20:00']] },
  friday: { enabled: true, windows: [['08:00', '20:00']] },
  saturday: { enabled: true, windows: [['08:00', '20:00']] },
  sunday: { enabled: false },
};

interface OrphanRow {
  cardId: string;
  organizationId: string;
  assignedToId: string;
  pipelineId: string;
  title: string | null;
  createdAt: Date;
}

interface CandidateRow {
  cardId: string;
  organizationId: string;
  contactId: string;
  assignedToId: string;
  pipelineId: string;
  createdAt: Date;
  level: number;
  contactName: string | null;
  contactPhone: string | null;
  sellerName: string | null;
  conversationId: string | null;
}

/**
 * Alerta de LEAD SEM CONTATO (escalonado).
 *
 * Card aberto, com vendedor (não virtual), criado nos últimos 3 dias e SEM
 * nenhuma mensagem humana ao contato desde a criação (regra única
 * `humanOutboundSql`; inclui LP e formulário do Facebook, que não têm
 * conversa). Conta horas de EXPEDIENTE desde a criação do card:
 *   - 1h, 2h, 3h → notifica o VENDEDOR (cada degrau substitui o anterior no
 *     sino: collapseKey "nocontact:<cardId>");
 *   - 3h e o vendedor também não teve NENHUMA atividade no card (não moveu de
 *     etapa nem registrou evento) → notifica os ADMINISTRADORES (OWNER/ADMIN).
 * Idempotente: o degrau já avisado fica em cards.metadata.noContactLevel
 * (UPDATE condicional — duas instâncias não avisam em dobro).
 * Quando o contato humano acontece, os alertas abertos desse card são
 * marcados como lidos (saem do "Resolver").
 *
 * Exemplo de notificação ao vendedor:
 *   title "Lead sem contato há 2h"  body "Maisa Coelho · recebido 27/11 09:12"
 *   data  { kind: "lead_no_contact", level: 2, cardId, pipelineId, conversationId }
 */
@Injectable()
export class LeadNoContactService {
  private readonly logger = new Logger(LeadNoContactService.name);
  private readonly orgCache = new Map<string, { at: number; org: ExpedienteOrg }>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
  ) {}

  /** Um ciclo do job. */
  async run(now = new Date()): Promise<{ alerted: number; resolved: number; orphans: number }> {
    let resolved = 0;
    try {
      resolved = await this.resolveContacted();
      resolved += await this.resolveOrphansLinked();
    } catch (err: any) {
      this.logger.warn(`lead_no_contact resolve falhou: ${err?.message ?? err}`);
    }

    // Cards SEM CONTATO VINCULADO: o vendedor precisa validar/vincular.
    let orphans = 0;
    try {
      for (const o of await this.findOrphanCandidates()) {
        try {
          if (await this.alertOrphan(o, now)) orphans++;
        } catch (err: any) {
          this.logger.warn(`card_sem_contato alerta falhou card=${o.cardId}: ${err?.message ?? err}`);
        }
      }
    } catch (err: any) {
      this.logger.warn(`card_sem_contato varredura falhou: ${err?.message ?? err}`);
    }

    const rows = await this.findCandidates();
    let alerted = 0;
    for (const r of rows) {
      try {
        if (await this.alertOne(r, now)) alerted++;
      } catch (err: any) {
        this.logger.warn(`lead_no_contact alerta falhou card=${r.cardId}: ${err?.message ?? err}`);
      }
    }
    if (alerted || resolved || orphans) {
      this.logger.log(`lead_no_contact alertas=${alerted} cards_sem_contato=${orphans} resolvidos=${resolved}`);
    }
    return { alerted, resolved, orphans };
  }

  // ── Card SEM CONTATO VINCULADO ─────────────────────────────────────────
  /**
   * Card aberto, com vendedor (não virtual), criado nos últimos 3 dias, SEM
   * contato vinculado (contact_id nulo) — sem contato não há para quem mandar
   * mensagem nem como medir o 1º contato. Avisa o vendedor UMA vez, depois de
   * 1h de expediente, para ele validar o card (vincular o contato, ou fechar
   * se for card de teste/duplicado). Marca cards.metadata.orphanAlerted.
   *
   * Ex.: title "Card sem contato vinculado"
   *      body  "“Orçamento cozinha Ana” · criado 27/11 09:12. Vincule o contato do lead ou feche o card."
   */
  private findOrphanCandidates(): Promise<OrphanRow[]> {
    return this.prisma.$queryRaw<OrphanRow[]>`
      SELECT k.id AS "cardId", k.organization_id AS "organizationId", k.assigned_to_id AS "assignedToId",
             k.pipeline_id AS "pipelineId", k.title AS title, k.created_at AS "createdAt"
      FROM cards k
      JOIN user_organizations uo
        ON uo.user_id = k.assigned_to_id AND uo.organization_id = k.organization_id AND uo.is_virtual = false
      WHERE k.status = 'OPEN'
        AND k.contact_id IS NULL
        AND k.created_at >= now() - make_interval(days => ${LOOKBACK_DAYS}::int)
        AND k.created_at <= now() - interval '60 minutes'
        AND (k.metadata->>'orphanAlerted') IS NULL
      ORDER BY k.created_at
      LIMIT ${BATCH}`;
  }

  private async alertOrphan(o: OrphanRow, now: Date): Promise<boolean> {
    const org = await this.orgHours(o.organizationId);
    if (businessMinutesBetween(org, new Date(o.createdAt), now) < 60) return false;

    const marked = await this.prisma.$executeRaw`
      UPDATE cards
      SET metadata = jsonb_set(COALESCE(metadata, '{}'::jsonb), '{orphanAlerted}', to_jsonb(now()::text))
      WHERE id = ${o.cardId} AND contact_id IS NULL AND (metadata->>'orphanAlerted') IS NULL`;
    if (!marked) return false;

    const criado = new Intl.DateTimeFormat('pt-BR', {
      timeZone: org.businessTimezone || 'America/Sao_Paulo',
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(o.createdAt));
    await this.notifications.notify({
      recipientId: o.assignedToId,
      organizationId: o.organizationId,
      type: 'LEAD_WAITING' as NotificationType,
      title: 'Card sem contato vinculado',
      body: `“${o.title || 'Sem título'}” · criado ${criado}. Vincule o contato do lead ou feche o card.`,
      data: { kind: 'card_no_contact', cardId: o.cardId, pipelineId: o.pipelineId },
      collapseKey: `orphan:${o.cardId}`,
    });
    return true;
  }

  /** Alerta de card sem contato some quando o contato é vinculado ou o card fecha. */
  private async resolveOrphansLinked(): Promise<number> {
    return this.prisma.$executeRaw`
      UPDATE notifications n
      SET is_read = true, read_at = now()
      FROM cards k
      WHERE n.is_read = false
        AND n.type = 'LEAD_WAITING'
        AND n.data->>'kind' = 'card_no_contact'
        AND k.id = n.data->>'cardId'
        AND (k.contact_id IS NOT NULL OR k.status <> 'OPEN')`;
  }

  /** Cards sem contato humano ainda abaixo do último degrau (pré-filtro: ≥ 60 min de relógio). */
  private findCandidates(): Promise<CandidateRow[]> {
    return this.prisma.$queryRaw<CandidateRow[]>`
      SELECT k.id AS "cardId", k.organization_id AS "organizationId", k.contact_id AS "contactId",
             k.assigned_to_id AS "assignedToId", k.pipeline_id AS "pipelineId", k.created_at AS "createdAt",
             COALESCE(NULLIF(k.metadata->>'noContactLevel', '')::int, 0) AS level,
             ct.name AS "contactName", ct.phone AS "contactPhone", u.name AS "sellerName",
             COALESCE(k.conversation_id,
               (SELECT cv.id FROM conversations cv WHERE cv.contact_id = k.contact_id
                  AND cv.organization_id = k.organization_id
                ORDER BY cv.last_message_at DESC NULLS LAST LIMIT 1)) AS "conversationId"
      FROM cards k
      JOIN user_organizations uo
        ON uo.user_id = k.assigned_to_id AND uo.organization_id = k.organization_id AND uo.is_virtual = false
      JOIN users u ON u.id = k.assigned_to_id
      JOIN contacts ct ON ct.id = k.contact_id
      WHERE k.status = 'OPEN'
        AND k.contact_id IS NOT NULL
        AND k.created_at >= now() - make_interval(days => ${LOOKBACK_DAYS}::int)
        AND k.created_at <= now() - interval '60 minutes'
        AND COALESCE(NULLIF(k.metadata->>'noContactLevel', '')::int, 0) < ${MAX_LEVEL}::int
        AND NOT EXISTS (
          SELECT 1 FROM messages m JOIN conversations cv ON cv.id = m.conversation_id
          WHERE cv.contact_id = k.contact_id AND cv.organization_id = k.organization_id
            AND m.created_at >= k.created_at AND ${humanOutboundSql('m')})
      ORDER BY k.created_at
      LIMIT ${BATCH}`;
  }

  private async orgHours(organizationId: string): Promise<ExpedienteOrg> {
    const hit = this.orgCache.get(organizationId);
    if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.org;
    const o = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: { businessHours247: true, businessTimezone: true, businessHoursSchedule: true, businessHolidays: true },
    });
    const hasSchedule =
      !!o?.businessHoursSchedule &&
      typeof o.businessHoursSchedule === 'object' &&
      Object.keys(o.businessHoursSchedule as object).length > 0;
    const org: ExpedienteOrg =
      o && !o.businessHours247 && hasSchedule
        ? (o as ExpedienteOrg)
        : {
            businessHours247: false,
            businessTimezone: o?.businessTimezone || 'America/Sao_Paulo',
            businessHoursSchedule: FALLBACK_SCHEDULE,
            businessHolidays: o?.businessHolidays ?? null,
          };
    this.orgCache.set(organizationId, { at: Date.now(), org });
    return org;
  }

  /** Degrau atingido para `minutes` de expediente (0 = nenhum). */
  static levelFor(minutes: number): number {
    let lvl = 0;
    for (const h of NO_CONTACT_LEVELS) if (minutes >= h * 60) lvl = h;
    return lvl;
  }

  private async alertOne(r: CandidateRow, now: Date): Promise<boolean> {
    const org = await this.orgHours(r.organizationId);
    const minutes = businessMinutesBetween(org, new Date(r.createdAt), now);
    const target = LeadNoContactService.levelFor(minutes);
    if (target <= r.level) return false;

    // Marca ANTES de notificar e só se ninguém marcou (idempotência entre instâncias).
    const marked = await this.prisma.$executeRaw`
      UPDATE cards
      SET metadata = jsonb_set(COALESCE(metadata, '{}'::jsonb), '{noContactLevel}', to_jsonb(${target}::int))
      WHERE id = ${r.cardId}
        AND COALESCE(NULLIF(metadata->>'noContactLevel', '')::int, 0) < ${target}::int`;
    if (!marked) return false;

    const who = r.contactName || r.contactPhone || 'Lead';
    const recebido = new Intl.DateTimeFormat('pt-BR', {
      timeZone: org.businessTimezone || 'America/Sao_Paulo',
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(r.createdAt));
    const data = {
      kind: 'lead_no_contact',
      level: target,
      cardId: r.cardId,
      pipelineId: r.pipelineId,
      contactId: r.contactId,
      conversationId: r.conversationId,
      sellerId: r.assignedToId,
      cardCreatedAt: new Date(r.createdAt).toISOString(),
    };

    await this.notifications.notify({
      recipientId: r.assignedToId,
      organizationId: r.organizationId,
      type: 'LEAD_WAITING' as NotificationType,
      title: `Lead sem contato há ${target}h`,
      body: `${who} · recebido ${recebido}. Faça o primeiro contato.`,
      data,
      collapseKey: `nocontact:${r.cardId}`,
    });

    if (target >= MAX_LEVEL && !(await this.sellerHadActivity(r))) {
      await this.notifyAdmins(r, who, recebido, data);
    }
    return true;
  }

  /** O vendedor mexeu no card desde a criação (moveu de etapa, editou…)? */
  private async sellerHadActivity(r: CandidateRow): Promise<boolean> {
    const n = await this.prisma.cardEvent.count({
      where: { cardId: r.cardId, userId: r.assignedToId, createdAt: { gte: new Date(r.createdAt) } },
    });
    return n > 0;
  }

  private async notifyAdmins(r: CandidateRow, who: string, recebido: string, data: Record<string, any>) {
    const admins = await this.prisma.userOrganization.findMany({
      where: { organizationId: r.organizationId, role: { in: ['OWNER', 'ADMIN'] }, isVirtual: false },
      select: { userId: true },
    });
    for (const a of admins) {
      if (a.userId === r.assignedToId) continue; // o próprio vendedor já recebeu
      await this.notifications.notify({
        recipientId: a.userId,
        organizationId: r.organizationId,
        type: 'LEAD_WAITING' as NotificationType,
        title: `Lead sem contato há ${MAX_LEVEL}h · ${r.sellerName ?? 'vendedor'}`,
        body: `${who} · recebido ${recebido}. Sem mensagem e sem atividade do vendedor no card.`,
        data: { ...data, audience: 'admin' },
        collapseKey: `nocontact-admin:${r.cardId}`,
      });
    }
  }

  /**
   * Alertas de "sem contato" ainda não lidos cujo lead JÁ recebeu contato
   * humano → marca como lidos (saem do "Resolver" do sino sozinhos).
   */
  private async resolveContacted(): Promise<number> {
    return this.prisma.$executeRaw`
      UPDATE notifications n
      SET is_read = true, read_at = now()
      FROM cards k
      WHERE n.is_read = false
        AND n.type = 'LEAD_WAITING'
        AND n.data->>'kind' = 'lead_no_contact'
        AND k.id = n.data->>'cardId'
        AND (k.status <> 'OPEN' OR EXISTS (
          SELECT 1 FROM messages m JOIN conversations cv ON cv.id = m.conversation_id
          WHERE cv.contact_id = k.contact_id AND cv.organization_id = k.organization_id
            AND m.created_at >= k.created_at AND ${humanOutboundSql('m')}))`;
  }
}
