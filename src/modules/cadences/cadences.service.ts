import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import {
  MessageContentType,
  MessageDirection,
  MessageStatus,
} from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { CADENCE_QUEUE } from './cadences.constants';
import { countVars, renderBody, templatePayload, templateParams } from '../lead-first-contact/first-contact.util';
import {
  ActionKind,
  GraphNode,
  WorkflowGraph,
  edgeTarget,
  nodeById,
  normalizeSteps,
  resolveGraph,
  startNode,
} from './cadences.graph';
import { KommoModel, kommoToGraph } from './kommo-import';
import { nextOpenFrom, isOpenAt } from '../../common/business-hours/business-hours.util';
import { BroadcastAudienceService } from '../broadcast/audience.service';
import {
  ORCAMENTO_SITUACOES_EXCLUIDAS,
  PEDIDO_SITUACOES_EXCLUIDAS,
} from '../proposal-recovery/proposal-recovery.constants';
import {
  PROPOSAL_SCAN_LIMIT,
  alreadyBought,
  buyerIndex,
  proposalWindow,
  readProposalTrigger,
  sanitizeProposalTrigger,
  situacaoExcluida,
  type ProposalTriggerConfig,
} from './proposal-trigger.util';

/** Passo TIPADO do workflow (formato linear legado, ainda aceito no input). */
export type WorkflowStep =
  | { type: 'message'; text: string }
  | { type: 'wait'; delayMinutes: number }
  | { type: 'action'; action: ActionKind; value?: string };

export interface LegacyStep {
  delayMinutes: number;
  text: string;
}
export interface CadenceOnEnd {
  tagName?: string;
  moveStageId?: string;
  close?: boolean;
}
export interface CadenceInput {
  name: string;
  description?: string | null;
  active?: boolean;
  triggerType?: 'MANUAL' | 'TAG_ADDED' | 'STAGE_ENTERED' | 'INACTIVITY' | 'PROPOSAL';
  triggerValue?: string | null;
  /** Filtros do gatilho PROPOSAL (ver proposal-trigger.util). */
  triggerConfig?: unknown;
  stopOnReply?: boolean;
  businessHoursOnly?: boolean;
  /** Janela de execução por horário: ALWAYS | BUSINESS_HOURS | OUTSIDE_HOURS. */
  runWindow?: 'ALWAYS' | 'BUSINESS_HOURS' | 'OUTSIDE_HOURS';
  /** Origens permitidas (channelIds). Vazio/ausente = todas. */
  channelFilter?: string[];
  steps?: Array<WorkflowStep | LegacyStep>;
  graph?: WorkflowGraph;
  onEnd?: CadenceOnEnd;
}

const RUNNABLE = ['RUNNING', 'WAITING'] as const;

/**
 * Salesbots (motor com RAMIFICAÇÕES). Cada bot é um grafo de nós; um
 * `CadenceRun` é uma execução que caminha pelo grafo guardando o nó atual
 * (`currentNodeId`). Nós de espera bifurcam entre `timeout` (cronômetro) e
 * `reply` (cliente respondeu). Cadências antigas (lineares) viram grafo
 * automaticamente via `resolveGraph` — sem migração de dados.
 */
@Injectable()
export class CadencesService implements OnModuleInit {
  private readonly logger = new Logger(CadencesService.name);

  /**
   * Agenda o scan de inatividade (job repetível na fila `cadence`). Roda de
   * hora em hora; BullMQ deduplica pela chave de repeat, então re-agendar a
   * cada boot é seguro.
   */
  async onModuleInit() {
    try {
      await this.queue.add(
        'inactivity-scan',
        { kind: 'inactivity-scan' },
        {
          repeat: { every: 60 * 60 * 1000 },
          removeOnComplete: true,
          removeOnFail: 20,
        },
      );
    } catch (err: any) {
      this.logger.warn(`Falha ao agendar inactivity-scan: ${err?.message ?? err}`);
    }
    // Gatilho por ORÇAMENTO lançado: varre a cada 15 min.
    try {
      await this.queue.add(
        'proposal-scan',
        { kind: 'proposal-scan' },
        { repeat: { every: 15 * 60 * 1000 }, removeOnComplete: true, removeOnFail: 20 },
      );
    } catch (err: any) {
      this.logger.warn(`Falha ao agendar proposal-scan: ${err?.message ?? err}`);
    }
  }

  constructor(
    private readonly prisma: PrismaService,
    @InjectQueue(CADENCE_QUEUE) private readonly queue: Queue,
    @InjectQueue('outbound-messages') private readonly outbound: Queue,
  ) {}

  // ─── CRUD ──────────────────────────────────────
  list(organizationId: string) {
    return this.prisma.cadence.findMany({
      where: { organizationId },
      orderBy: { createdAt: 'desc' },
      include: { _count: { select: { runs: true } } },
    });
  }

  async get(id: string, organizationId: string) {
    const c = await this.prisma.cadence.findUnique({ where: { id } });
    if (!c || c.organizationId !== organizationId) {
      throw new NotFoundException('Salesbot não encontrado');
    }
    return c;
  }

  /** Valida a config do gatilho PROPOSAL (400 com a mensagem para o usuário). */
  private triggerConfigFor(triggerType: string | undefined, raw: unknown): ProposalTriggerConfig | Record<string, never> {
    if (triggerType !== 'PROPOSAL') return {};
    try {
      return sanitizeProposalTrigger(raw ?? {});
    } catch (e: any) {
      throw new BadRequestException(e.message);
    }
  }

  create(organizationId: string, dto: CadenceInput) {
    const triggerConfig = this.triggerConfigFor(dto.triggerType, dto.triggerConfig);
    return this.prisma.cadence.create({
      data: {
        organizationId,
        name: dto.name,
        description: dto.description ?? null,
        active: dto.active ?? true,
        triggerType: dto.triggerType ?? 'MANUAL',
        triggerValue: dto.triggerValue ?? null,
        triggerConfig: triggerConfig as any,
        stopOnReply: dto.stopOnReply ?? true,
        businessHoursOnly: dto.businessHoursOnly ?? false,
        runWindow: dto.runWindow ?? 'ALWAYS',
        channelFilter: (dto.channelFilter ?? []) as any,
        steps: (dto.steps ?? []) as any,
        graph: (dto.graph ?? {}) as any,
        onEnd: (dto.onEnd ?? {}) as any,
      },
    });
  }

