import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import { MessageContentType, MessageDirection, MessageStatus, NotificationType, Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { PipelinesService } from '../pipelines/pipelines.service';
import { NotificationsService } from '../notifications/notifications.service';
import { humanOutboundSql } from '../../common/waiting-reply.sql';
import { isOpenAt, type ExpedienteOrg } from '../../common/business-hours/business-hours.util';
import { FALLBACK_SCHEDULE } from '../lead-waiting/lead-no-contact.service';
import { existsAtMeta } from '../whatsapp-templates/meta-components.util';
import {
  MAX_AGE_HOURS,
  PER_RUN,
  countVars,
  isFormSource,
  pickOfficialChannel,
  readFirstContactConfig,
  renderBody,
  sanitizeFirstContactConfig,
  skipReason,
  templatePayload,
  templateParams,
  toMetaName,
  type FirstContactConfig,
} from './first-contact.util';

interface Candidate {
  cardId: string;
  createdAt: Date;
  assignedToId: string | null;
  pipelineId: string;
  stageId: string;
  contactId: string;
  contactName: string | null;
  phone: string | null;
  source: string | null;
  numeroLp: string | null;
}

type Status = 'processando' | 'enviado' | 'pulado' | 'erro';

const MOTIVO_LABEL: Record<string, string> = {
  lead_escreveu: 'o lead escreveu no WhatsApp',
  vendedor_chamou: 'a vendedora já chamou',
  vendedor_mexeu: 'a vendedora já mexeu no card',
  sem_telefone: 'lead sem telefone',
  sem_canal_oficial: 'sem WhatsApp Oficial configurado',
  telefone_invalido: 'telefone inválido',
  falha: 'falha no envio',
};

/**
 * 1º CONTATO AUTOMÁTICO de leads de formulário (ver first-contact.util).
 * Roda a cada minuto (cron), só no expediente da empresa. Por card:
 *   1. reserva o card (UPDATE condicional em metadata.firstContact — idempotente
 *      entre réplicas/rodadas);
 *   2. pula se o lead já escreveu, se alguém já chamou ou mexeu no card;
 *   3. abre a conversa no WhatsApp Oficial (mesmo "Iniciar WhatsApp" do card),
 *      atribui à vendedora do card e envia o modelo aprovado com {{1}} cliente e
 *      {{2}} vendedora;
 *   4. move o card para a etapa configurada e avisa a vendedora no sino.
 * Mensagem de robô não conta como contato humano: o alerta "lead sem contato"
 * continua cobrando a vendedora até ela falar com o lead.
 */
@Injectable()
export class LeadFirstContactService {
  private readonly logger = new Logger(LeadFirstContactService.name);
  private readonly warned = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly pipelines: PipelinesService,
    private readonly notifications: NotificationsService,
    @InjectQueue('outbound-messages') private readonly outbound: Queue,
  ) {}

  // ── Cron ────────────────────────────────────────────────────────────

  async run(now = new Date()): Promise<{ enviados: number; pulados: number; erros: number }> {
    const tot = { enviados: 0, pulados: 0, erros: 0 };
    const orgs = await this.prisma.$queryRaw<Array<{ id: string; settings: unknown }>>`
      SELECT id, settings FROM organizations
      WHERE settings->'autoFirstContact'->>'enabled' = 'true'`;
    for (const o of orgs) {
      try {
        const r = await this.processOrg(o.id, readFirstContactConfig(o.settings), now);
        tot.enviados += r.enviados;
        tot.pulados += r.pulados;
        tot.erros += r.erros;
      } catch (err: any) {
        this.logger.error(`1º contato: falha na org ${o.id}: ${err?.message ?? err}`);
      }
    }
    if (tot.enviados || tot.erros) this.logger.log(`1º contato: enviados=${tot.enviados} pulados=${tot.pulados} erros=${tot.erros}`);
    return tot;
  }

  private async processOrg(org: string, cfg: FirstContactConfig, now: Date) {
    const r = { enviados: 0, pulados: 0, erros: 0 };
    if (!cfg.enabled) return r;
    // Fora do expediente: espera (o card continua elegível e sai na abertura).
    if (!isOpenAt(await this.orgHours(org), now)) return r;

    const tpl = cfg.templateId
      ? await this.prisma.whatsappTemplate.findFirst({ where: { id: cfg.templateId, organizationId: org } })
      : null;
    if (!tpl || tpl.status !== 'APPROVED' || !existsAtMeta(tpl)) {
      this.warnOnce(org, `1º contato: modelo ${cfg.templateId ?? '—'} não está aprovado na Meta — nada enviado (org ${org}).`);
      return r;
    }
    const channels = await this.officialChannels(org);
    if (!channels.length) {
      this.warnOnce(org, `1º contato: nenhum WhatsApp Oficial ativo (org ${org}).`);
      return r;
    }

    const cutoff = new Date(now.getTime() - cfg.delayMinutes * 60_000);
    const minAge = new Date(now.getTime() - MAX_AGE_HOURS * 3600_000);
    const rows = await this.prisma.$queryRaw<Candidate[]>`
      SELECT c.id AS "cardId", c.created_at AS "createdAt", c.assigned_to_id AS "assignedToId",
             c.pipeline_id AS "pipelineId", c.stage_id AS "stageId", c.contact_id AS "contactId",
             ct.name AS "contactName", ct.phone, c.metadata->>'source' AS source,
             c.metadata->>'numeroWhatsapp' AS "numeroLp"
      FROM cards c
      JOIN contacts ct ON ct.id = c.contact_id AND ct.deleted_at IS NULL
      WHERE c.organization_id = ${org}
        AND c.status = 'OPEN'
        AND c.created_at BETWEEN ${minAge} AND ${cutoff}
        AND c.metadata->'firstContact' IS NULL
        AND c.metadata->>'source' IS NOT NULL
      ORDER BY c.created_at ASC
      LIMIT 50`;
    let enviadosNestaRodada = 0;
    for (const c of rows) {
      if (!isFormSource(c.source)) continue; // origem não é formulário: nem reserva
      if (enviadosNestaRodada >= PER_RUN) break;
      const out = await this.handleCard(org, cfg, tpl, channels, c);
      if (out === 'enviado') {
        r.enviados++;
        enviadosNestaRodada++;
      } else if (out === 'pulado') r.pulados++;
      else if (out === 'erro') r.erros++;
    }
    return r;
  }

  private async handleCard(
    org: string,
    cfg: FirstContactConfig,
    tpl: { id: string; name: string; metaName: string | null; language: string; bodyText: string },
    channels: Array<{ id: string; name: string; phone: string | null }>,
    c: Candidate,
  ): Promise<Status | 'ocupado'> {
    // 1) Reserva idempotente (outra réplica/rodada já pegou → sai).
    const claimed = await this.prisma.$executeRaw`
      UPDATE cards SET metadata = jsonb_set(COALESCE(metadata, '{}'::jsonb), '{firstContact}',
        ${JSON.stringify({ status: 'processando', at: new Date().toISOString() })}::jsonb)
      WHERE id = ${c.cardId} AND metadata->'firstContact' IS NULL`;
    if (!claimed) return 'ocupado';

    try {
      // 2) Ainda faz sentido mandar?
      const digits = String(c.phone ?? '').replace(/\D/g, '');
      const last8 = digits.slice(-8);
      const motivo = skipReason({
        hasPhone: digits.length >= 10,
        leadWrote: digits.length >= 10 && (await this.leadWrote(org, c, last8)),
        humanContacted: digits.length >= 10 && (await this.humanContacted(org, c, last8)),
        sellerMoved: await this.sellerMoved(c.cardId),
      });
      if (motivo) {
        await this.finish(c.cardId, { status: 'pulado', motivo });
        return 'pulado';
      }

      // 3) Conversa no WhatsApp Oficial (cria contato no canal + vincula ao card).
      const channelId = pickOfficialChannel(c.numeroLp, channels, cfg.channelId);
      if (!channelId) {
        await this.finish(c.cardId, { status: 'erro', motivo: 'sem_canal_oficial' });
        return 'erro';
      }
      let conversationId: string;
      try {
        ({ conversationId } = await this.pipelines.startWhatsappConversation(org, c.cardId, channelId));
      } catch (err: any) {
        if (err instanceof BadRequestException) {
          await this.finish(c.cardId, { status: 'erro', motivo: 'telefone_invalido', detalhe: err.message });
          await this.notifyFailure(org, c, 'O telefone do lead parece inválido — ligue ou corrija o contato.');
          return 'erro';
        }
        throw err;
      }
      const conv = await this.prisma.conversation.findUniqueOrThrow({
        where: { id: conversationId },
        select: { id: true, contactId: true, assignedToId: true },
      });
      if (!conv.assignedToId && c.assignedToId) {
        await this.prisma.conversation.updateMany({
          where: { id: conv.id, assignedToId: null },
          data: { assignedToId: c.assignedToId },
        });
      }
      const cc = await this.prisma.contactChannel.findFirst({
        where: { contactId: conv.contactId, channelId },
        select: { externalId: true },
      });
      if (!cc) throw new Error('contato sem vínculo no canal oficial');

      // 4) Modelo com {{1}} cliente e {{2}} vendedora.
      const seller = c.assignedToId
        ? await this.prisma.user.findUnique({ where: { id: c.assignedToId }, select: { name: true } })
        : null;
      const params = templateParams(c.contactName, seller?.name);
      const nVars = countVars(tpl.bodyText);
      const metaName = tpl.metaName ?? toMetaName(tpl.name);
      const provider = templatePayload(metaName, tpl.language, params, nVars);
      const message = await this.prisma.message.create({
        data: {
          conversationId,
          direction: MessageDirection.OUTBOUND,
          type: MessageContentType.TEMPLATE,
          content: { text: renderBody(tpl.bodyText, params), template: { name: metaName, templateId: tpl.id } },
          status: MessageStatus.QUEUED,
          senderId: null,
          metadata: { source: 'first_contact', templateId: tpl.id, viaTemplate: true, cardId: c.cardId },
        },
      });
      await this.prisma.conversation.update({ where: { id: conversationId }, data: { lastMessageAt: message.createdAt } });
      await this.outbound.add(
        'send-outbound',
        {
          messageId: message.id,
          channelId,
          contactExternalId: cc.externalId,
          message: { type: 'TEMPLATE', content: provider },
        },
        { attempts: 5, backoff: { type: 'exponential', delay: 2000 }, removeOnComplete: true },
      );

      // 5) Etapa de destino (só se for do mesmo funil e o card ainda não estiver lá).
      if (cfg.toStageId && cfg.toStageId !== c.stageId) {
        const stage = await this.prisma.pipelineStage.findFirst({
          where: { id: cfg.toStageId, pipelineId: c.pipelineId },
          select: { id: true },
        });
        if (stage) {
          await this.pipelines
            .moveCard(c.cardId, org, { toStageId: stage.id, toIndex: 0 }, null)
            .catch((e) => this.logger.warn(`1º contato: não moveu o card ${c.cardId}: ${e?.message ?? e}`));
        }
      }

      await this.finish(c.cardId, { status: 'enviado', conversationId, channelId, messageId: message.id });
      await this.notifySent(org, c, conversationId, channels.find((x) => x.id === channelId)?.name ?? 'WhatsApp Oficial');
      this.logger.log(`1º contato ENVIADO card=${c.cardId} conv=${conversationId} canal=${channelId}`);
      return 'enviado';
    } catch (err: any) {
      this.logger.error(`1º contato: erro no card ${c.cardId}: ${err?.message ?? err}`);
      await this.finish(c.cardId, { status: 'erro', motivo: 'falha', detalhe: String(err?.message ?? err).slice(0, 300) }).catch(() => undefined);
      await this.notifyFailure(org, c, 'Não consegui enviar a mensagem automática — chame o lead.').catch(() => undefined);
      return 'erro';
    }
  }

  // ── Checagens ───────────────────────────────────────────────────────

  /** O lead escreveu (em qualquer conversa do mesmo telefone) desde ~o formulário? */
  private async leadWrote(org: string, c: Candidate, last8: string): Promise<boolean> {
    const since = new Date(c.createdAt.getTime() - 2 * 3600_000);
    const rows = await this.prisma.$queryRaw<Array<{ x: number }>>`
      SELECT 1 AS x FROM messages m
      JOIN conversations cv ON cv.id = m.conversation_id
      JOIN contacts ct ON ct.id = cv.contact_id
      WHERE cv.organization_id = ${org}
        AND (cv.contact_id = ${c.contactId} OR right(regexp_replace(COALESCE(ct.phone, ''), '\\D', '', 'g'), 8) = ${last8})
        AND m.direction = 'INBOUND' AND m.created_at >= ${since}
      LIMIT 1`;
    return rows.length > 0;
  }

  /** Alguém do time já falou com o lead (Kortia, celular ou salesbot manual) desde o formulário? */
  private async humanContacted(org: string, c: Candidate, last8: string): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<Array<{ x: number }>>`
      SELECT 1 AS x FROM messages m
      JOIN conversations cv ON cv.id = m.conversation_id
      JOIN contacts ct ON ct.id = cv.contact_id
      WHERE cv.organization_id = ${org}
        AND (cv.contact_id = ${c.contactId} OR right(regexp_replace(COALESCE(ct.phone, ''), '\\D', '', 'g'), 8) = ${last8})
        AND m.created_at >= ${c.createdAt}
        AND ${humanOutboundSql('m')}
      LIMIT 1`;
    return rows.length > 0;
  }

  /** A vendedora já moveu/mexeu no card (evento com usuário)? */
  private async sellerMoved(cardId: string): Promise<boolean> {
    return (await this.prisma.cardEvent.count({ where: { cardId, userId: { not: null } } })) > 0;
  }

  // ── Estado e avisos ─────────────────────────────────────────────────

  private async finish(cardId: string, state: { status: Status } & Record<string, unknown>) {
    const value = JSON.stringify({ ...state, at: new Date().toISOString() });
    await this.prisma.$executeRaw`
      UPDATE cards SET metadata = jsonb_set(COALESCE(metadata, '{}'::jsonb), '{firstContact}', ${value}::jsonb)
      WHERE id = ${cardId}`;
  }

  private async notifySent(org: string, c: Candidate, conversationId: string, channelName: string) {
    if (!c.assignedToId) return;
    await this.notifications
      .notify({
        recipientId: c.assignedToId,
        organizationId: org,
        type: NotificationType.SYSTEM,
        title: '1º contato automático enviado',
        body: `${c.contactName ?? c.phone ?? 'Lead'} · formulário ${this.hora(c.createdAt)} — acompanhe a resposta no ${channelName}`,
        data: { kind: 'lead_first_contact', cardId: c.cardId, conversationId, pipelineId: c.pipelineId },
        collapseKey: `firstcontact:${c.cardId}`,
      })
      .catch((e) => this.logger.warn(`1º contato: aviso não enviado (${c.cardId}): ${e?.message ?? e}`));
  }

  private async notifyFailure(org: string, c: Candidate, msg: string) {
    if (!c.assignedToId) return;
    await this.notifications.notify({
      recipientId: c.assignedToId,
      organizationId: org,
      type: NotificationType.LEAD_WAITING,
      title: '1º contato automático não saiu',
      body: `${c.contactName ?? c.phone ?? 'Lead'} · formulário ${this.hora(c.createdAt)} — ${msg}`,
      data: { kind: 'lead_first_contact_failed', cardId: c.cardId, pipelineId: c.pipelineId },
      collapseKey: `firstcontact:${c.cardId}`,
    });
  }

  private hora(d: Date) {
    return d.toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  }

  private warnOnce(org: string, msg: string) {
    const last = this.warned.get(org) ?? 0;
    if (Date.now() - last < 60 * 60_000) return;
    this.warned.set(org, Date.now());
    this.logger.warn(msg);
  }

  // ── Dados auxiliares ────────────────────────────────────────────────

  private async officialChannels(org: string) {
    const rows = await this.prisma.channel.findMany({
      where: { organizationId: org, deletedAt: null, isActive: true, type: 'WHATSAPP_OFFICIAL' },
      select: { id: true, name: true, config: true },
      orderBy: { name: 'asc' },
    });
    return rows.map((r) => {
      const cfg = (r.config ?? {}) as Record<string, any>;
      const phone = cfg.displayPhoneNumber ?? cfg.phoneNumber ?? cfg.phone ?? cfg.number ?? null;
      return { id: r.id, name: r.name, phone: phone ? String(phone) : null, waba: (cfg.businessAccountId as string) ?? null };
    });
  }

  private async orgHours(org: string): Promise<ExpedienteOrg> {
    const o = await this.prisma.organization.findUnique({
      where: { id: org },
      select: { businessHours247: true, businessTimezone: true, businessHoursSchedule: true, businessHolidays: true },
    });
    const hasSchedule = !!o?.businessHoursSchedule && typeof o.businessHoursSchedule === 'object' && Object.keys(o.businessHoursSchedule as object).length > 0;
    return o && !o.businessHours247 && hasSchedule
      ? (o as ExpedienteOrg)
      : {
          businessHours247: false,
          businessTimezone: o?.businessTimezone || 'America/Sao_Paulo',
          businessHoursSchedule: FALLBACK_SCHEDULE as any,
          businessHolidays: o?.businessHolidays ?? null,
        };
  }

  // ── Tela de configuração ────────────────────────────────────────────

  /**
   * Tudo da tela: config, opções (oficiais, modelos aprovados, funis/etapas),
   * números dos últimos 7 dias e os últimos cards tratados.
   * Ex.: { config: {...}, opcoes: { canais, modelos, funis }, resumo: { enviado: 12, pulado: 30, erro: 1, motivos: {...} }, recentes: [...] }
   */
  async getConfig(org: string) {
    const o = await this.prisma.organization.findUnique({ where: { id: org }, select: { settings: true } });
    const config = readFirstContactConfig(o?.settings);
    const [canais, modelos, funis, stats, recentes] = await Promise.all([
      this.officialChannels(org),
      this.prisma.whatsappTemplate.findMany({
        where: { organizationId: org, status: 'APPROVED' },
        select: { id: true, name: true, language: true, bodyText: true, category: true, channelId: true, waba: true, components: true, externalId: true, source: true },
        orderBy: { name: 'asc' },
      }),
      this.prisma.pipeline.findMany({
        where: { organizationId: org },
        select: { id: true, name: true, stages: { select: { id: true, name: true, type: true }, orderBy: { order: 'asc' } } },
        orderBy: { name: 'asc' },
      }),
      this.prisma.$queryRaw<Array<{ status: string; motivo: string | null; n: bigint }>>`
        SELECT metadata->'firstContact'->>'status' AS status, metadata->'firstContact'->>'motivo' AS motivo, count(*) AS n
        FROM cards
        WHERE organization_id = ${org} AND metadata->'firstContact' IS NOT NULL
          AND (metadata->'firstContact'->>'at')::timestamptz >= now() - interval '7 days'
        GROUP BY 1, 2`,
      this.prisma.$queryRaw<Array<{ cardId: string; title: string; state: any; vendedora: string | null }>>`
        SELECT c.id AS "cardId", c.title, c.metadata->'firstContact' AS state, u.name AS vendedora
        FROM cards c LEFT JOIN users u ON u.id = c.assigned_to_id
        WHERE c.organization_id = ${org} AND c.metadata->'firstContact' IS NOT NULL
        ORDER BY (c.metadata->'firstContact'->>'at') DESC
        LIMIT 15`,
    ]);
    const resumo = { enviado: 0, pulado: 0, erro: 0, motivos: {} as Record<string, number> };
    for (const s of stats) {
      const n = Number(s.n);
      if (s.status === 'enviado' || s.status === 'pulado' || s.status === 'erro') resumo[s.status] += n;
      if (s.motivo) resumo.motivos[MOTIVO_LABEL[s.motivo] ?? s.motivo] = (resumo.motivos[MOTIVO_LABEL[s.motivo] ?? s.motivo] ?? 0) + n;
    }
    return {
      config,
      opcoes: {
        canais: canais.map(({ id, name }) => ({ id, name })),
        modelos: modelos
          .filter((m) => existsAtMeta(m)) // só os que existem de fato na Meta
          .map(({ externalId: _e, source: _s, ...m }) => ({ ...m, variaveis: countVars(m.bodyText) })),
        funis: funis.map((p) => ({ id: p.id, name: p.name, etapas: p.stages.filter((s) => s.type === 'NORMAL').map((s) => ({ id: s.id, name: s.name })) })),
      },
      resumo,
      recentes: recentes.map((r) => ({
        cardId: r.cardId,
        lead: r.title,
        vendedora: r.vendedora,
        status: r.state?.status ?? null,
        motivo: r.state?.motivo ? MOTIVO_LABEL[r.state.motivo] ?? r.state.motivo : null,
        at: r.state?.at ?? null,
      })),
    };
  }

  async saveConfig(org: string, raw: unknown) {
    let cfg: FirstContactConfig;
    try {
      cfg = sanitizeFirstContactConfig(raw);
    } catch (e: any) {
      throw new BadRequestException(e.message);
    }
    if (cfg.channelId) {
      const ch = await this.prisma.channel.findFirst({
        where: { id: cfg.channelId, organizationId: org, deletedAt: null, type: 'WHATSAPP_OFFICIAL' },
        select: { id: true },
      });
      if (!ch) throw new BadRequestException('Escolha um canal de WhatsApp Oficial');
    }
    if (cfg.templateId) {
      const t = await this.prisma.whatsappTemplate.findFirst({
        where: { id: cfg.templateId, organizationId: org },
        select: { status: true, bodyText: true, components: true, externalId: true, source: true },
      });
      if (!t) throw new BadRequestException('Modelo não encontrado');
      if (!existsAtMeta(t)) throw new BadRequestException('Esse modelo ainda não foi enviado à Meta — use "Enviar para aprovação" em Modelos');
      if (cfg.enabled && t.status !== 'APPROVED') throw new BadRequestException('O modelo ainda não foi aprovado pela Meta');
      if (countVars(t.bodyText) > 2) throw new BadRequestException('O modelo pode ter no máximo 2 variáveis: {{1}} cliente e {{2}} vendedora');
      const header = (Array.isArray(t.components) ? (t.components as any[]) : []).find((c) => String(c?.type).toUpperCase() === 'HEADER');
      if (header && (String(header.format ?? 'TEXT').toUpperCase() !== 'TEXT' || /\{\{\d+\}\}/.test(String(header.text ?? '')))) {
        throw new BadRequestException('Use um modelo sem imagem e sem variável no cabeçalho');
      }
    }
    if (cfg.toStageId) {
      const s = await this.prisma.pipelineStage.findFirst({
        where: { id: cfg.toStageId, pipeline: { organizationId: org } },
        select: { id: true },
      });
      if (!s) throw new BadRequestException('Etapa de destino inválida');
    }
    const o = await this.prisma.organization.findUnique({ where: { id: org }, select: { settings: true } });
    const settings = { ...((o?.settings as Record<string, any>) ?? {}), autoFirstContact: cfg };
    await this.prisma.organization.update({ where: { id: org }, data: { settings: settings as unknown as Prisma.InputJsonValue } });
    this.logger.log(`1º contato: config salva org=${org} ligado=${cfg.enabled} carência=${cfg.delayMinutes}min`);
    return this.getConfig(org);
  }
}
