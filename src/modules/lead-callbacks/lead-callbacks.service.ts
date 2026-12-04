import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { NotificationType, OrgRole, Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { humanOutboundSql } from '../../common/waiting-reply.sql';
import {
  AUTO_DONE_WINDOW_MINUTES,
  LATE_ADMIN_MINUTES,
  callbackBucket,
  callbackUrl,
  parseScheduledAt,
  quando,
} from './lead-callbacks.util';

export interface CreateCallbackInput {
  conversationId?: string | null;
  cardId?: string | null;
  scheduledAt?: string;
  note?: string | null;
  assignedToId?: string | null;
}

export interface UpdateCallbackInput {
  scheduledAt?: string;
  note?: string | null;
  status?: 'DONE' | 'CANCELED';
  assignedToId?: string | null;
}

interface Actor {
  id: string;
  role: OrgRole | string;
}

const isManager = (a: Actor) => a.role === 'OWNER' || a.role === 'ADMIN';
/** Intervalos como SQL literal (constantes do código, sem entrada do usuário). */
const AUTO_DONE_WINDOW = Prisma.raw(`interval '${AUTO_DONE_WINDOW_MINUTES} minutes'`);
const LATE_ADMIN = Prisma.raw(`interval '${LATE_ADMIN_MINUTES} minutes'`);

const CB_SELECT = {
  id: true,
  organizationId: true,
  contactId: true,
  conversationId: true,
  cardId: true,
  assignedToId: true,
  createdById: true,
  scheduledAt: true,
  note: true,
  status: true,
  notifiedAt: true,
  doneAt: true,
  doneHow: true,
  createdAt: true,
  contact: { select: { id: true, name: true, phone: true } },
  card: { select: { id: true, title: true, pipelineId: true, status: true } },
  assignedTo: { select: { id: true, name: true } },
} satisfies Prisma.LeadCallbackSelect;

type CbRow = Prisma.LeadCallbackGetPayload<{ select: typeof CB_SELECT }>;

/**
 * RECHAMADAS DE LEAD — o vendedor agenda data/hora para voltar a falar com o
 * cliente (pela conversa ou pelo card) e é avisado na hora:
 *   - sino: aviso fixo em "Para resolver" (kind lead_callback) até concluir,
 *     remarcar ou cancelar;
 *   - push no navegador/celular (data.push), mesmo com a aba fechada;
 *   - atrasada há 1h+ sem conclusão → avisa os gestores (OWNER/ADMIN).
 * Se o vendedor mandar mensagem ao lead a partir de 10 min antes do horário,
 * a rechamada é concluída sozinha (doneHow = 'mensagem').
 */
@Injectable()
export class LeadCallbacksService {
  private readonly logger = new Logger(LeadCallbacksService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
  ) {}

  // ── CRUD ────────────────────────────────────────────────────────────

  /**
   * Agenda uma rechamada. Resolve sozinho os vínculos: pela conversa acha o
   * card aberto do contato; pelo card acha a conversa.
   * Ex.: { conversationId: 'cv1', scheduledAt: '2026-12-05T14:30:00-03:00', note: 'ligar sobre o orçamento' }
   */
  async create(org: string, actor: Actor, dto: CreateCallbackInput) {
    let scheduledAt: Date;
    try {
      scheduledAt = parseScheduledAt(dto.scheduledAt);
    } catch (e: any) {
      throw new BadRequestException(e.message);
    }
    if (!dto.conversationId && !dto.cardId) throw new BadRequestException('Informe a conversa ou o card do lead');

    let contactId: string | null = null;
    let conversationId: string | null = null;
    let cardId: string | null = null;

    if (dto.cardId) {
      const card = await this.prisma.card.findFirst({
        where: { id: dto.cardId, organizationId: org },
        select: { id: true, contactId: true, conversationId: true },
      });
      if (!card) throw new NotFoundException('Card não encontrado');
      cardId = card.id;
      contactId = card.contactId;
      conversationId = card.conversationId;
    }
    if (dto.conversationId) {
      const conv = await this.prisma.conversation.findFirst({
        where: { id: dto.conversationId, organizationId: org },
        select: { id: true, contactId: true },
      });
      if (!conv) throw new NotFoundException('Conversa não encontrada');
      conversationId = conv.id;
      contactId = contactId ?? conv.contactId;
    }
    if (!cardId && conversationId) {
      const card = await this.prisma.card.findFirst({
        where: {
          organizationId: org,
          status: 'OPEN',
          OR: [{ conversationId }, ...(contactId ? [{ contactId }] : [])],
        },
        orderBy: { updatedAt: 'desc' },
        select: { id: true },
      });
      cardId = card?.id ?? null;
    }
    if (!conversationId && contactId) {
      const conv = await this.prisma.conversation.findFirst({
        where: { organizationId: org, contactId },
        orderBy: { updatedAt: 'desc' },
        select: { id: true },
      });
      conversationId = conv?.id ?? null;
    }

    // Quem é avisado: o informado (gestor pode escolher), senão quem agendou.
    const assignedToId = await this.resolveAssignee(org, actor, dto.assignedToId || actor.id);

    const cb = await this.prisma.leadCallback.create({
      data: {
        organizationId: org,
        contactId,
        conversationId,
        cardId,
        assignedToId,
        createdById: actor.id,
        scheduledAt,
        note: dto.note?.trim().slice(0, 1000) || null,
      },
      select: CB_SELECT,
    });
    this.logger.log(`rechamada criada org=${org} id=${cb.id} para=${assignedToId} em=${scheduledAt.toISOString()}`);
    return this.out(cb);
  }

  /**
   * Lista as rechamadas. scope 'mine' (padrão) = as minhas; 'all' só gestor.
   * status 'pending' (padrão: atrasadas + próximas) ou 'done' (últimos 30 dias).
   */
  async list(org: string, actor: Actor, q: { scope?: string; status?: string; userId?: string }) {
    const all = q.scope === 'all' && isManager(actor);
    const pending = q.status !== 'done';
    const rows = await this.prisma.leadCallback.findMany({
      where: {
        organizationId: org,
        ...(all ? (q.userId ? { assignedToId: q.userId } : {}) : { assignedToId: actor.id }),
        ...(pending
          ? { status: 'PENDING' }
          : { status: { in: ['DONE', 'CANCELED'] }, updatedAt: { gte: new Date(Date.now() - 30 * 86_400_000) } }),
      },
      orderBy: pending ? { scheduledAt: 'asc' } : { updatedAt: 'desc' },
      take: 500,
      select: CB_SELECT,
    });
    const now = new Date();
    const items = rows.map((r) => this.out(r, now));
    return {
      items,
      totais: {
        atrasadas: items.filter((i) => i.situacao === 'atrasada').length,
        hoje: items.filter((i) => i.situacao === 'hoje').length,
        proximas: items.filter((i) => i.situacao === 'proxima').length,
      },
    };
  }

  /** Rechamadas pendentes de um lead (conversa e/ou card) — para o selo e o botão. */
  async forTarget(org: string, q: { conversationId?: string; cardId?: string }) {
    if (!q.conversationId && !q.cardId) return [];
    const rows = await this.prisma.leadCallback.findMany({
      where: {
        organizationId: org,
        status: 'PENDING',
        OR: [
          ...(q.conversationId ? [{ conversationId: q.conversationId }] : []),
          ...(q.cardId ? [{ cardId: q.cardId }] : []),
        ],
      },
      orderBy: { scheduledAt: 'asc' },
      take: 20,
      select: CB_SELECT,
    });
    const now = new Date();
    return rows.map((r) => this.out(r, now));
  }

  /** Próxima rechamada pendente por card (para o selo no kanban). */
  async nextByCards(org: string, cardIds: string[]) {
    if (!cardIds.length) return {};
    const rows = await this.prisma.leadCallback.findMany({
      where: { organizationId: org, status: 'PENDING', cardId: { in: cardIds.slice(0, 2000) } },
      orderBy: { scheduledAt: 'asc' },
      select: { cardId: true, scheduledAt: true },
    });
    const out: Record<string, string> = {};
    for (const r of rows) if (r.cardId && !out[r.cardId]) out[r.cardId] = r.scheduledAt.toISOString();
    return out;
  }

  /** Remarcar, editar a nota, trocar o vendedor, concluir ou cancelar. */
  async update(org: string, actor: Actor, id: string, dto: UpdateCallbackInput) {
    const cur = await this.prisma.leadCallback.findFirst({
      where: { id, organizationId: org },
      select: { id: true, assignedToId: true, createdById: true, status: true },
    });
    if (!cur) throw new NotFoundException('Rechamada não encontrada');
    if (!isManager(actor) && cur.assignedToId !== actor.id && cur.createdById !== actor.id) {
      throw new ForbiddenException('Só o vendedor da rechamada ou um gestor pode alterá-la');
    }
    const data: Prisma.LeadCallbackUncheckedUpdateInput = {};
    if (dto.note !== undefined) data.note = dto.note?.trim().slice(0, 1000) || null;
    if (dto.assignedToId !== undefined && dto.assignedToId) {
      data.assignedToId = await this.resolveAssignee(org, actor, dto.assignedToId);
    }
    if (dto.scheduledAt !== undefined) {
      try {
        data.scheduledAt = parseScheduledAt(dto.scheduledAt);
      } catch (e: any) {
        throw new BadRequestException(e.message);
      }
      // Remarcou: volta a pendente e avisa de novo no novo horário.
      Object.assign(data, { status: 'PENDING', notifiedAt: null, adminNotifiedAt: null, doneAt: null, doneById: null, doneHow: null });
    }
    if (dto.status === 'DONE' || dto.status === 'CANCELED') {
      Object.assign(data, { status: dto.status, doneAt: new Date(), doneById: actor.id, doneHow: 'manual' });
    } else if (dto.status !== undefined) {
      throw new BadRequestException('status deve ser DONE ou CANCELED');
    }
    const cb = await this.prisma.leadCallback.update({ where: { id }, data, select: CB_SELECT });
    // Qualquer mudança tira o aviso atual do sino (remarcada avisa de novo na hora).
    await this.resolveNotifications([id]);
    return this.out(cb);
  }

  // ── Varredura (a cada minuto) ───────────────────────────────────────

  async run(): Promise<{ concluidas: number; avisadas: number; admin: number }> {
    const concluidas = await this.autoComplete();
    const avisadas = await this.notifyDue();
    const admin = await this.notifyLate();
    if (concluidas || avisadas || admin) {
      this.logger.log(`rechamadas: concluídas=${concluidas} avisadas=${avisadas} admin=${admin}`);
    }
    return { concluidas, avisadas, admin };
  }

  /** Vendedor falou com o lead perto/depois do horário → conclui e tira o aviso. */
  private async autoComplete(): Promise<number> {
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>`
      UPDATE lead_callbacks cb
      SET status = 'DONE', done_at = now(), done_how = 'mensagem', updated_at = now()
      WHERE cb.status = 'PENDING'
        AND cb.conversation_id IS NOT NULL
        AND cb.scheduled_at <= now() + ${AUTO_DONE_WINDOW}
        AND EXISTS (
          SELECT 1 FROM messages m
          WHERE m.conversation_id = cb.conversation_id
            AND m.created_at >= cb.scheduled_at - ${AUTO_DONE_WINDOW}
            AND ${humanOutboundSql('m')})
      RETURNING cb.id`;
    if (rows.length) await this.resolveNotifications(rows.map((r) => r.id));
    return rows.length;
  }

  /** Chegou a hora: avisa o vendedor (sino fixo + push). Marca antes de avisar (sem duplicar). */
  private async notifyDue(): Promise<number> {
    const due = await this.prisma.$queryRaw<Array<{ id: string }>>`
      UPDATE lead_callbacks SET notified_at = now(), updated_at = now()
      WHERE id IN (
        SELECT id FROM lead_callbacks
        WHERE status = 'PENDING' AND notified_at IS NULL AND scheduled_at <= now()
        ORDER BY scheduled_at LIMIT 200 FOR UPDATE SKIP LOCKED)
      RETURNING id`;
    let n = 0;
    for (const { id } of due) {
      try {
        const c = (await this.prisma.leadCallback.findUnique({ where: { id }, select: CB_SELECT })) as CbRow | null;
        if (!c) continue;
        const recipient = c.assignedToId;
        if (!recipient) continue;
        const tz = await this.tz(c.organizationId);
        const nome = c.contact?.name || c.card?.title || 'lead';
        const url = callbackUrl({ conversationId: c.conversationId, cardId: c.cardId, pipelineId: c.card?.pipelineId ?? null });
        await this.notifications.notify({
          recipientId: recipient,
          organizationId: c.organizationId,
          type: 'LEAD_CALLBACK' as NotificationType,
          title: `Rechamada agora: ${nome}`,
          body: `${quando(c.scheduledAt, new Date(), tz)}${c.note ? ` · ${c.note}` : ''}`,
          data: {
            kind: 'lead_callback',
            callbackId: c.id,
            conversationId: c.conversationId,
            cardId: c.cardId,
            pipelineId: c.card?.pipelineId ?? null,
            url,
            push: true,
          },
          collapseKey: `callback:${c.id}`,
        });
        n++;
      } catch (e: any) {
        this.logger.warn(`rechamada ${id}: aviso falhou: ${e?.message ?? e}`);
      }
    }
    return n;
  }

  /** Atrasada há 1h+ sem conclusão: avisa os gestores (uma vez). */
  private async notifyLate(): Promise<number> {
    const late = await this.prisma.$queryRaw<Array<{ id: string }>>`
      UPDATE lead_callbacks SET admin_notified_at = now(), updated_at = now()
      WHERE id IN (
        SELECT id FROM lead_callbacks
        WHERE status = 'PENDING' AND notified_at IS NOT NULL AND admin_notified_at IS NULL
          AND scheduled_at <= now() - ${LATE_ADMIN}
        ORDER BY scheduled_at LIMIT 200 FOR UPDATE SKIP LOCKED)
      RETURNING id`;
    let n = 0;
    for (const { id } of late) {
      try {
        const c = (await this.prisma.leadCallback.findUnique({ where: { id }, select: CB_SELECT })) as CbRow | null;
        if (!c) continue;
        const tz = await this.tz(c.organizationId);
        const managers = await this.prisma.userOrganization.findMany({
          where: { organizationId: c.organizationId, role: { in: ['OWNER', 'ADMIN'] } },
          select: { userId: true },
        });
        const nome = c.contact?.name || c.card?.title || 'lead';
        const url = callbackUrl({ conversationId: c.conversationId, cardId: c.cardId, pipelineId: c.card?.pipelineId ?? null });
        for (const m of managers) {
          if (m.userId === c.assignedToId) continue;
          await this.notifications.notify({
            recipientId: m.userId,
            organizationId: c.organizationId,
            type: 'LEAD_CALLBACK' as NotificationType,
            title: `Rechamada atrasada: ${nome}`,
            body: `${c.assignedTo?.name ?? 'Vendedor'} não concluiu a rechamada de ${quando(c.scheduledAt, new Date(), tz)}${c.note ? ` · ${c.note}` : ''}`,
            data: {
              kind: 'lead_callback_late',
              callbackId: c.id,
              conversationId: c.conversationId,
              cardId: c.cardId,
              pipelineId: c.card?.pipelineId ?? null,
              url,
            },
            collapseKey: `callback-late:${c.id}`,
          });
          n++;
        }
      } catch (e: any) {
        this.logger.warn(`rechamada ${id}: aviso ao gestor falhou: ${e?.message ?? e}`);
      }
    }
    return n;
  }

  // ── internos ────────────────────────────────────────────────────────

  /** Tira do "Para resolver" os avisos dessas rechamadas (vendedor e gestor). */
  private async resolveNotifications(ids: string[]) {
    if (!ids.length) return;
    await this.prisma.$executeRaw`
      UPDATE notifications SET is_read = true, read_at = now()
      WHERE is_read = false AND type = 'LEAD_CALLBACK'
        AND data->>'callbackId' = ANY(${ids}::text[])`;
  }

  /** Vendedor só agenda para si; gestor pode escolher qualquer membro da org. */
  private async resolveAssignee(org: string, actor: Actor, wanted: string | null): Promise<string> {
    const id = wanted || actor.id;
    if (id !== actor.id && !isManager(actor)) {
      throw new ForbiddenException('Só gestores podem agendar rechamadas para outro vendedor');
    }
    const member = await this.prisma.userOrganization.findFirst({
      where: { organizationId: org, userId: id },
      select: { userId: true },
    });
    if (!member) throw new BadRequestException('Vendedor não pertence a esta empresa');
    return id;
  }

  private tzCache = new Map<string, string>();
  private async tz(org: string): Promise<string> {
    const hit = this.tzCache.get(org);
    if (hit) return hit;
    const o = await this.prisma.organization.findUnique({ where: { id: org }, select: { businessTimezone: true } });
    const tz = o?.businessTimezone || 'America/Sao_Paulo';
    this.tzCache.set(org, tz);
    return tz;
  }

  private out(c: CbRow, now = new Date()) {
    return {
      id: c.id,
      scheduledAt: c.scheduledAt,
      note: c.note,
      status: c.status,
      situacao: c.status === 'PENDING' ? callbackBucket(c.scheduledAt, now) : null,
      avisado: !!c.notifiedAt,
      doneAt: c.doneAt,
      doneHow: c.doneHow,
      contact: c.contact ? { id: c.contact.id, name: c.contact.name, phone: c.contact.phone } : null,
      conversationId: c.conversationId,
      card: c.card ? { id: c.card.id, title: c.card.title, pipelineId: c.card.pipelineId } : null,
      assignedTo: c.assignedTo ? { id: c.assignedTo.id, name: c.assignedTo.name } : null,
      createdById: c.createdById,
      url: callbackUrl({ conversationId: c.conversationId, cardId: c.cardId, pipelineId: c.card?.pipelineId ?? null }),
    };
  }
}