  async update(id: string, organizationId: string, dto: CadenceInput) {
    const cur = await this.get(id, organizationId);
    const tType = dto.triggerType ?? cur.triggerType;
    const triggerConfig =
      dto.triggerConfig !== undefined || dto.triggerType !== undefined
        ? this.triggerConfigFor(tType, dto.triggerConfig ?? cur.triggerConfig)
        : undefined;
    return this.prisma.cadence.update({
      where: { id },
      data: {
        ...(dto.name !== undefined ? { name: dto.name } : {}),
        ...(dto.description !== undefined ? { description: dto.description } : {}),
        ...(dto.active !== undefined ? { active: dto.active } : {}),
        ...(dto.triggerType !== undefined ? { triggerType: dto.triggerType } : {}),
        ...(dto.triggerValue !== undefined ? { triggerValue: dto.triggerValue } : {}),
        ...(triggerConfig !== undefined ? { triggerConfig: triggerConfig as any } : {}),
        ...(dto.stopOnReply !== undefined ? { stopOnReply: dto.stopOnReply } : {}),
        ...(dto.businessHoursOnly !== undefined
          ? { businessHoursOnly: dto.businessHoursOnly }
          : {}),
        ...(dto.runWindow !== undefined ? { runWindow: dto.runWindow } : {}),
        ...(dto.channelFilter !== undefined
          ? { channelFilter: dto.channelFilter as any }
          : {}),
        ...(dto.steps !== undefined ? { steps: dto.steps as any } : {}),
        ...(dto.graph !== undefined ? { graph: dto.graph as any } : {}),
        ...(dto.onEnd !== undefined ? { onEnd: dto.onEnd as any } : {}),
      },
    });
  }

  async remove(id: string, organizationId: string) {
    await this.get(id, organizationId);
    await this.prisma.cadence.delete({ where: { id } });
  }

  /**
   * Duplica um Salesbot: copia todo o fluxo (grafo/steps), gatilho, origens e
   * opções, com nome "<nome> (cópia)". Nasce PAUSADO (active=false) pra evitar
   * dois bots disparando no mesmo gatilho antes de a pessoa revisar.
   */
  async duplicate(id: string, organizationId: string) {
    const c = await this.get(id, organizationId);
    return this.prisma.cadence.create({
      data: {
        organizationId,
        name: `${c.name} (cópia)`,
        description: c.description ?? null,
        active: false,
        triggerType: c.triggerType,
        triggerValue: c.triggerValue,
        triggerConfig: c.triggerConfig as any,
        stopOnReply: c.stopOnReply,
        businessHoursOnly: c.businessHoursOnly,
        runWindow: (c as { runWindow?: string }).runWindow ?? 'ALWAYS',
        channelFilter: c.channelFilter as any,
        steps: c.steps as any,
        graph: c.graph as any,
        onEnd: c.onEnd as any,
      },
    });
  }

  /**
   * Para UMA execução de salesbot (por runId) nesta conversa. Usado pelo botão
   * "parar" do popover. Verifica que o run pertence à org via a cadência.
   */
  async stopRun(runId: string, organizationId: string) {
    const run = await this.prisma.cadenceRun.findUnique({
      where: { id: runId },
      include: { cadence: { select: { organizationId: true } } },
    });
    if (!run || run.cadence.organizationId !== organizationId) {
      throw new NotFoundException('Execução de salesbot não encontrada');
    }
    if ((RUNNABLE as readonly string[]).includes(run.status)) {
      await this.finish(runId, 'STOPPED', 'parado_manualmente');
      this.logger.log(
        `Salesbot parado manualmente (run ${runId}) conv ${run.conversationId}`,
      );
    }
    return { stopped: true };
  }

  /**
   * Importa bots exportados do Kommo. Cada arquivo vira um Salesbot com o grafo
   * convertido. Dedupe por nome: bots já existentes são pulados (reimport seguro).
   * Retorna resumo por bot (nós, avisos) pronto pro frontend renderizar.
   */
  async importKommo(
    organizationId: string,
    files: Array<{ name: string; model: KommoModel }>,
  ): Promise<{
    created: number;
    skipped: number;
    results: Array<{
      name: string;
      status: 'created' | 'skipped' | 'error';
      nodes?: number;
      warnings?: string[];
      error?: string;
    }>;
  }> {
    const existing = await this.prisma.cadence.findMany({
      where: { organizationId },
      select: { name: true },
    });
    const existingNames = new Set(existing.map((c) => c.name.trim().toLowerCase()));

    const results: Array<{
      name: string;
      status: 'created' | 'skipped' | 'error';
      nodes?: number;
      warnings?: string[];
      error?: string;
    }> = [];
    let created = 0;
    let skipped = 0;

    for (const f of files ?? []) {
      const name = (f?.name ?? '').trim();
      if (!name) {
        results.push({ name: '(sem nome)', status: 'error', error: 'nome ausente' });
        continue;
      }
      if (existingNames.has(name.toLowerCase())) {
        results.push({ name, status: 'skipped' });
        skipped++;
        continue;
      }
      try {
        const { graph, warnings } = kommoToGraph(f.model ?? {});
        await this.create(organizationId, {
          name,
          triggerType: 'MANUAL',
          stopOnReply: true,
          graph,
          onEnd: {},
        });
        existingNames.add(name.toLowerCase());
        created++;
        results.push({
          name,
          status: 'created',
          nodes: graph.nodes.length,
          warnings,
        });
      } catch (err: any) {
        this.logger.warn(`Falha ao importar bot "${name}": ${err?.message ?? err}`);
        results.push({ name, status: 'error', error: err?.message ?? 'erro' });
      }
    }
    return { created, skipped, results };
  }

  // ─── Disparo ───────────────────────────────────
  /**
   * Inicia o bot numa conversa. Idempotente por conversa (não duplica se já há
   * um run em andamento dessa cadência). Cria o run apontando para o nó de
   * entrada e enfileira o avanço no worker (não bloqueia o caller).
   */
  /**
   * Vincula automaticamente os NÓS DE MENSAGEM de um Salesbot aos templates
   * APROVADOS da org, casando por similaridade de texto (útil pra bots
   * importados do Kommo, cujos nós têm o mesmo texto dos templates). Assim, fora
   * da janela de 24h, o nó envia o template certo em vez de ser bloqueado.
   * execute=false = prévia (não salva).
   */
  async autoLinkTemplates(
    id: string,
    organizationId: string,
    execute = false,
  ): Promise<{
    total: number;
    linked: number;
    execute: boolean;
    results: Array<{
      nodeId: string;
      text: string;
      template: string | null;
      score: number;
    }>;
  }> {
    const cadence = await this.get(id, organizationId);
    const graph = resolveGraph(cadence);
    const templates = await this.prisma.whatsappTemplate.findMany({
      where: { organizationId, status: 'APPROVED' },
      select: { id: true, name: true, bodyText: true },
    });
    const norm = (s: string) =>
      (s || '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[̀-ͯ]/g, '') // acentos
        .replace(/\{\{\s*\d+\s*\}\}/g, ' ') // variáveis {{1}}
        .replace(/[^\p{L}\p{N}]+/gu, ' ') // pontuação/emoji
        .trim();
    const tokens = (s: string) => new Set(norm(s).split(' ').filter(Boolean));
    const sim = (a: Set<string>, b: Set<string>) => {
      if (a.size === 0 || b.size === 0) return 0;
      let inter = 0;
      for (const t of a) if (b.has(t)) inter += 1;
      return inter / (a.size + b.size - inter); // Jaccard
    };
    const tpl = templates.map((t) => ({ ...t, tok: tokens(t.bodyText) }));

    const results: Array<{
      nodeId: string;
      text: string;
      template: string | null;
      score: number;
    }> = [];
    for (const node of graph.nodes) {
      if (node.type !== 'message' || !node.text?.trim()) continue;
      const nt = tokens(node.text);
      let best: (typeof tpl)[number] | null = null;
      let bestScore = 0;
      for (const t of tpl) {
        const sc = sim(nt, t.tok);
        if (sc > bestScore) {
          bestScore = sc;
          best = t;
        }
      }
      const matched = best && bestScore >= 0.6 ? best : null;
      if (matched && execute) node.templateId = matched.id;
      results.push({
        nodeId: node.id,
        text: node.text.slice(0, 60),
        template: matched ? matched.name : null,
        score: Math.round(bestScore * 100) / 100,
      });
    }

    if (execute) {
      await this.prisma.cadence.update({
        where: { id },
        data: { graph: graph as any },
      });
    }
    return {
      total: results.length,
      linked: results.filter((r) => r.template).length,
      execute,
      results,
    };
  }

  /** Salesbots ATIVOS (RUNNING/WAITING) operando uma conversa. */
  async activeForConversation(organizationId: string, conversationId: string) {
    const runs = await this.prisma.cadenceRun.findMany({
      where: {
        conversationId,
        status: { in: RUNNABLE as any },
        cadence: { organizationId },
      },
      select: {
        id: true,
        status: true,
        currentNodeId: true,
        startedAt: true,
        cadence: { select: { id: true, name: true } },
      },
      orderBy: { startedAt: 'desc' },
    });
    return runs.map((r) => ({
      runId: r.id,
      status: r.status,
      cadenceId: r.cadence.id,
      name: r.cadence.name,
      startedAt: r.startedAt,
    }));
  }

  async start(
    id: string,
    organizationId: string,
    conversationId: string,
    /** Quem clicou para disparar (Salesbot manual); null = gatilho automático. */
    startedById?: string | null,
  ): Promise<{ started: boolean; reason?: string }> {
    const cadence = await this.get(id, organizationId);
    if (!cadence.active) return { started: false, reason: 'inactive' };

    // Filtro de ORIGEM: se o bot está restrito a canais específicos, só dispara
    // quando a conversa é de um desses canais. Vazio = todas as origens.
    const channelFilter = Array.isArray(cadence.channelFilter)
      ? (cadence.channelFilter as string[])
      : [];
    if (channelFilter.length > 0) {
      const conv = await this.prisma.conversation.findFirst({
        where: { id: conversationId, organizationId },
        select: { channelId: true },
      });
      if (!conv || !channelFilter.includes(conv.channelId)) {
        return { started: false, reason: 'channel_filtered' };
      }
    }

    // Janela por HORÁRIO (Expediente da org): BUSINESS_HOURS só dispara dentro
    // do expediente; OUTSIDE_HOURS só dispara fora (ex.: aviso de fora de hora).
    const runWindow = (cadence as { runWindow?: string }).runWindow ?? 'ALWAYS';
    if (runWindow === 'BUSINESS_HOURS' || runWindow === 'OUTSIDE_HOURS') {
      const org = await this.prisma.organization.findUnique({
        where: { id: organizationId },
        select: {
          businessHours247: true,
          businessTimezone: true,
          businessHoursSchedule: true,
          businessHolidays: true,
        },
      });
      const open = org ? isOpenAt(org) : true;
      if (runWindow === 'BUSINESS_HOURS' && !open) {
        return { started: false, reason: 'outside_business_hours' };
      }
      if (runWindow === 'OUTSIDE_HOURS' && open) {
        return { started: false, reason: 'within_business_hours' };
      }
    }

    const graph = resolveGraph(cadence);
    const entry = startNode(graph);
    if (!entry) return { started: false, reason: 'empty_graph' };

    const existing = await this.prisma.cadenceRun.findFirst({
      where: { cadenceId: id, conversationId, status: { in: RUNNABLE as any } },
    });
    if (existing) return { started: false, reason: 'already_running' };

    // Guard-rail de configuração: se o nó inicial não tem aresta 'out', o motor
    // percorre o grafo e encerra sem enviar nada — de forma SILENCIOSA. Avisa
    // alto (com nome do bot e conv) para o problema não passar batido no log.
    if (!edgeTarget(graph, entry.id, 'out')) {
      this.logger.warn(
        `Salesbot "${cadence.name}": nó inicial "${entry.id}" sem conexão de saída ('out') — nenhuma mensagem será enviada (conv ${conversationId}). Reconecte o "Iniciar robô" ao primeiro passo no editor e salve.`,
      );
    }

    const run = await this.prisma.cadenceRun.create({
      data: {
        cadenceId: id,
        conversationId,
        status: 'RUNNING',
        currentStep: 0,
        currentNodeId: entry.id,
      },
    });
    await this.enqueueAdvance(run.id, entry.id, 0);
    // Auditoria: registra o disparo do Salesbot na timeline da conversa,
    // com o GATILHO — assim o painel "Logs da conversa" mostra por que a
    // automação rodou (entrou na etapa, tag, inatividade, manual). Best-effort.
    void this.prisma.conversationAuditLog
      .create({
        data: {
          conversationId,
          actorId: startedById ?? null,
          action: 'CADENCE_STARTED',
          toValue: cadence.name,
          metadata: {
            cadenceId: id,
            cadenceRunId: run.id,
            triggerType: cadence.triggerType,
            triggerValue: cadence.triggerValue ?? null,
          },
        },
      })
      .catch(() => undefined);
    this.logger.log(
      `Salesbot "${cadence.name}" iniciado (run ${run.id}) conv ${conversationId}`,
    );
    return { started: true };
  }

  /**
   * Auto-disparo por TAG: inicia todo bot ativo cujo gatilho é essa tag.
   * Best-effort (não lança). Chamado pelos hooks de tagueamento.
   */
  async onTagAdded(
    organizationId: string,
    conversationId: string,
    tagName: string,
  ): Promise<void> {
    try {
      const cadences = await this.prisma.cadence.findMany({
        where: {
          organizationId,
          active: true,
          triggerType: 'TAG_ADDED',
          triggerValue: tagName,
        },
        select: { id: true },
      });
      for (const c of cadences) {
        await this.start(c.id, organizationId, conversationId).catch(() => undefined);
      }
    } catch (err: any) {
      this.logger.warn(`onTagAdded falhou (tag ${tagName}): ${err?.message ?? err}`);
    }
  }

  /**
   * Auto-disparo por ETAPA: chamado quando um card entra numa etapa do funil.
   * Inicia todo bot ativo cujo gatilho é STAGE_ENTERED nessa etapa (stageId).
   * Best-effort — espelha o "executar robô ao mover para a etapa" do Kommo.
   */
  async onStageEntered(
    organizationId: string,
    conversationId: string,
    stageId: string,
  ): Promise<void> {
    try {
      const cadences = await this.prisma.cadence.findMany({
        where: {
          organizationId,
          active: true,
          triggerType: 'STAGE_ENTERED',
          triggerValue: stageId,
        },
        select: { id: true },
      });
      for (const c of cadences) {
        await this.start(c.id, organizationId, conversationId).catch(() => undefined);
      }
    } catch (err: any) {
      this.logger.warn(`onStageEntered falhou (stage ${stageId}): ${err?.message ?? err}`);
    }
  }

  /**
   * REENGAJAMENTO POR INATIVIDADE. Para cada bot com gatilho INACTIVITY
   * (triggerValue = nº de dias), acha conversas paradas há ≥ N dias (e ≤ 90d,
   * pra não ressuscitar leads mortos), sem run prévio dessa cadência, e inicia
   * o bot. Chamado pelo job repetível. Best-effort.
   */
  async scanInactivity(): Promise<void> {
    const cadences = await this.prisma.cadence.findMany({
      where: { active: true, triggerType: 'INACTIVITY' },
    });
    const now = Date.now();
    for (const c of cadences) {
      try {
        const days = Math.max(1, Number(c.triggerValue) || 1);
        const cutoff = new Date(now - days * 86_400_000);
        const floor = new Date(now - 90 * 86_400_000);
        const convs = await this.prisma.conversation.findMany({
          where: {
            organizationId: c.organizationId,
            status: { not: 'CLOSED' },
            lastMessageAt: { lt: cutoff, gt: floor },
          },
          select: { id: true },
          take: 300,
        });
        if (convs.length === 0) continue;
        const ids = convs.map((x) => x.id);
        const runs = await this.prisma.cadenceRun.findMany({
          where: { cadenceId: c.id, conversationId: { in: ids } },
          select: { conversationId: true },
        });
        const already = new Set(runs.map((r) => r.conversationId));
        for (const conv of convs) {
          if (already.has(conv.id)) continue;
          await this.start(c.id, c.organizationId, conv.id).catch(() => undefined);
        }
      } catch (err: any) {
        this.logger.warn(
          `scanInactivity falhou (cadence ${c.id}): ${err?.message ?? err}`,
        );
      }
    }
  }

  // ─── Gatilho por ORÇAMENTO lançado (PROPOSAL) ─────────────────

  /**
   * Orçamentos do Tiny elegíveis para um bot PROPOSAL (ver proposal-trigger.util).
   * Retorna os elegíveis (mais antigos primeiro) — sem decidir a conversa.
   * Ex.: findProposalCandidates(org, { minDays: 2, maxDays: 30, ... }, cadenceId)
   *   → [{ id: 'doc1', contactId: 'ct1', numero: '1203', valor: 1800, data, clienteNome }]
   */
  private async findProposalCandidates(organizationId: string, cfg: ProposalTriggerConfig, cadenceId: string | null) {
    const { from, to } = proposalWindow(new Date(), cfg);
    const docs = await this.prisma.tinyDocument.findMany({
      where: {
        organizationId,
        kind: 'ORCAMENTO',
        contactId: { not: null },
        OR: [{ data: { gte: from, lte: to } }, { data: null, createdAt: { gte: from, lte: to } }],
        ...(cfg.minValue ? { valor: { gte: cfg.minValue } } : {}),
      },
      select: { id: true, numero: true, data: true, createdAt: true, valor: true, situacao: true, contactId: true, clienteNome: true, clienteTelefone: true, clienteCpfCnpj: true, clienteEmail: true },
      orderBy: [{ data: 'asc' }, { createdAt: 'asc' }],
      take: 1000,
    });
    let list = docs.filter((d) => !situacaoExcluida(d.situacao, ORCAMENTO_SITUACOES_EXCLUIDAS));
    if (!list.length) return [];

    // Já entrou neste bot (iniciado ou pulado de vez)?
    if (cadenceId) {
      const done = await this.prisma.cadenceEnrollment.findMany({
        where: { cadenceId, refKey: { in: list.map((d) => d.id) } },
        select: { refKey: true },
      });
      const set = new Set(done.map((e) => e.refKey));
      list = list.filter((d) => !set.has(d.id));
      if (!list.length) return [];
    }

    // Filtros do lead (mesma regra do Disparo em massa): funil/etapa, sem
    // resposta há N dias e sem opt-out.
    const contactIds = [...new Set(list.map((d) => d.contactId as string))];
    const audience = new BroadcastAudienceService(this.prisma);
    const okContacts = await this.prisma.contact.findMany({
      where: {
        AND: [
          audience.buildWhere(organizationId, {
            hasOrcamento: true,
            pipelineId: cfg.pipelineId ?? undefined,
            stageId: cfg.stageId ?? undefined,
            noReplyDays: cfg.noReplyDays || undefined,
          }),
          { id: { in: contactIds } },
        ],
      },
      select: { id: true, phone: true, email: true, name: true },
    });
    const ok = new Set(okContacts.map((c) => c.id));
    list = list.filter((d) => ok.has(d.contactId as string));
    if (!list.length || !cfg.excludePedido) return list;

    // JÁ COMPROU (qualquer data, pedido não cancelado)? Compara a identidade do
    // comprador — contato, telefone, CPF/CNPJ, e-mail e nome completo —, porque o pedido do Tiny
    // nem sempre está ligado ao mesmo contato do orçamento (lead duplicado).
    const pedidos = await this.prisma.$queryRaw<
      Array<{ contactId: string | null; telefone: string | null; contatoTelefone: string | null; cpfCnpj: string | null; email: string | null; contatoEmail: string | null; nome: string | null; contatoNome: string | null; situacao: string | null }>
    >`
      SELECT d.contact_id AS "contactId", d.cliente_telefone AS telefone, c.phone AS "contatoTelefone",
             d.cliente_cpf_cnpj AS "cpfCnpj", d.cliente_email AS email, c.email AS "contatoEmail",
             d.cliente_nome AS nome, c.name AS "contatoNome", d.situacao
      FROM tiny_documents d
      LEFT JOIN contacts c ON c.id = d.contact_id
      WHERE d.organization_id = ${organizationId} AND d.kind = 'PEDIDO'`;
    const idx = buyerIndex(pedidos.filter((p) => !situacaoExcluida(p.situacao, PEDIDO_SITUACOES_EXCLUIDAS)));
    const contato = new Map(okContacts.map((c) => [c.id, c]));

    // O cliente DISSE que já comprou: tocou "Já Comprei" (ou escreveu isso) em
    // qualquer conversa, ou a vendedora marcou a etiqueta "Já comprou".
    const disse = await this.prisma.$queryRaw<Array<{ id: string }>>`
      SELECT ct.id FROM contacts ct
      WHERE ct.id = ANY(${[...ok]}::text[])
        AND (
          EXISTS (
            SELECT 1 FROM contact_tags x JOIN tags t ON t.id = x.tag_id
            WHERE x.contact_id = ct.id
              AND translate(lower(t.name), 'áã', 'aa') IN ('ja comprou', 'ja comprei', 'cliente ja comprou')
          )
          OR EXISTS (
            SELECT 1 FROM conversations cv JOIN messages m ON m.conversation_id = cv.id
            WHERE cv.contact_id = ct.id AND m.direction = 'INBOUND'
              AND (
                translate(lower(coalesce(m.metadata->'rawPayload'->'button'->>'text', '')), 'á', 'a') = 'ja comprei'
                OR translate(lower(trim(coalesce(m.content->>'text', ''))), 'á', 'a') IN ('ja comprei', 'ja comprei!', 'ja comprei.')
              )
          )
        )`;
    const jaComprou = new Set(disse.map((r) => r.id));

    return list.filter((d) => {
      const ct = contato.get(d.contactId as string);
      if (jaComprou.has(d.contactId as string)) return false;
      return !alreadyBought(
        {
          contactId: d.contactId,
          telefones: [d.clienteTelefone, ct?.phone],
          cpfCnpj: d.clienteCpfCnpj,
          emails: [d.clienteEmail, ct?.email],
          nomes: [d.clienteNome, ct?.name],
        },
        idx,
      );
    });
  }

  /**
   * Varredura dos bots PROPOSAL (job a cada 15 min). Cada orçamento entra uma
   * vez (cadence_enrollments). Um orçamento por cliente por rodada; cliente já
   * abordado por este bot na janela (maxDays) não recebe de novo. Usa a conversa
   * mais recente do cliente num canal que pode disparar (sem trava de follow-up
   * e dentro das origens do bot). Fora do horário do bot, tenta na próxima.
   */
  async scanProposals(): Promise<void> {
    const cadences = await this.prisma.cadence.findMany({ where: { active: true, triggerType: 'PROPOSAL' } });
    for (const c of cadences) {
      try {
        const cfg = readProposalTrigger(c.triggerConfig);
        const cands = await this.findProposalCandidates(c.organizationId, cfg, c.id);
        const channelFilter = Array.isArray(c.channelFilter) ? (c.channelFilter as string[]) : [];
        const since = new Date(Date.now() - cfg.maxDays * 86_400_000);
        const seen = new Set<string>();
        let started = 0;
        let pulados = 0;
        for (const d of [...cands].reverse()) {
          // mais recente primeiro: o último orçamento de cada cliente é o que vale
          if (started >= PROPOSAL_SCAN_LIMIT) break;
          const contactId = d.contactId as string;
          if (seen.has(contactId)) continue;
          seen.add(contactId);

          const convs = await this.prisma.conversation.findMany({
            where: {
              organizationId: c.organizationId,
              contactId,
              isGroup: false,
              channel: { followUpBlocked: false, deletedAt: null },
              ...(channelFilter.length ? { channelId: { in: channelFilter } } : {}),
            },
            orderBy: [{ lastMessageAt: { sort: 'desc', nulls: 'last' } }],
            select: { id: true },
            take: 5,
          });
          if (!convs.length) continue; // sem conversa que possa disparar: tenta de novo depois

          const recent = await this.prisma.cadenceEnrollment.findFirst({
            where: { cadenceId: c.id, status: 'started', conversationId: { in: convs.map((x) => x.id) }, createdAt: { gte: since } },
            select: { id: true },
          });
          if (recent) {
            await this.prisma.cadenceEnrollment
              .create({ data: { cadenceId: c.id, refKey: d.id, conversationId: convs[0].id, status: 'skipped', reason: 'ja_abordado' } })
              .catch(() => undefined);
            pulados++;
            continue;
          }

          // Reserva (idempotente) e dispara.
          let enrollmentId: string;
          try {
            enrollmentId = (
              await this.prisma.cadenceEnrollment.create({
                data: { cadenceId: c.id, refKey: d.id, conversationId: convs[0].id, status: 'started' },
                select: { id: true },
              })
            ).id;
          } catch {
            continue; // outra rodada já pegou
          }
          const res = await this.start(c.id, c.organizationId, convs[0].id).catch((e: any) => ({
            started: false,
            reason: `erro: ${e?.message ?? e}`,
          }));
          if (res.started) {
            started++;
          } else if (res.reason === 'outside_business_hours' || res.reason === 'within_business_hours') {
            await this.prisma.cadenceEnrollment.delete({ where: { id: enrollmentId } }).catch(() => undefined);
          } else {
            await this.prisma.cadenceEnrollment
              .update({ where: { id: enrollmentId }, data: { status: 'skipped', reason: String(res.reason ?? '').slice(0, 200) } })
              .catch(() => undefined);
            pulados++;
          }
        }
        if (started || pulados) {
          this.logger.log(`Salesbot "${c.name}" (orçamento): iniciados=${started} pulados=${pulados}`);
        }
      } catch (err: any) {
        this.logger.warn(`scanProposals falhou (cadence ${c.id}): ${err?.message ?? err}`);
      }
    }
  }

  /**
   * Prévia para a tela: quantos orçamentos entrariam AGORA com estes filtros e
   * uma amostra. Ex.: { total: 37, amostra: [{ orcamento: '1203', cliente: 'Ana', valor: 1800, data }] }
   */
  async previewProposals(organizationId: string, raw: unknown, cadenceId?: string | null) {
    let cfg: ProposalTriggerConfig;
    try {
      cfg = sanitizeProposalTrigger(raw ?? {});
    } catch (e: any) {
      throw new BadRequestException(e.message);
    }
    if (cadenceId) await this.get(cadenceId, organizationId);
    const cands = await this.findProposalCandidates(organizationId, cfg, cadenceId ?? null);
    const clientes = new Set(cands.map((d) => d.contactId));
    return {
      total: cands.length,
      clientes: clientes.size,
      amostra: [...cands]
        .reverse()
        .slice(0, 10)
        .map((d) => ({
          orcamento: d.numero,
          cliente: d.clienteNome,
          valor: d.valor != null ? Number(d.valor) : null,
          data: d.data ?? d.createdAt,
        })),
    };
  }

  // ─── Motor (grafo) ─────────────────────────────
  private async enqueueAdvance(runId: string, nodeId: string, delayMs = 0) {
    await this.queue.add(
      'cadence-advance',
      { runId, nodeId, kind: 'advance' },
      {
        delay: Math.max(0, Math.round(delayMs)),
        attempts: 3,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: true,
        removeOnFail: 50,
      },
    );
  }

  private async scheduleTimeout(runId: string, node: GraphNode, orgId: string) {
    const minutes = Number(node.delayMinutes) || 0;
    let fireAt = Date.now() + minutes * 60_000;
    // "Só em horário comercial": empurra o disparo pro próximo instante DENTRO
    // do Expediente canônico da org (24/7, agenda por dia, feriados).
    if (node.businessHoursOnly) {
      const org = await this.prisma.organization.findUnique({
        where: { id: orgId },
        select: {
          businessHours247: true,
          businessTimezone: true,
          businessHoursSchedule: true,
          businessHolidays: true,
        },
      });
      if (org) fireAt = nextOpenFrom(org, fireAt);
    }
    await this.queue.add(
      'cadence-timeout',
      { runId, nodeId: node.id, kind: 'timeout' },
      {
        delay: Math.max(0, fireAt - Date.now()),
        attempts: 3,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: true,
        removeOnFail: 50,
      },
    );
  }

  /**
   * Caminha pelo grafo a partir de `fromNodeId`, executando nós sem espera
   * (message/action/start) em sequência até topar num `wait` (agenda timeout e
   * para) ou `stop` (finaliza). Guard contra grafos cíclicos.
   */
  async advance(runId: string, fromNodeId: string): Promise<void> {
    let nodeId: string | null = fromNodeId;

    for (let guard = 0; guard < 200 && nodeId; guard++) {
      const run = await this.prisma.cadenceRun.findUnique({ where: { id: runId } });
      if (!run || !(RUNNABLE as readonly string[]).includes(run.status)) return;

      const cadence = await this.prisma.cadence.findUnique({
        where: { id: run.cadenceId },
      });
      if (!cadence || !cadence.active) {
        await this.finish(runId, 'DONE', 'cadence_inactive');
        return;
      }

      const graph = resolveGraph(cadence);
      const node = nodeById(graph, nodeId);
      if (!node) {
        await this.finish(runId, 'DONE', 'node_missing');
        return;
      }

      await this.prisma.cadenceRun.update({
        where: { id: runId },
        data: { currentNodeId: nodeId, status: 'RUNNING' },
      });

      if (node.type === 'stop') {
        await this.applyOnEnd(cadence, run.conversationId);
        await this.finish(runId, 'DONE', null);
        return;
      }

      if (node.type === 'wait') {
        await this.prisma.cadenceRun.update({
          where: { id: runId },
          data: { status: 'WAITING' },
        });
        await this.scheduleTimeout(runId, node, cadence.organizationId);
        return; // aguarda timeout OU reply
      }

      if (node.type === 'message') {
        if (node.text?.trim() || node.templateId || node.mediaUrl) {
          const res = await this.sendMessage(
            run.conversationId,
            cadence.organizationId,
            node.text ?? '',
            node.templateId,
            node.mediaUrl
              ? {
                  url: node.mediaUrl,
                  type: node.mediaType,
                  fileName: node.fileName,
                }
              : undefined,
          );
          // Fora da janela de 24h e sem template aprovado → NÃO envia e PARA o
          // bot, pra nunca mandar mensagem livre fora do template (Meta).
          if (res === 'blocked') {
            await this.finish(runId, 'STOPPED', 'outside_24h_no_template');
            return;
          }
        }
      } else if (node.type === 'action') {
        await this.applyAction(cadence.organizationId, run.conversationId, {
          action: node.action ?? 'close',
          value: node.value,
        });
        if (node.action === 'close') {
          await this.finish(runId, 'DONE', 'closed');
          return;
        }
      }

      // start / message / action → segue pela saída "out"
      const nextOut = edgeTarget(graph, node.id, 'out');
      if (!nextOut) {
        this.logger.warn(
          `Salesbot "${cadence.name}": nó "${node.id}" (${node.type}) sem aresta 'out' na conv ${run.conversationId} — o robô encerra AQUI sem seguir para o próximo passo. Verifique a conexão no editor.`,
        );
      }
      nodeId = nextOut;
    }

    // sem próximo nó → encerra
    await this.finish(runId, 'DONE', null);
  }

  /** Cronômetro de um nó de espera estourou → pega a saída "timeout". */
  async onTimeout(runId: string, nodeId: string): Promise<void> {
    const run = await this.prisma.cadenceRun.findUnique({ where: { id: runId } });
    // Stale guard: só age se o run ainda espera NESTE nó (reply pode ter
    // movido o cursor antes do timeout chegar).
    if (!run || run.status !== 'WAITING' || run.currentNodeId !== nodeId) return;

    const cadence = await this.prisma.cadence.findUnique({
      where: { id: run.cadenceId },
    });
    if (!cadence || !cadence.active) {
      await this.finish(runId, 'DONE', 'cadence_inactive');
      return;
    }
    const graph = resolveGraph(cadence);
    const next = edgeTarget(graph, nodeId, 'timeout') ?? edgeTarget(graph, nodeId, 'out');
    if (!next) {
      await this.applyOnEnd(cadence, run.conversationId);
      await this.finish(runId, 'DONE', null);
      return;
    }
    await this.advance(runId, next);
  }

  /**
   * Cliente respondeu na conversa. Para cada run em espera:
   *   - se o nó atual (wait) tem saída "reply", segue por ela (ramificação);
   *   - senão, se `stopOnReply`, encerra o run (comportamento clássico).
   * Best-effort — chamado pelo pipeline de inbound.
   */
  async onCustomerReply(conversationId: string): Promise<void> {
    try {
      const runs = await this.prisma.cadenceRun.findMany({
        where: { conversationId, status: { in: RUNNABLE as any } },
      });
      for (const run of runs) {
        const cadence = await this.prisma.cadence.findUnique({
          where: { id: run.cadenceId },
        });
        if (!cadence) continue;
        const graph = resolveGraph(cadence);
        const node = nodeById(graph, run.currentNodeId);
        const replyTarget =
          node && node.type === 'wait' ? edgeTarget(graph, node.id, 'reply') : null;

        if (replyTarget) {
          await this.advance(run.id, replyTarget);
        } else if (cadence.stopOnReply) {
          await this.finish(run.id, 'STOPPED', 'cliente_respondeu');
        }
      }
    } catch (err: any) {
      this.logger.warn(
        `onCustomerReply falhou (conv ${conversationId}): ${err?.message ?? err}`,
      );
    }
  }

  /**
   * Um HUMANO assumiu a conversa (atendente enviou mensagem no inbox).
   * Interrompe os salesbots em andamento pra não competir com a pessoa nem
   * mandar o próximo passo automático por cima do atendimento. Best-effort.
   */
  async stopActiveForConversation(
    conversationId: string,
    reason = 'humano_assumiu',
  ): Promise<void> {
    try {
      const runs = await this.prisma.cadenceRun.findMany({
        where: { conversationId, status: { in: RUNNABLE as any } },
        select: { id: true },
      });
      for (const run of runs) {
        await this.finish(run.id, 'STOPPED', reason);
      }
      if (runs.length > 0) {
        this.logger.log(
          `Salesbot(s) interrompidos na conv ${conversationId} (${runs.length}) — ${reason}`,
        );
      }
    } catch (err: any) {
      this.logger.warn(
        `stopActiveForConversation falhou (conv ${conversationId}): ${err?.message ?? err}`,
      );
    }
  }

  /**
   * LEGADO: consome jobs `cadence-step` que ainda possam estar na fila (em voo
   * antes do deploy do motor de grafo). Executa o passo linear e agenda o
   * próximo. Novos runs não usam este caminho.
   */
  async runStep(runId: string, stepIndex: number): Promise<void> {
    const run = await this.prisma.cadenceRun.findUnique({ where: { id: runId } });
    if (!run || run.status !== 'RUNNING') return;
    const cadence = await this.prisma.cadence.findUnique({
      where: { id: run.cadenceId },
    });
    if (!cadence || !cadence.active) {
      await this.finish(runId, 'DONE', 'cadence_inactive');
      return;
    }
    const steps = normalizeSteps(cadence.steps);
    if (stepIndex >= steps.length) {
      await this.applyOnEnd(cadence, run.conversationId);
      await this.finish(runId, 'DONE', null);
      return;
    }
    if (cadence.stopOnReply) {
      const reply = await this.prisma.message.findFirst({
        where: {
          conversationId: run.conversationId,
          direction: MessageDirection.INBOUND,
          createdAt: { gt: run.startedAt },
        },
        select: { id: true },
      });
      if (reply) {
        await this.finish(runId, 'STOPPED', 'cliente_respondeu');
        return;
      }
    }
    const step = steps[stepIndex];
    let waitBeforeNext = 0;
    if (step.type === 'message') {
      await this.sendMessage(run.conversationId, cadence.organizationId, step.text);
    } else if (step.type === 'action') {
      await this.applyAction(cadence.organizationId, run.conversationId, step);
    } else if (step.type === 'wait') {
      waitBeforeNext = step.delayMinutes;
    }
    await this.prisma.cadenceRun.update({
      where: { id: runId },
      data: { currentStep: stepIndex },
    });
    const next = stepIndex + 1;
    if (next < steps.length) {
      await this.queue.add(
        'cadence-step',
        { runId, stepIndex: next },
        {
          delay: Math.max(0, Math.round((waitBeforeNext || 0) * 60_000)),
          attempts: 3,
          backoff: { type: 'exponential', delay: 5000 },
          removeOnComplete: true,
          removeOnFail: 50,
        },
      );
    } else {
      await this.applyOnEnd(cadence, run.conversationId);
      await this.finish(runId, 'DONE', null);
    }
  }

  // ─── Efeitos ───────────────────────────────────
  private async applyAction(
    organizationId: string,
    conversationId: string,
    step: { action: ActionKind; value?: string },
  ): Promise<void> {
    const onEnd: CadenceOnEnd = {};
    if (step.action === 'tag') onEnd.tagName = step.value;
    else if (step.action === 'move_stage') onEnd.moveStageId = step.value;
    else if (step.action === 'close') onEnd.close = true;
    await this.applyOnEnd({ onEnd, organizationId }, conversationId);
  }

  private async finish(
    runId: string,
    status: 'STOPPED' | 'DONE',
    reason: string | null,
  ) {
    await this.prisma.cadenceRun.update({
      where: { id: runId },
      data: { status, finishedAt: new Date(), stoppedReason: reason },
    });
  }

  /**
   * Envia a mensagem do nó reusando o pipeline de outbound. ENVIO INTELIGENTE:
   * em canal WhatsApp oficial, se a janela de atendimento de 24h estiver
   * FECHADA (cliente não responde há +24h), envia como TEMPLATE aprovado
   * (obrigatório pela Meta); dentro da janela, ou em outros canais, envia
   * texto livre. Se estiver fora da janela e não houver template aprovado,
   * envia o texto assim mesmo (o WhatsApp pode bloquear) e loga o aviso.
   */
  /** Primeiro nome, com inicial maiúscula. "" quando vazio. */
  private firstName(full?: string | null): string {
    const n = String(full ?? '').trim();
    if (!n) return '';
    const first = n.split(/\s+/)[0];
    return first.charAt(0).toUpperCase() + first.slice(1).toLowerCase();
  }

  /**
   * Substitui variáveis no texto do salesbot (texto livre / legenda):
   *   {{vendedor}} | {{atendente}} | {{vendedora}} | {{consultor(a)}}
   *       → primeiro nome do vendedor ATRIBUÍDO à conversa
   *   {{cliente}} | {{contato}} | {{nome}} | {{lead}}
   *       → primeiro nome do contato
   * Placeholders numéricos ({{1}}, {{2}}…) de template aprovado NÃO são tocados.
   */
  private renderVars(
    text: string,
    conversation: {
      assignedTo?: { name: string | null } | null;
      contact?: { name: string | null } | null;
    },
  ): string {
    if (!text || !text.includes('{{')) return text;
    const vendedor = this.firstName(conversation.assignedTo?.name);
    const cliente = this.firstName(conversation.contact?.name);
    const map: Record<string, string> = {
      vendedor,
      vendedora: vendedor,
      atendente: vendedor,
      consultor: vendedor,
      consultora: vendedor,
      cliente,
      contato: cliente,
      nome: cliente,
      lead: cliente,
    };
    return text
      .replace(/\{\{\s*([a-zA-Z_]+)\s*\}\}/g, (m, key) => {
        const k = String(key).toLowerCase();
        return k in map ? map[k] : m;
      })
      .replace(/\s{2,}/g, ' ')
      .trim();
  }

  private async sendMessage(
    conversationId: string,
    organizationId: string,
    text: string,
    templateId?: string,
    media?: { url?: string; type?: 'DOCUMENT' | 'IMAGE'; fileName?: string },
  ): Promise<'sent' | 'blocked' | 'skipped'> {
    const conversation = await this.prisma.conversation.findFirst({
      where: { id: conversationId, organizationId },
      include: {
        channel: true,
        contact: { include: { channels: true } },
        assignedTo: { select: { name: true } },
      },
    });
    if (!conversation) return 'skipped';

    // TRAVA DE FOLLOW-UP POR CANAL: números marcados como "não disparar
    // follow-up" (ex.: WhatsApp Business via QR/Z-API, que têm restrição de
    // disparo automático) não enviam nenhuma mensagem de cadência/Salesbot.
    // Checado aqui — o choke point único de envio de follow-up — pra cobrir
    // todos os caminhos (manual, tag, etapa, inatividade).
    if (conversation.channel?.followUpBlocked) {
      this.logger.warn(
        `Follow-up BLOQUEADO na conv ${conversationId}: canal ${conversation.channelId} ` +
          `(${conversation.channel?.type}) está com follow-up desativado.`,
      );
      return 'blocked';
    }

    const cc = conversation.contact.channels.find(
      (x) => x.channelId === conversation.channelId,
    );
    if (!cc) return 'skipped';

    // Interpola variáveis no texto livre / legenda: {{vendedor}} = primeiro
    // nome do vendedor atribuído; {{cliente}} = primeiro nome do contato.
    text = this.renderVars(text, conversation);

    const isWhatsAppOfficial = conversation.channel?.type === 'WHATSAPP_OFFICIAL';
    let windowOpen = true;
    if (isWhatsAppOfficial) {
      const lastInbound = await this.prisma.message.findFirst({
        where: { conversationId, direction: MessageDirection.INBOUND },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      });
      windowOpen =
        !!lastInbound &&
        Date.now() - lastInbound.createdAt.getTime() < 24 * 60 * 60 * 1000;
    }

    // ANEXO (documento/imagem — ex.: catálogo/PDF). Fora da janela de 24h no
    // WhatsApp Oficial, mídia livre também é bloqueada pela Meta (exigiria
    // template com cabeçalho de mídia) → bloqueia. Dentro da janela ou outros
    // canais, envia o arquivo; `text` vira legenda.
    if (media?.url) {
      if (isWhatsAppOfficial && !windowOpen) {
        this.logger.warn(
          `Salesbot BLOQUEADO (mídia) na conv ${conversationId}: fora da janela de 24h — anexo NÃO enviado.`,
        );
        return 'blocked';
      }
      const contentType =
        media.type === 'IMAGE'
          ? MessageContentType.IMAGE
          : MessageContentType.DOCUMENT;
      const content: Record<string, any> = { mediaUrl: media.url };
      if (media.fileName) content.fileName = media.fileName;
      if (text.trim()) content.caption = text.trim();
      const message = await this.prisma.message.create({
        data: {
          conversationId,
          direction: MessageDirection.OUTBOUND,
          type: contentType,
          content,
          status: MessageStatus.QUEUED,
          senderId: null,
          metadata: { source: 'cadence' },
        },
      });
      await this.outbound.add(
        'send-outbound',
        {
          messageId: message.id,
          channelId: conversation.channelId,
          contactExternalId: cc.externalId,
          message: {
            type: media.type === 'IMAGE' ? 'IMAGE' : 'DOCUMENT',
            content,
          },
        },
        {
          attempts: 5,
          backoff: { type: 'exponential', delay: 2000 },
          removeOnComplete: true,
        },
      );
      return 'sent';
    }

    // FORA da janela de 24h num canal WhatsApp Oficial: a Meta SÓ aceita
    // template aprovado. Se houver template aprovado, envia; senão, BLOQUEIA
    // (não manda texto livre, que seria rejeitado/penalizado). O chamador
    // interrompe o bot ao ver 'blocked'.
    if (isWhatsAppOfficial && !windowOpen) {
      const tpl = templateId
        ? await this.prisma.whatsappTemplate.findFirst({
            where: { id: templateId, organizationId },
          })
        : null;
      if (tpl && tpl.status === 'APPROVED' && (tpl.metaName || tpl.name)) {
        const metaName = tpl.metaName ?? this.toMetaName(tpl.name);
        // Variáveis do modelo: {{1}} = primeiro nome do cliente, {{2}} = da
        // vendedora (mesma regra do 1º contato). Sem variáveis → só nome+idioma.
        const params = templateParams(conversation.contact?.name, conversation.assignedTo?.name);
        const nVars = countVars(tpl.bodyText);
        const providerContent = templatePayload(metaName, tpl.language, params, nVars);
        const message = await this.prisma.message.create({
          data: {
            conversationId,
            direction: MessageDirection.OUTBOUND,
            type: MessageContentType.TEMPLATE,
            content: { text: renderBody(tpl.bodyText, params), template: { name: metaName } },
            status: MessageStatus.QUEUED,
            senderId: null,
            metadata: { source: 'cadence', templateId, viaTemplate: true },
          },
        });
        await this.outbound.add(
          'send-outbound',
          {
            messageId: message.id,
            channelId: conversation.channelId,
            contactExternalId: cc.externalId,
            message: {
              type: 'TEMPLATE',
              content: providerContent,
            },
          },
          {
            attempts: 5,
            backoff: { type: 'exponential', delay: 2000 },
            removeOnComplete: true,
          },
        );
        return 'sent';
      }
      this.logger.warn(
        `Salesbot BLOQUEADO na conv ${conversationId}: fora da janela de 24h e sem template aprovado — mensagem NÃO enviada (evita envio fora do template).`,
      );
      return 'blocked';
    }

    // Texto livre (dentro da janela ou outros canais).
    if (!text.trim()) return 'skipped';
    const message = await this.prisma.message.create({
      data: {
        conversationId,
        direction: MessageDirection.OUTBOUND,
        type: MessageContentType.TEXT,
        content: { text },
        status: MessageStatus.QUEUED,
        senderId: null,
        metadata: { source: 'cadence' },
      },
    });
    await this.outbound.add(
      'send-outbound',
      {
        messageId: message.id,
        channelId: conversation.channelId,
        contactExternalId: cc.externalId,
        message: { type: 'TEXT', content: { text } },
      },
      {
        attempts: 5,
        backoff: { type: 'exponential', delay: 2000 },
        removeOnComplete: true,
      },
    );
    return 'sent';
  }

  /** Normaliza nome p/ o padrão da Meta (fallback quando falta metaName). */
  private toMetaName(name: string): string {
    return (
      name
        .normalize('NFD')
        .replace(/[̀-ͯ]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 480) || 'template'
    );
  }

  private async applyOnEnd(
    cadence: { onEnd: unknown; organizationId: string },
    conversationId: string,
  ) {
    const onEnd = (cadence.onEnd as CadenceOnEnd) ?? {};
    try {
      if (onEnd.moveStageId) {
        // Etapa destino (ordem + funil) e etapa ATUAL do card (antes do move),
        // pra decidir se dispara o gatilho da etapa destino.
        const destStage = await this.prisma.pipelineStage.findUnique({
          where: { id: onEnd.moveStageId },
          select: { order: true, pipelineId: true },
        });
        const cardBefore = destStage
          ? await this.prisma.card.findFirst({
              where: {
                conversationId,
                organizationId: cadence.organizationId,
                pipelineId: destStage.pipelineId,
              },
              select: { stage: { select: { order: true } } },
            })
          : null;

        await this.prisma.card.updateMany({
          where: { conversationId, organizationId: cadence.organizationId },
          data: { stageId: onEnd.moveStageId },
        });

        // Dispara os Salesbots com gatilho STAGE_ENTERED da etapa destino —
        // MAS só em AVANÇO no funil (dest.order > origem.order). Assim um bot
        // que move o card pra frente encadeia o bot da próxima etapa, sem
        // risco de loop (dois bots empurrando o card de ida e volta).
        const oldOrder = cardBefore?.stage?.order;
        if (destStage && oldOrder != null && destStage.order > oldOrder) {
          void this.onStageEntered(
            cadence.organizationId,
            conversationId,
            onEnd.moveStageId,
          ).catch(() => undefined);
        }
      }
      if (onEnd.tagName) {
        const tag = await this.prisma.tag.upsert({
          where: {
            organizationId_name: {
              organizationId: cadence.organizationId,
              name: onEnd.tagName,
            },
          },
          create: { organizationId: cadence.organizationId, name: onEnd.tagName },
          update: {},
        });
        await this.prisma.conversationTag.upsert({
          where: { conversationId_tagId: { conversationId, tagId: tag.id } },
          create: { conversationId, tagId: tag.id },
          update: {},
        });
      }
      if (onEnd.close) {
        await this.prisma.conversation.update({
          where: { id: conversationId },
          data: { status: 'CLOSED', closedAt: new Date() },
        });
      }
    } catch (err: any) {
      this.logger.warn(
        `onEnd do salesbot falhou (conv ${conversationId}): ${err?.message ?? err}`,
      );
    }
  }
}
