import { Injectable, Logger, BadRequestException, NotFoundException } from '@nestjs/common';
import { encryptString, isEncryptionEnabled } from '../../common/crypto/secret-cipher';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';
import { PrismaService } from '../../database/prisma.service';
import { TinyHttpClient } from './tiny.http-client';
import { MetaCapiService } from './meta-capi/meta-capi.service';
import { MetaCapiLeadsService } from './meta-capi/meta-capi-leads.service';
import { ConversationStatus, Prisma } from '@prisma/client';
import { humanOutboundSql, waitingConversationsSql } from '../../common/waiting-reply.sql';
import { businessMinutesBetween } from '../../common/business-hours/business-hours.util';
import { LeadScopeService } from '../lead-distribution/lead-scope.service';
import { leadChannel } from '../../common/lead-channel.util';

// Reexporta: leadChannel() mora em common/ (usada também pelo Funil de vendas).
export { leadChannel };

/**
 * Chave de PESSOA do lead (cards `k` + contacts `ct`): telefone canônico; sem
 * telefone (Instagram, LID), o contato; sem contato, o próprio card.
 */
const LEAD_PERSON_KEY = Prisma.raw(`COALESCE(ct.phone, k.contact_id, k.id)`);

/** Situações de pedido do Tiny v3 (código → rótulo). */
const PEDIDO_SITUACOES: Record<string, string> = {
  '8': 'Dados Incompletos',
  '0': 'Aberta',
  '3': 'Aprovada',
  '4': 'Preparando Envio',
  '1': 'Faturada',
  '7': 'Pronto Envio',
  '5': 'Enviada',
  '6': 'Entregue',
  '2': 'Cancelada',
  '9': 'Não Entregue',
};

/** Situações de pedido que NÃO contam como venda efetiva. */
const PEDIDO_STATUS_EXCLUIDOS = ['Cancelada', 'Dados Incompletos', 'Removido'];

/** Match direto por identificador do cliente (alta confiança). */
const STRONG_MATCHES = ['cpf_cnpj', 'phone', 'email'];
/** Vínculos por evidência, feitos depois do sync (ver relinkBy*). */
const EVIDENCE_MATCHES = ['tiny_contato', 'conversa', 'nome_vendedor'];
/** Throttle da varredura de conversas (cara): 1x/hora por org. */
const EVIDENCE_THROTTLE_MS = 60 * 60 * 1000;
const evidenceLastRunAt = new Map<string, number>();

/** Canais de venda (marketplaces) cuja origem deve ser excluída da tela. */
const MARKETPLACE_RE =
  /(mercado ?livre|shopee|magalu|magazine ?luiza|amazon|americanas|b2w|via ?varejo)/i;

/** Throttle em memória da reconciliação de exclusões (por org). Evita varrer
 *  todos os pedidos do Tiny a cada ciclo de 15min — 1x a cada 6h basta. */
const RECONCILE_THROTTLE_MS = 2 * 3600 * 1000;
/** Abaixo disto, sumiços são tratados como exclusões reais (cada um confirmado por 404). */
const MASS_REMOVAL_MIN = 20;

/** Valor sentinela do filtro por vendedor = pedidos/orçamentos sem vendedor. */
const SEM_VENDEDOR = '__sem__';
/** Linha do "Origem dos leads" para propostas/pedidos sem lead (card) vinculado. */
const SEM_LEAD_CANAL = 'Sem lead vinculado';

/** Origens (canais) possíveis — saída de leadChannel() + sem-lead. Usada no
 *  filtro por canal do dashboard (multi-seleção; vazio = todas). */
export const LEAD_ORIGEM_CHANNELS = [
  'Google', 'Meta Ads', 'Facebook', 'Facebook (formulário)',
  'Anúncio Meta → WhatsApp', 'Instagram', 'Instagram (direct)', 'TikTok',
  'ChatGPT / IA', 'WhatsApp direto', 'Landing page (sem origem)', 'Marketplace',
  'Outros', 'Outros / manual', SEM_LEAD_CANAL,
] as const;

/** Conjunto de contatos cuja origem ∈ canais selecionados (filtro por canal).
 *  includeNullContact = canais inclui 'Sem lead vinculado' (docs sem contato). */
type ChannelMatch = { contactIds: string[]; includeNullContact: boolean };
const reconcileLastRunAt = new Map<string, number>();

export interface DateRange {
  gte?: Date;
  lte?: Date;
}

interface MatchInput {
  cpfCnpj?: string | null;
  phone?: string | null;
  email?: string | null;
  nome?: string | null;
}
interface MatchResult {
  contactId: string;
  matchedBy: 'cpf_cnpj' | 'phone' | 'email' | 'name' | 'name_partial';
}

@Injectable()
export class TinyService {
  private readonly logger = new Logger(TinyService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly http: TinyHttpClient,
    private readonly config: ConfigService,
    private readonly metaCapi: MetaCapiService,
    private readonly metaCapiLeads: MetaCapiLeadsService,
    private readonly leadScope: LeadScopeService,
  ) {}

  // ── OAuth ──────────────────────────────────────────────────────────

  // ── Contas do Tiny (uma por empresa/ERP) ─────────────────────────────

  /**
   * Inicia o OAuth de UMA conta do Tiny.
   *  - `integrationId`: reconecta essa conta;
   *  - `label` sem id: cria uma NOVA conta (outra empresa/ERP);
   *  - nada: retrocompat — reconecta a 1ª conta da org (ou cria a primeira).
   * O `state` assinado carrega `org|integrationId`.
   * @example startOAuth(org, { label: "Empresa B" }) → { url, integrationId }
   */
  async startOAuth(
    organizationId: string,
    opts?: { integrationId?: string; label?: string; clientId?: string; clientSecret?: string },
  ): Promise<{ url: string; integrationId: string }> {
    const label = opts?.label?.trim() || null;
    // App próprio da conta (os apps do Tiny são privados por conta): client_id +
    // secret do app criado no Tiny DESSA empresa. Os dois juntos ou nenhum.
    const clientId = opts?.clientId?.trim() || null;
    const clientSecret = opts?.clientSecret?.trim() || null;
    if (!!clientId !== !!clientSecret) {
      throw new BadRequestException('Informe o Client ID e o Client Secret do aplicativo juntos');
    }
    let integ = opts?.integrationId
      ? await this.prisma.tinyIntegration.findFirst({
          where: { id: opts.integrationId, organizationId },
        })
      : null;
    if (opts?.integrationId && !integ) throw new BadRequestException('Conta do Tiny não encontrada');
    if (!integ && !label) {
      integ = await this.prisma.tinyIntegration.findFirst({
        where: { organizationId },
        orderBy: { createdAt: 'asc' },
      });
    }
    if (!integ) {
      integ = await this.prisma.tinyIntegration.create({
        data: { organizationId, status: 'pending', label },
      });
    } else if (label && label !== integ.label) {
      integ = await this.prisma.tinyIntegration.update({ where: { id: integ.id }, data: { label } });
    }
    if (clientId && clientSecret) {
      integ = await this.prisma.tinyIntegration.update({
        where: { id: integ.id },
        data: {
          clientId,
          clientSecretEnc: isEncryptionEnabled() ? encryptString(clientSecret) : clientSecret,
        },
      });
    }
    const state = this.signState(`${organizationId}|${integ.id}`);
    const creds = await this.http.credsFor(integ.id);
    return { url: this.http.buildAuthorizeUrl(state, creds), integrationId: integ.id };
  }

  /**
   * Callback do OAuth: valida o state, troca o code por tokens e ativa A CONTA.
   * Recusa conectar a MESMA conta do Tiny duas vezes (mesmo CNPJ/CPF já ativo
   * em outra integração da org) — evita pedidos duplicados.
   */
  async handleCallback(code: string, state: string): Promise<{ organizationId: string; integrationId: string }> {
    const payload = this.verifyState(state);
    if (!payload) throw new BadRequestException('State inválido');
    const [organizationId, stateIntegId] = payload.split('|');
    // State antigo (só org): cai na 1ª conta da org.
    const integ = stateIntegId
      ? await this.prisma.tinyIntegration.findFirst({ where: { id: stateIntegId, organizationId } })
      : await this.prisma.tinyIntegration.findFirst({ where: { organizationId }, orderBy: { createdAt: 'asc' } });
    if (!integ) throw new BadRequestException('Conta do Tiny não encontrada');

    const tokens = await this.http.exchangeCode(code, await this.http.credsFor(integ.id));
    // Guarda os tokens anteriores: se a conta autorizada for OUTRA (não a que
    // já tem pedidos nesta integração), restauramos e recusamos.
    const previous = {
      status: integ.status,
      accessToken: integ.accessToken,
      refreshToken: integ.refreshToken,
      tokenExpiresAt: integ.tokenExpiresAt,
      refreshExpiresAt: integ.refreshExpiresAt,
    };
    await this.http.persistTokens(integ.id, tokens);
    const info = await this.http.getContaEmpresa(integ.id);
    const accountName = info?.nomeFantasia || info?.razaoSocial || info?.nome || null;
    const accountKey =
      this.digits(info?.cpfCnpj ?? info?.cnpj ?? info?.cpf ?? null) || (info?.id != null ? `id:${info.id}` : null);

    // RECONEXÃO numa conta que já importou pedidos: precisa ser a MESMA conta
    // do Tiny. Trocar a conta por baixo misturaria empresas e a reconciliação
    // apagaria os pedidos da anterior (não existem na conta nova).
    const docs = await this.prisma.tinyDocument.count({ where: { integrationId: integ.id } });
    const norm = (v?: string | null) => String(v ?? '').trim().toLowerCase();
    const otherAccount =
      docs > 0 &&
      ((integ.accountKey && accountKey && integ.accountKey !== accountKey) ||
        (!integ.accountKey && integ.accountName && accountName && norm(integ.accountName) !== norm(accountName)));
    if (otherAccount) {
      await this.prisma.tinyIntegration.update({
        where: { id: integ.id },
        data: {
          ...previous,
          lastError: `Tentativa de reconectar com outra conta do Tiny ("${accountName ?? accountKey}"). Para outra empresa, use "Conectar outra empresa".`,
        },
      });
      throw new BadRequestException('Conta do Tiny diferente da conectada');
    }

    // Conta repetida? 1) pelo CNPJ/CPF (quando o /info do Tiny devolve);
    // 2) pela "impressão digital": os ids dos últimos pedidos/orçamentos da conta
    //    autorizada. O id do Tiny é único na plataforma — se já existe em OUTRA
    //    conta desta org, é a mesma conta do Tiny (ex.: navegador logado na
    //    empresa errada na hora de autorizar).
    let dup: { label: string | null; accountName: string | null } | null = null;
    if (accountKey) {
      dup = await this.prisma.tinyIntegration.findFirst({
        where: { organizationId, accountKey, id: { not: integ.id }, status: 'active' },
        select: { label: true, accountName: true },
      });
    }
    if (!dup) dup = await this.findSameTinyAccount(organizationId, integ.id);
    {
      if (dup) {
        await this.prisma.tinyIntegration.update({
          where: { id: integ.id },
          data: {
            status: 'error',
            accessToken: null,
            refreshToken: null,
            lastError: `Esta conta do Tiny já está conectada como "${dup.label ?? dup.accountName ?? 'Tiny'}". Entre no Tiny com a conta da outra empresa e conecte de novo.`,
          },
        });
        throw new BadRequestException('Conta do Tiny já conectada');
      }
    }
    await this.prisma.tinyIntegration.update({
      where: { id: integ.id },
      data: {
        ...(accountName ? { accountName } : {}),
        ...(accountKey ? { accountKey } : {}),
        ...(integ.label ? {} : { label: accountName ?? 'Tiny' }),
      },
    });
    return { organizationId, integrationId: integ.id };
  }

  /**
   * Impressão digital da conta autorizada: lista a 1ª página de pedidos e de
   * orçamentos (50 cada) e procura esses ids do Tiny em OUTRA integração da
   * org. Achou = mesma conta do Tiny. Falha de rede = não bloqueia (o CNPJ
   * e a trava de reconciliação em massa continuam valendo).
   */
  private async findSameTinyAccount(
    organizationId: string,
    integrationId: string,
  ): Promise<{ label: string | null; accountName: string | null } | null> {
    try {
      const [ped, orc] = await Promise.all([
        this.http.listarPedidos(integrationId, { offset: 0, limit: 50 }),
        this.http.listarOrcamentos(integrationId, { offset: 0, limit: 50 }),
      ]);
      const ids = [
        ...(ped.itens ?? []).map((x: any) => ({ kind: 'PEDIDO', tinyId: String(x?.id ?? '') })),
        ...(orc.itens ?? []).map((x: any) => ({ kind: 'ORCAMENTO', tinyId: String(x?.id ?? '') })),
      ].filter((x) => x.tinyId);
      if (!ids.length) return null;
      const hit = await this.prisma.tinyDocument.findFirst({
        where: {
          organizationId,
          integrationId: { not: integrationId },
          OR: ids.map((x) => ({ kind: x.kind, tinyId: x.tinyId })),
        },
        select: { integration: { select: { label: true, accountName: true } } },
      });
      return hit?.integration ?? null;
    } catch (err: any) {
      this.logger.warn(`impressão digital da conta Tiny falhou: ${err?.message ?? err}`);
      return null;
    }
  }

  /** Contas do Tiny da org (para a tela de integrações e o filtro "Empresa"). */
  async listAccounts(organizationId: string) {
    const rows = await this.prisma.tinyIntegration.findMany({
      where: { organizationId },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        label: true,
        accountName: true,
        status: true,
        lastPedidosSyncAt: true,
        lastOrcamentosSyncAt: true,
        lastError: true,
        createdAt: true,
        clientId: true,
        _count: { select: { documents: true } },
      },
    });
    return rows.map((r) => ({
      /** Usa app OAuth próprio (criado no Tiny desta empresa). Nunca expõe o secret. */
      ownApp: !!r.clientId,
      id: r.id,
      label: r.label || r.accountName || 'Tiny',
      accountName: r.accountName,
      status: r.status,
      connected: r.status === 'active',
      lastPedidosSyncAt: r.lastPedidosSyncAt,
      lastOrcamentosSyncAt: r.lastOrcamentosSyncAt,
      lastError: r.lastError,
      documents: r._count.documents,
    }));
  }

  /**
   * Estado das conexões. Campos de topo = conta principal (retrocompat com a
   * tela antiga); `accounts` = todas as contas.
   */
  async getStatus(organizationId: string) {
    const accounts = await this.listAccounts(organizationId);
    if (!accounts.length) return { connected: false as const, accounts };
    const primary = accounts.find((a) => a.connected) ?? accounts[0];
    return {
      connected: accounts.some((a) => a.connected),
      status: primary.status,
      accountName: primary.accountName,
      lastPedidosSyncAt: primary.lastPedidosSyncAt,
      lastOrcamentosSyncAt: primary.lastOrcamentosSyncAt,
      lastError: primary.lastError,
      accounts,
    };
  }

  /** Desconecta UMA conta (ou todas, sem id). Os documentos já importados ficam. */
  async disconnect(organizationId: string, integrationId?: string): Promise<void> {
    await this.prisma.tinyIntegration.updateMany({
      where: { organizationId, ...(integrationId ? { id: integrationId } : {}) },
      data: { status: 'revoked', accessToken: null, refreshToken: null },
    });
  }

  /** Renomeia a empresa exibida no CRM. */
  async renameAccount(organizationId: string, integrationId: string, label: string) {
    const name = String(label ?? '').trim().slice(0, 80);
    if (!name) throw new BadRequestException('Informe o nome da empresa');
    const r = await this.prisma.tinyIntegration.updateMany({
      where: { id: integrationId, organizationId },
      data: { label: name },
    });
    if (!r.count) throw new BadRequestException('Conta do Tiny não encontrada');
    return { ok: true };
  }

  /** Remove uma conta que NUNCA importou documentos (ex.: conexão abandonada). */
  async removeAccount(organizationId: string, integrationId: string) {
    const integ = await this.prisma.tinyIntegration.findFirst({
      where: { id: integrationId, organizationId },
      select: { id: true, _count: { select: { documents: true } } },
    });
    if (!integ) throw new BadRequestException('Conta do Tiny não encontrada');
    if (integ._count.documents > 0) {
      throw new BadRequestException('Esta conta já tem pedidos/orçamentos importados — use Desconectar.');
    }
    await this.prisma.tinyIntegration.delete({ where: { id: integrationId } });
    return { ok: true };
  }

  private stateSecret(): string {
    return (
      this.config.get<string>('JWT_SECRET') ||
      this.config.get<string>('TINY_STATE_SECRET') ||
      'tiny-state'
    );
  }
  /** Assina o payload do state OAuth ("org|integrationId"). */
  private signState(payload: string): string {
    const sig = crypto
      .createHmac('sha256', this.stateSecret())
      .update(payload)
      .digest('base64url');
    return `${Buffer.from(payload).toString('base64url')}.${sig}`;
  }
  private verifyState(state: string): string | null {
    const [b64, sig] = (state || '').split('.');
    if (!b64 || !sig) return null;
    const payload = Buffer.from(b64, 'base64url').toString('utf8');
    const expected = crypto
      .createHmac('sha256', this.stateSecret())
      .update(payload)
      .digest('base64url');
    if (Buffer.from(sig).length !== Buffer.from(expected).length) return null;
    return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))
      ? payload
      : null;
  }

  // ── Sync ───────────────────────────────────────────────────────────

  /**
   * Sincroniza TODAS as contas do Tiny ativas da org (uma por empresa/ERP).
   * Por conta: pedidos e orçamentos incrementais + reconciliação de exclusões
   * (cada conta com seus watermarks e seu erro). Depois, UMA vez para a org:
   * enriquecimentos, religações por evidência e envios à Meta (CAPI).
   * Falha numa conta não impede as outras; só lança se TODAS falharem.
   * Idempotente — unique (conta + tipo + id do Tiny).
   * @example await syncNow(org) // → { pedidos: 12, orcamentos: 30, accounts: 2 }
   */
  async syncNow(
    organizationId: string,
    opts?: { reconcile?: boolean; integrationId?: string },
  ): Promise<{ pedidos: number; orcamentos: number; accounts: number; errors: string[] }> {
    const integs = await this.prisma.tinyIntegration.findMany({
      where: {
        organizationId,
        status: 'active',
        ...(opts?.integrationId ? { id: opts.integrationId } : {}),
      },
      orderBy: { createdAt: 'asc' },
    });
    if (!integs.length) {
      throw new BadRequestException('Integração Tiny não conectada');
    }

    let pedidos = 0;
    let orcamentos = 0;
    const errors: string[] = [];
    for (const integ of integs) {
      try {
        const r = await this.syncAccount(organizationId, integ, opts);
        pedidos += r.pedidos;
        orcamentos += r.orcamentos;
      } catch (err: any) {
        const who = integ.label ?? integ.accountName ?? integ.id;
        errors.push(`${who}: ${err?.message ?? err}`);
        this.logger.warn(`tiny_sync conta=${who} org=${organizationId} falhou: ${err?.message ?? err}`);
      }
    }
    if (errors.length === integs.length) {
      throw new BadRequestException(`Sincronização do Tiny falhou: ${errors.join(' | ')}`);
    }

    await this.afterSync(organizationId);
    return { pedidos, orcamentos, accounts: integs.length, errors };
  }

  /** Sync de UMA conta do Tiny: pedidos, orçamentos, reconciliação e watermarks. */
  private async syncAccount(
    organizationId: string,
    integ: { id: string; lastPedidosSyncAt: Date | null; lastOrcamentosSyncAt: Date | null },
    opts?: { reconcile?: boolean },
  ): Promise<{ pedidos: number; orcamentos: number }> {
    try {
      const pedidos = await this.syncPedidos(organizationId, integ.id, integ.lastPedidosSyncAt);
      const orcamentos = await this.syncOrcamentos(organizationId, integ.id, integ.lastOrcamentosSyncAt);
      // Reconciliação de exclusões (throttle 2h por CONTA) — SÓ no sync em
      // background (cron). Fora do caminho manual pra não estourar o timeout.
      if (opts?.reconcile) {
        try {
          const last = reconcileLastRunAt.get(integ.id) ?? 0;
          if (Date.now() - last > RECONCILE_THROTTLE_MS) {
            reconcileLastRunAt.set(integ.id, Date.now());
            const rec = await this.reconcileAccount(organizationId, integ.id);
            if (rec.removed > 0) {
              this.logger.log(
                `reconcileDeleted org=${organizationId} conta=${integ.id} removeu ${rec.removed} documento(s) orfao(s)`,
              );
            }
          }
        } catch (err: any) {
          this.logger.warn(`reconcileDeleted falhou (best-effort): ${err?.message ?? err}`);
        }
      }
      await this.prisma.tinyIntegration.update({
        where: { id: integ.id },
        data: { lastPedidosSyncAt: new Date(), lastOrcamentosSyncAt: new Date(), lastError: null },
      });
      return { pedidos, orcamentos };
    } catch (err: any) {
      await this.prisma.tinyIntegration
        .update({ where: { id: integ.id }, data: { lastError: String(err?.message ?? err).slice(0, 500) } })
        .catch(() => undefined);
      throw err;
    }
  }

  /**
   * Passos da ORG depois de sincronizar as contas (todos best-effort e
   * isolados): enriquecimento (natureza/vendedor/frete) via detalhe do Tiny de
   * cada documento, enriquecimento dos leads, religações por evidência e envio
   * à Meta (Purchase/AddToCart + lead qualificado).
   */
  private async afterSync(organizationId: string): Promise<void> {
    // Enriquecimento sob demanda (natureza do pedido + vendedor do orçamento),
    // lote pequeno por rodada pra respeitar o rate limit do Tiny.
    try {
      await this.enrichDetails(organizationId, 40);
    } catch (err: any) {
      this.logger.warn(`enrichDetails falhou (best-effort): ${err?.message ?? err}`);
    }
    // Frete dos pedidos (base da comissão = valor − frete). Lote pequeno.
    try {
      await this.enrichFreight(organizationId, { limit: 30 });
    } catch (err: any) {
      this.logger.warn(`enrichFreight falhou (best-effort): ${err?.message ?? err}`);
    }
    // Enriquece os leads vinculados com e-mail/CPF/endereço dos documentos.
    try {
      const en = await this.enrichLinkedContacts(organizationId, { limit: 500 });
      if (en.enriched > 0) {
        this.logger.log(`enrichLinkedContacts: ${en.enriched}/${en.scanned} leads enriquecidos`);
      }
    } catch (err: any) {
      this.logger.warn(`enrichLinkedContacts falhou (best-effort): ${err?.message ?? err}`);
    }
    // Vínculo por EVIDÊNCIA (antes do envio à Meta), 1x/hora por org. A 1ª
    // rodada após subir a API varre 150 dias (backfill); depois, 30 dias.
    const lastEv = evidenceLastRunAt.get(organizationId);
    if (!lastEv || Date.now() - lastEv > EVIDENCE_THROTTLE_MS) {
      evidenceLastRunAt.set(organizationId, Date.now());
      const days = lastEv ? 30 : 150;
      try {
        const n = await this.relinkByConversationMention(organizationId, days);
        if (n > 0) this.logger.log(`relinkByConversationMention: ${n} documento(s) ligados pela conversa`);
      } catch (err: any) {
        this.logger.warn(`relinkByConversationMention falhou (best-effort): ${err?.message ?? err}`);
      }
      try {
        const n = await this.relinkByNameAndSeller(organizationId, days, lastEv ? 200 : 2000);
        if (n > 0) this.logger.log(`relinkByNameAndSeller: ${n} documento(s) ligados por nome+vendedor`);
      } catch (err: any) {
        this.logger.warn(`relinkByNameAndSeller falhou (best-effort): ${err?.message ?? err}`);
      }
    }
    try {
      const n = await this.relinkBySameTinyContact(organizationId);
      if (n > 0) this.logger.log(`relinkBySameTinyContact: ${n} documento(s) religados`);
    } catch (err: any) {
      this.logger.warn(`relinkBySameTinyContact falhou (best-effort): ${err?.message ?? err}`);
    }
    // Meta CAPI: vendas/orçamentos de TODAS as empresas vão para o mesmo pixel.
    try {
      await this.metaCapi.emitPending(organizationId);
    } catch (err: any) {
      this.logger.warn(`CAPI emitPending falhou (best-effort): ${err?.message ?? err}`);
    }
    try {
      await this.metaCapiLeads.emitQualifiedLeads(organizationId);
    } catch (err: any) {
      this.logger.warn(`CAPI qualified leads falhou (best-effort): ${err?.message ?? err}`);
    }
  }

  private ymd(d: Date): string {
    return d.toISOString().slice(0, 10);
  }

  private async syncPedidos(
    organizationId: string,
    integrationId: string,
    since: Date | null,
  ): Promise<number> {
    // Overlap de 1 dia pra não perder nada por fuso/atraso. 1ª carga: 90 dias.
    const from = since
      ? new Date(since.getTime() - 24 * 3600 * 1000)
      : new Date(Date.now() - 90 * 24 * 3600 * 1000);
    const dataAtualizacao = this.ymd(from);

    let offset = 0;
    const limit = 100;
    let total = Infinity;
    let count = 0;
    // Cache de contatos do Tiny na rodada: evita rechamar getContato pro mesmo
    // cliente e respeita o rate limit de 120/min.
    const contatoCache = new Map<string, any>();
    while (offset < total) {
      const page = await this.http.listarPedidos(integrationId, {
        offset,
        limit,
        dataAtualizacao,
      });
      const itens = page.itens ?? [];
      total = page.paginacao?.total ?? itens.length;
      for (const p of itens) {
        await this.upsertPedido(organizationId, integrationId, p, contatoCache);
        count++;
      }
      if (itens.length < limit) break;
      offset += limit;
    }
    return count;
  }

  private async upsertPedido(
    organizationId: string,
    integrationId: string,
    p: any,
    contatoCache?: Map<string, any>,
  ): Promise<void> {
    const cli = p?.cliente ?? {};
    const contatoId = cli.id != null ? String(cli.id) : null;
    let phone = cli.celular || cli.telefone || cli.fone || null;
    let cpf = cli.cpfCnpj || null;
    let email = cli.email || null;
    let nome = cli.nome || null;
    // O cliente embutido no pedido costuma vir SEM telefone (sobretudo em
    // marketplace). Quando falta telefone e temos o id do contato, resolvemos o
    // contato mestre do Tiny (mesma fonte que o orcamento usa, com cache) para
    // completar telefone/CPF/e-mail. Isso melhora o casamento com o lead do CRM
    // e o `ph` de fallback do CAPI. Fetch so no buraco -> respeita o rate limit.
    if (!phone && contatoId) {
      try {
        let full: any;
        if (contatoCache?.has(contatoId)) {
          full = contatoCache.get(contatoId);
        } else {
          full = (await this.http.getContato(integrationId, contatoId)) ?? {};
          contatoCache?.set(contatoId, full);
        }
        if (full && typeof full === 'object') {
          phone = full.celular || full.telefone || full.fone || phone;
          cpf = cpf || full.cpfCnpj || null;
          email = email || full.email || null;
          nome = nome || full.nome || null;
        }
      } catch (err: any) {
        this.logger.warn(
          `getContato do pedido falhou id=${contatoId}: ${err?.message ?? err}`,
        );
      }
    }
    const match = await this.matchContact(organizationId, {
      cpfCnpj: cpf,
      phone,
      email,
      nome,
    });
    const situacao = PEDIDO_SITUACOES[String(p?.situacao)] ?? String(p?.situacao ?? '');
    const isMkt = this.isMarketplace(p?.ecommerce);
    const vendedor = p?.vendedor?.nome ?? null;
    // Match do lead fica fora de `common`: no update ele é aplicado à parte,
    // pra respeitar o vínculo feito manualmente na tela (matchManual).
    const matchFields = {
      contactId: match?.contactId ?? null,
      matchedBy: match?.matchedBy ?? null,
    };
    const common = {
      numero: p?.numeroPedido != null ? String(p.numeroPedido) : null,
      situacao,
      data: this.parseDate(p?.dataCriacao),
      valor: this.parseDecimal(p?.valor),
      clienteNome: nome ?? null,
      clienteCpfCnpj: this.digits(cpf) || null,
      clienteTelefone: phone,
      clienteEmail: email ?? null,
      tinyContatoId: contatoId,
      isMarketplace: isMkt,
      raw: p,
    };
    await this.prisma.tinyDocument.upsert({
      where: {
        uq_tinydoc_integ_kind_tinyid: {
          integrationId,
          kind: 'PEDIDO',
          tinyId: String(p.id),
        },
      },
      // vendedor só é semeado na criação; no update é tratado à parte pra
      // respeitar edição manual (vendedorManual). natureza NÃO é sobrescrita
      // aqui (vem do enriquecimento).
      create: { organizationId, integrationId, kind: 'PEDIDO', tinyId: String(p.id), vendedor, ...common, ...matchFields },
      update: common,
    });
    // Match automático só é (re)aplicado quando o vínculo NÃO foi feito à mão.
    await this.prisma.tinyDocument.updateMany({
      where: {
        integrationId,
        kind: 'PEDIDO',
        tinyId: String(p.id),
        matchManual: false,
        ...this.noDowngradeWhere(matchFields.matchedBy),
      },
      data: matchFields,
    });
    // Atualiza o vendedor a partir do Tiny apenas quando veio um valor E o
    // registro NÃO foi editado manualmente na tela. Se o Tiny mandou vazio,
    // preserva o que já existe (inclusive a edição manual).
    if (vendedor) {
      await this.prisma.tinyDocument.updateMany({
        where: { integrationId, kind: 'PEDIDO', tinyId: String(p.id), vendedorManual: false },
        data: { vendedor },
      });
    }
  }

  /** True quando a origem do pedido é um marketplace (ML/Shopee/Magalu/Amazon…). */
  private isMarketplace(ecommerce: any): boolean {
    const s = `${ecommerce?.nome ?? ''} ${ecommerce?.canalVenda ?? ''}`.trim();
    return !!s && MARKETPLACE_RE.test(s);
  }

  private async syncOrcamentos(
    organizationId: string,
    integrationId: string,
    since: Date | null,
  ): Promise<number> {
    const from = since
      ? new Date(since.getTime() - 24 * 3600 * 1000)
      : new Date(Date.now() - 90 * 24 * 3600 * 1000);
    const dataInicio = this.ymd(from);
    const dataFim = this.ymd(new Date(Date.now() + 24 * 3600 * 1000));

    // Cache de contatos do Tiny resolvidos nesta rodada (evita N chamadas).
    const contatoCache = new Map<string, any>();

    let offset = 0;
    const limit = 100;
    let total = Infinity;
    let count = 0;
    while (offset < total) {
      const page = await this.http.listarOrcamentos(integrationId, {
        offset,
        limit,
        dataInicio,
        dataFim,
      });
      const itens = page.itens ?? [];
      total = page.paginacao?.total ?? itens.length;
      for (const o of itens) {
        await this.upsertOrcamento(organizationId, integrationId, o, contatoCache);
        count++;
      }
      if (itens.length < limit) break;
      offset += limit;
    }
    return count;
  }

  private async upsertOrcamento(
    organizationId: string,
    integrationId: string,
    o: any,
    cache: Map<string, any>,
  ): Promise<void> {
    // O orçamento traz só contato.id — resolve o contato completo (com cache).
    const contatoId = o?.contato?.id != null ? String(o.contato.id) : null;
    let cli: any = {};
    if (contatoId) {
      if (cache.has(contatoId)) {
        cli = cache.get(contatoId);
      } else {
        try {
          cli = (await this.http.getContato(integrationId, contatoId)) ?? {};
        } catch (err: any) {
          this.logger.warn(
            `Falha ao resolver contato Tiny #${contatoId}: ${err?.message ?? err}`,
          );
          cli = {};
        }
        cache.set(contatoId, cli);
      }
    }
    const phone = cli.celular || cli.telefone || cli.fone || null;
    const match = await this.matchContact(organizationId, {
      cpfCnpj: cli.cpfCnpj,
      phone,
      email: cli.email,
      nome: cli.nome,
    });
    // Match fora do update: respeita o vínculo manual (matchManual) no re-sync.
    const matchFields = {
      contactId: match?.contactId ?? null,
      matchedBy: match?.matchedBy ?? null,
    };
    await this.prisma.tinyDocument.upsert({
      where: {
        uq_tinydoc_integ_kind_tinyid: {
          integrationId,
          kind: 'ORCAMENTO',
          tinyId: String(o.id),
        },
      },
      create: {
        organizationId,
        integrationId,
        kind: 'ORCAMENTO',
        tinyId: String(o.id),
        numero: o?.numeroProposta != null ? String(o.numeroProposta) : null,
        situacao: o?.situacao ?? null,
        data: this.parseDate(o?.data),
        valor: this.parseDecimal(o?.valorTotal),
        clienteNome: cli.nome ?? null,
        clienteCpfCnpj: this.digits(cli.cpfCnpj) || null,
        clienteTelefone: phone,
        clienteEmail: cli.email ?? null,
        tinyContatoId: contatoId,
        ...matchFields,
        raw: { ...o, cliente: cli },
      },
      update: {
        numero: o?.numeroProposta != null ? String(o.numeroProposta) : null,
        situacao: o?.situacao ?? null,
        data: this.parseDate(o?.data),
        valor: this.parseDecimal(o?.valorTotal),
        clienteNome: cli.nome ?? null,
        clienteCpfCnpj: this.digits(cli.cpfCnpj) || null,
        clienteTelefone: phone,
        clienteEmail: cli.email ?? null,
        tinyContatoId: contatoId,
        raw: { ...o, cliente: cli },
      },
    });
    // Match automático só (re)aplicado quando o vínculo NÃO foi feito à mão.
    await this.prisma.tinyDocument.updateMany({
      where: {
        integrationId,
        kind: 'ORCAMENTO',
        tinyId: String(o.id),
        matchManual: false,
        ...this.noDowngradeWhere(matchFields.matchedBy),
      },
      data: matchFields,
    });
  }

  /**
   * Vínculos por EVIDÊNCIA (mesmo cliente no Tiny, número citado na conversa,
   * nome + vendedor) são feitos depois do sync e valem mais que um match fraco
   * (nome) ou nenhum. O re-sync só pode sobrescrevê-los com um match FORTE
   * (CPF/telefone/e-mail); senão, mantém o que está.
   */
  private noDowngradeWhere(newMatchedBy: string | null | undefined) {
    if (newMatchedBy && STRONG_MATCHES.includes(newMatchedBy)) return {};
    return {
      OR: [{ matchedBy: null }, { matchedBy: { notIn: EVIDENCE_MATCHES } }],
    };
  }

  // ── Matching lead ──────────────────────────────────────────────────

  /**
   * Casa o cliente do documento Tiny com um Contact do CRM, na ordem de
   * confiabilidade: CPF/CNPJ → telefone (com variação do 9º dígito) → email →
   * nome (fallback). Retorna o 1º match ou null.
   */
  private async matchContact(
    organizationId: string,
    input: MatchInput,
  ): Promise<MatchResult | null> {
    // 1) CPF/CNPJ (procura em metadata: cpfCnpj/cpf/cnpj/documento).
    const doc = this.digits(input.cpfCnpj);
    if (doc && doc.length >= 11) {
      const rows = await this.prisma.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM contacts
        WHERE organization_id = ${organizationId}
          AND deleted_at IS NULL
          AND regexp_replace(
                COALESCE(metadata->>'cpfCnpj', metadata->>'cpf', metadata->>'cnpj', metadata->>'documento', ''),
                '\\D', '', 'g'
              ) = ${doc}
        LIMIT 1`;
      if (rows[0]) return { contactId: rows[0].id, matchedBy: 'cpf_cnpj' };
    }

    // 2) Telefone — compara pelos últimos 8 dígitos (assinante) + DDD, tolerando
    //    o 9º dígito (WhatsApp sem o 9 x formulário com o 9).
    const variants = this.phoneVariants(input.phone);
    if (variants.length) {
      const rows = await this.prisma.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM contacts
        WHERE organization_id = ${organizationId}
          AND deleted_at IS NULL
          AND phone IS NOT NULL
          AND regexp_replace(phone, '\\D', '', 'g') = ANY(${variants})
        LIMIT 1`;
      if (rows[0]) return { contactId: rows[0].id, matchedBy: 'phone' };
    }

    // 3) Email (case-insensitive).
    const email = (input.email || '').trim().toLowerCase();
    if (email && email.includes('@')) {
      const c = await this.prisma.contact.findFirst({
        where: {
          organizationId,
          deletedAt: null,
          email: { equals: email, mode: 'insensitive' },
        },
        select: { id: true },
      });
      if (c) return { contactId: c.id, matchedBy: 'email' };
    }

    // 4) Nome exato (case-insensitive) — fallback fraco, último recurso.
    const nome = (input.nome || '').trim();
    if (nome.length >= 4) {
      const c = await this.prisma.contact.findFirst({
        where: {
          organizationId,
          deletedAt: null,
          name: { equals: nome, mode: 'insensitive' },
        },
        select: { id: true },
      });
      if (c) return { contactId: c.id, matchedBy: 'name' };
    }

    // 5) Nome PARCIAL (similaridade) — último recurso, só quando não casou por
    //    CPF/telefone/e-mail/nome exato. Compara sem acento/caixa exigindo o
    //    MESMO primeiro nome E o MESMO sobrenome, e só aceita se houver UM
    //    único candidato (evita vincular no lead errado). Ex.: "Maria Silva"
    //    casa com "Maria Aparecida Silva".
    const tokens = this.normNameTokens(nome);
    if (tokens.length >= 2) {
      const first = tokens[0];
      const last = tokens[tokens.length - 1];
      if (first.length >= 2 && last.length >= 2 && first !== last) {
        const ACCENTS = 'áàâãäéèêëíìîïóòôõöúùûüçñ';
        const PLAIN = 'aaaaaeeeeiiiiooooouuuucn';
        const rows = await this.prisma.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM contacts
          WHERE organization_id = ${organizationId}
            AND deleted_at IS NULL
            AND name IS NOT NULL
            AND translate(lower(name), ${ACCENTS}, ${PLAIN}) LIKE ${first + ' %'}
            AND translate(lower(name), ${ACCENTS}, ${PLAIN}) LIKE ${'% ' + last}
          LIMIT 2`;
        if (rows.length === 1) {
          return { contactId: rows[0].id, matchedBy: 'name_partial' };
        }
      }
    }

    return null;
  }

  /** Normaliza um nome em tokens sem acento/caixa (p/ similaridade parcial). */
  private normNameTokens(nome?: string | null): string[] {
    return String(nome ?? '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length >= 2);
  }

  // ── Religação pelo cliente do Tiny ───────────────────────────────────

  /**
   * Orçamentos e pedidos do MESMO cliente no Tiny (`tiny_contato_id`) passam a
   * apontar para o contato do CRM que já foi ligado a esse cliente de forma
   * FORTE (CPF/CNPJ, telefone, e-mail ou vínculo manual). Cobre o caso comum:
   * o orçamento chega sem telefone (só casaria por nome), mas o pedido do mesmo
   * cliente veio com CPF.
   *
   * Regras:
   *  - só religa documentos SEM vínculo ou ligados só por nome (nunca mexe em
   *    vínculo forte nem em vínculo manual);
   *  - o cliente do Tiny precisa apontar para UM único contato forte (se dois
   *    contatos diferentes disputam o mesmo cliente, não religa nada);
   *  - grava `matched_by = 'tiny_contato'` (rastreável no relatório E1).
   * Idempotente (SQL único). Retorna quantos documentos mudaram.
   */
  async relinkBySameTinyContact(organizationId: string): Promise<number> {
    return this.prisma.$executeRaw`
      WITH strong AS (
        -- O id do cliente é da CONTA do Tiny: agrupa por conta + cliente.
        SELECT integration_id, tiny_contato_id, MIN(contact_id) AS contact_id
        FROM tiny_documents
        WHERE organization_id = ${organizationId}
          AND tiny_contato_id IS NOT NULL
          AND contact_id IS NOT NULL
          AND (match_manual = true OR matched_by IN ('cpf_cnpj', 'phone', 'email', 'conversa'))
        GROUP BY integration_id, tiny_contato_id
        HAVING COUNT(DISTINCT contact_id) = 1
      )
      UPDATE tiny_documents d
      SET contact_id = s.contact_id, matched_by = 'tiny_contato', updated_at = now()
      FROM strong s
      WHERE d.organization_id = ${organizationId}
        AND d.integration_id = s.integration_id
        AND d.tiny_contato_id = s.tiny_contato_id
        AND d.match_manual = false
        AND (d.contact_id IS NULL OR d.matched_by IN ('name', 'name_partial', 'nome_vendedor'))`;
  }

  /**
   * Liga orçamento/pedido ao lead pela CONVERSA: o vendedor costuma mandar no
   * WhatsApp "segue o orçamento 1965" ou o PDF "Proposta_1965.pdf". Se o
   * número do documento aparece (texto, legenda ou nome do arquivo, logo
   * depois de "orçamento", "proposta" ou "pedido") na conversa de UM único
   * contato, o documento é desse contato → `matched_by = 'conversa'`.
   *
   * Só mexe em documentos sem vínculo ou ligados por nome/nome+vendedor.
   * Uma varredura em SQL das mensagens dos últimos `sinceDays` dias.
   *
   * Exemplo de mensagem que casa: "Oi Ana, segue o orçamento nº 1965 💛"
   *   → número 1965 → TinyDocument(numero='1965') ganha o contato da conversa.
   */
  async relinkByConversationMention(organizationId: string, sinceDays: number): Promise<number> {
    // "orçamento nº 1965", "Proposta_1965.pdf", "proposta comercial 1980", "pedido #11790".
    const re =
      '(?:or[cç]amento|proposta(?:[^0-9a-z]comercial)?|pedido)s?[^0-9a-z]{0,4}(?:n[º°o]?[^0-9a-z]{0,3})?([0-9]{3,7})';
    return this.prisma.$executeRaw`
      WITH txt AS (
        SELECT cv.contact_id,
               COALESCE(m.content->>'text', '') || ' ' || COALESCE(m.content->>'caption', '') || ' ' ||
               COALESCE(m.content->>'fileName', '') AS t
        FROM messages m
        JOIN conversations cv ON cv.id = m.conversation_id
        WHERE cv.organization_id = ${organizationId}
          AND m.created_at >= now() - make_interval(days => ${sinceDays})
      ),
      ment AS (
        SELECT DISTINCT contact_id, (regexp_matches(t, ${re}, 'gi'))[1] AS num
        FROM txt
        WHERE t ~* '(or[cç]amento|proposta|pedido)'
      ),
      uniq AS (
        SELECT num, MIN(contact_id) AS contact_id
        FROM ment
        GROUP BY num
        HAVING COUNT(DISTINCT contact_id) = 1
      )
      UPDATE tiny_documents d
      SET contact_id = u.contact_id, matched_by = 'conversa', updated_at = now()
      FROM uniq u
      WHERE d.organization_id = ${organizationId}
        AND d.numero = u.num
        AND d.match_manual = false
        AND (d.contact_id IS NULL OR d.matched_by IN ('name', 'name_partial', 'nome_vendedor'))
        -- Com várias empresas, o mesmo número pode existir em duas contas do
        -- Tiny: aí o número citado na conversa é ambíguo e não liga nada.
        AND NOT EXISTS (
          SELECT 1 FROM tiny_documents d2
          WHERE d2.organization_id = d.organization_id
            AND d2.kind = d.kind
            AND d2.numero = d.numero
            AND d2.integration_id <> d.integration_id)`;
  }

  /**
   * Liga por NOME + VENDEDOR + TEMPO: o orçamento é feito pelo vendedor que
   * atendeu o lead, pouco depois do primeiro contato. Candidato = contato com
   * card atribuído ao vendedor do documento, criado até 120 dias antes do
   * documento, cujo nome casa com o cliente do Tiny (mesmo 1º nome e, se os
   * dois nomes têm sobrenome, ao menos mais um nome em comum). Só liga se
   * houver UM candidato → `matched_by = 'nome_vendedor'`.
   *
   * Muito mais seguro que o nome sozinho: o homônimo teria que ser lead do
   * MESMO vendedor na MESMA janela.
   */
  async relinkByNameAndSeller(
    organizationId: string,
    sinceDays: number,
    limit = 400,
  ): Promise<number> {
    const since = new Date(Date.now() - sinceDays * 24 * 3600 * 1000);
    const docs = await this.prisma.tinyDocument.findMany({
      where: {
        organizationId,
        matchManual: false,
        OR: [{ contactId: null }, { matchedBy: { in: ['name', 'name_partial'] } }],
        vendedor: { not: null },
        clienteNome: { not: null },
        data: { gte: since },
      },
      select: { id: true, clienteNome: true, vendedor: true, data: true },
      orderBy: { data: 'desc' },
      take: limit,
    });
    if (!docs.length) return 0;

    // Vendedor (texto do Tiny) → usuário(s) do CRM pelo 1º nome.
    const members = await this.prisma.userOrganization.findMany({
      where: { organizationId },
      select: { user: { select: { id: true, name: true } } },
    });
    const usersByFirst = new Map<string, string[]>();
    for (const m of members) {
      const first = this.normNameTokens(m.user?.name)[0];
      if (!first || !m.user) continue;
      usersByFirst.set(first, [...(usersByFirst.get(first) ?? []), m.user.id]);
    }

    let linked = 0;
    for (const d of docs) {
      const seller = this.normNameTokens(d.vendedor)[0];
      const userIds = seller ? usersByFirst.get(seller) : undefined;
      // Vendedor sem usuário ou ambíguo (2 usuários com o mesmo 1º nome): pula.
      if (!userIds || userIds.length !== 1) continue;
      const cli = this.normNameTokens(d.clienteNome);
      if (!cli.length || !d.data) continue;

      const from = new Date(d.data.getTime() - 120 * 24 * 3600 * 1000);
      const to = new Date(d.data.getTime() + 24 * 3600 * 1000);
      const cands = await this.prisma.$queryRaw<Array<{ id: string; name: string | null }>>`
        SELECT DISTINCT c.id, c.name
        FROM contacts c
        JOIN cards k ON k.contact_id = c.id
        WHERE c.organization_id = ${organizationId}
          AND c.deleted_at IS NULL
          AND k.assigned_to_id = ${userIds[0]}
          AND c.created_at BETWEEN ${from} AND ${to}
          AND c.name IS NOT NULL
        LIMIT 500`;

      const hits = cands.filter((c) => {
        const ct = this.normNameTokens(c.name);
        if (!ct.length || ct[0] !== cli[0]) return false;
        if (ct.length >= 2 && cli.length >= 2) {
          return ct.slice(1).some((t) => cli.slice(1).includes(t));
        }
        return true; // um dos lados só tem o 1º nome (ex.: nome do perfil do WhatsApp)
      });
      if (hits.length !== 1) continue;

      const r = await this.prisma.tinyDocument.updateMany({
        where: {
          id: d.id,
          matchManual: false,
          OR: [{ contactId: null }, { matchedBy: { in: ['name', 'name_partial'] } }],
        },
        data: { contactId: hits[0].id, matchedBy: 'nome_vendedor' },
      });
      linked += r.count;
    }
    return linked;
  }

  // ── Enriquecimento do lead a partir dos documentos (Tiny) ────────────

  /**
   * Preenche campos VAZIOS do lead (Contact) com os dados do cliente que vieram
   * nos orçamentos/pedidos vinculados: e-mail, telefone, CPF/CNPJ e endereço.
   * NUNCA sobrescreve o que já existe no lead. Idempotente.
   * @param opts.contactId enriquece só esse contato; senão varre um lote.
   */
  async enrichLinkedContacts(
    organizationId: string,
    opts?: { contactId?: string; limit?: number },
  ): Promise<{ scanned: number; enriched: number }> {
    const docs = await this.prisma.tinyDocument.findMany({
      where: {
        organizationId,
        contactId: opts?.contactId ? opts.contactId : { not: null },
      },
      orderBy: { updatedAt: 'desc' },
      take: opts?.contactId ? undefined : opts?.limit ?? 500,
      select: {
        contactId: true,
        clienteEmail: true,
        clienteCpfCnpj: true,
        clienteTelefone: true,
        raw: true,
      },
    });

    // Agrupa por contato — o 1º (mais recente) fornece cada campo faltante.
    type Src = { email?: string; cpf?: string; phone?: string; endereco?: { obj: Record<string, string>; texto: string } };
    const byContact = new Map<string, Src>();
    for (const d of docs) {
      if (!d.contactId) continue;
      const cur = byContact.get(d.contactId) ?? {};
      if (!cur.email && d.clienteEmail) cur.email = d.clienteEmail.trim();
      if (!cur.cpf && d.clienteCpfCnpj) cur.cpf = d.clienteCpfCnpj.trim();
      if (!cur.phone && d.clienteTelefone) cur.phone = d.clienteTelefone.trim();
      if (!cur.endereco) {
        const e = this.extractEndereco(d.raw);
        if (e) cur.endereco = e;
      }
      byContact.set(d.contactId, cur);
    }
    const ids = [...byContact.keys()];
    if (ids.length === 0) return { scanned: 0, enriched: 0 };

    const contacts = await this.prisma.contact.findMany({
      where: { id: { in: ids }, organizationId, deletedAt: null },
      select: { id: true, email: true, phone: true, metadata: true },
    });

    let enriched = 0;
    for (const c of contacts) {
      const src = byContact.get(c.id);
      if (!src) continue;
      const md = ((c.metadata ?? {}) as Record<string, any>) || {};
      const newMd = { ...md };
      const data: Record<string, any> = {};
      let mdChanged = false;

      if (!c.email && src.email && src.email.includes('@')) data.email = src.email;
      if (!c.phone && src.phone) data.phone = src.phone;

      const hasDocMd = md.cpfCnpj || md.cpf || md.cnpj || md.documento;
      if (!hasDocMd && src.cpf) {
        newMd.cpfCnpj = src.cpf;
        mdChanged = true;
      }
      if (!md.endereco && !md.enderecoTexto && src.endereco) {
        newMd.endereco = src.endereco.obj;
        newMd.enderecoTexto = src.endereco.texto;
        mdChanged = true;
      }
      if (mdChanged) data.metadata = newMd;

      if (Object.keys(data).length > 0) {
        await this.prisma.contact.update({ where: { id: c.id }, data });
        enriched++;
      }
    }
    return { scanned: contacts.length, enriched };
  }

  /** Extrai um endereço (objeto + texto) do payload cru do Tiny, se houver. */
  private extractEndereco(
    raw: any,
  ): { obj: Record<string, string>; texto: string } | null {
    if (!raw || typeof raw !== 'object') return null;
    const cli = raw.cliente ?? {};
    const cands = [
      cli.endereco,
      raw.endereco,
      cli.enderecoEntrega,
      raw.enderecoEntrega,
      cli.enderecoCobranca,
    ];
    let e: any = null;
    for (const c of cands) {
      if (c && typeof c === 'object') {
        e = c;
        break;
      }
    }
    if (!e) return null;
    const g = (v: any) => String(v ?? '').trim();
    const logradouro = g(e.endereco || e.logradouro || e.rua);
    const numero = g(e.numero);
    const complemento = g(e.complemento);
    const bairro = g(e.bairro);
    const municipio = g(e.municipio || e.cidade);
    const uf = g(e.uf || e.estado);
    const cep = g(e.cep);
    if (!logradouro && !municipio && !cep) return null;
    const obj = { logradouro, numero, complemento, bairro, municipio, uf, cep };
    const linha1 = [logradouro, numero].filter(Boolean).join(', ');
    const cidadeUf = [municipio, uf].filter(Boolean).join('/');
    const linha2 = [bairro, cidadeUf].filter(Boolean).join(' - ');
    const texto = [linha1, linha2, cep].filter(Boolean).join(' · ');
    return { obj, texto };
  }

  /**
   * Variações de um telefone BR pra casar com o Contact:
   * normaliza pra dígitos, tira DDI 55, e gera com/sem o 9º dígito no celular.
   * Ex.: "(62) 99225-5724" → ["5562992255724","62992255724","6292255724", ...].
   */
  private phoneVariants(phone?: string | null): string[] {
    let d = this.digits(phone);
    if (!d) return [];
    if (d.startsWith('55') && d.length >= 12) d = d.slice(2); // tira DDI
    // Agora esperamos DDD(2) + número(8 ou 9). Gera os dois formatos.
    const out = new Set<string>();
    const add = (v: string) => {
      if (v.length >= 10) {
        out.add(v);
        out.add('55' + v);
      }
    };
    if (d.length >= 10) {
      const ddd = d.slice(0, 2);
      let num = d.slice(2);
      // com 9º dígito
      if (num.length === 8) add(ddd + '9' + num);
      else add(ddd + num);
      // sem 9º dígito
      if (num.length === 9 && num.startsWith('9')) add(ddd + num.slice(1));
      else add(ddd + num);
    }
    return [...out];
  }

  private digits(v?: string | null): string {
    return (v ?? '').replace(/\D/g, '');
  }
  /**
   * Backfill único da coluna `data` dos TinyDocument: relê a data-origem do
   * `raw` já salvo (pedido -> raw.dataCriacao; orçamento -> raw.data) e reescreve
   * `data` com a lógica corrigida (parseDate ancorado ao meio-dia UTC),
   * consertando o off-by-one de fuso nos registros ANTIGOS sem re-buscar no Tiny.
   * Idempotente; toca só a coluna `data`. Paginado por cursor (500/lote).
   */
  async backfillDates(
    organizationId: string,
  ): Promise<{ scanned: number; updated: number }> {
    const BATCH = 500;
    let cursor: string | undefined;
    let scanned = 0;
    let updated = 0;
    for (;;) {
      const rows = await this.prisma.tinyDocument.findMany({
        where: { organizationId },
        select: { id: true, kind: true, data: true, raw: true },
        orderBy: { id: 'asc' },
        take: BATCH,
        ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
      });
      if (rows.length === 0) break;
      for (const r of rows) {
        scanned += 1;
        const raw = (r.raw ?? {}) as Record<string, any>;
        const src = r.kind === 'ORCAMENTO' ? raw?.data : raw?.dataCriacao;
        const parsed = this.parseDate(typeof src === 'string' ? src : null);
        const cur = r.data ? r.data.getTime() : null;
        const next = parsed ? parsed.getTime() : null;
        if (cur !== next) {
          await this.prisma.tinyDocument.update({
            where: { id: r.id },
            data: { data: parsed },
          });
          updated += 1;
        }
      }
      cursor = rows[rows.length - 1].id;
      if (rows.length < BATCH) break;
    }
    this.logger.log(
      `Tiny backfill datas org ${organizationId}: scanned=${scanned} updated=${updated}`,
    );
    return { scanned, updated };
  }

  private parseDate(v?: string | null): Date | null {
    if (!v) return null;
    const s = String(v).trim();
    if (!s) return null;
    // O Tiny manda a data como dia-calendário BR (naive), ex.: "2026-08-31" ou
    // "31/08/2026 20:56:18". `new Date("2026-08-31")` interpreta como MEIA-NOITE
    // UTC → no Brasil (UTC-3) recua um dia (exibia 30/08 no lugar de 31/08).
    // Extraímos só o dia-calendário como o Tiny reporta e ancoramos ao MEIO-DIA
    // UTC — que cai no MESMO dia em qualquer fuso de exibição (evita off-by-one).
    let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m) return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], 12, 0, 0));
    m = s.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
    if (m) return new Date(Date.UTC(+m[3], +m[2] - 1, +m[1], 12, 0, 0));
    const d = new Date(s);
    return isNaN(d.getTime()) ? null : d;
  }
  private parseDecimal(v?: string | number | null): number | null {
    if (v == null) return null;
    if (typeof v === 'number') return isNaN(v) ? null : v;
    let s = String(v).trim();
    if (!s) return null;
    // O Tiny v3 manda decimal no formato AMERICANO: ponto é o separador
    // decimal e NÃO há separador de milhar (ex.: "5234.12", "495.4"). Só
    // convertemos de formato BR ("5.234,12") quando houver vírgula — aí o
    // ponto é milhar. Antes removíamos TODO ponto, o que inflava 100x.
    if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
    const n = parseFloat(s);
    return isNaN(n) ? null : n;
  }

  // ── Leitura pro painel ─────────────────────────────────────────────

  /** Converte from/to (ISO/date) num filtro de data pro Prisma. */
  /** Mesmo período dos cards da tela (from/to ISO) — usado por outros serviços. */
  rangeFrom(from?: string, to?: string): DateRange | undefined {
    return this.buildRange(from, to);
  }

  private buildRange(from?: string, to?: string): DateRange | undefined {
    const gte = from ? new Date(from) : undefined;
    const lte = to ? new Date(to) : undefined;
    const range: DateRange = {};
    if (gte && !isNaN(gte.getTime())) range.gte = gte;
    if (lte && !isNaN(lte.getTime())) range.lte = lte;
    return range.gte || range.lte ? range : undefined;
  }

  /**
   * Filtro de PEDIDOS "venda efetiva": exclui Cancelado/Dados Incompletos,
   * exclui origem marketplace e exige natureza de operação "Venda". Aplicado
   * na tela e nos totais pra refletir só vendas reais.
   */
  /** Cláusula de filtro por vendedor. Vazio/undefined = todos; SEM_VENDEDOR =
   *  sem vendedor (null ou '—', o sentinela de "resolvido sem vendedor");
   *  senão, nome exato. */
  private vendedorClause(vendedor?: string): Record<string, any> {
    if (!vendedor) return {};
    if (vendedor === SEM_VENDEDOR) return { OR: [{ vendedor: null }, { vendedor: '—' }] };
    return { vendedor };
  }

  /** Filtro "Empresa": documentos só das contas do Tiny selecionadas (vazio = todas). */
  private empresaClause(empresas?: string[]) {
    const ids = (empresas ?? []).map((x) => x.trim()).filter(Boolean);
    return ids.length ? { integrationId: { in: ids } } : {};
  }

  private pedidoWhere(
    organizationId: string,
    range?: DateRange,
    vendedor?: string,
    match?: ChannelMatch | null,
    empresas?: string[],
  ) {
    const chan = this.channelDocConds(match);
    return {
      organizationId,
      ...this.empresaClause(empresas),
      kind: 'PEDIDO',
      situacao: { notIn: PEDIDO_STATUS_EXCLUIDOS },
      isMarketplace: false,
      natureza: { contains: 'venda', mode: 'insensitive' as const },
      ...(range ? { data: range } : {}),
      ...this.vendedorClause(vendedor),
      ...(chan.length ? { AND: chan } : {}),
    };
  }

  private orcamentoWhere(
    organizationId: string,
    range?: DateRange,
    vendedor?: string,
    match?: ChannelMatch | null,
    empresas?: string[],
  ) {
    return {
      organizationId,
      ...this.empresaClause(empresas),
      kind: 'ORCAMENTO',
      // Excluído no Tiny (situacao NULL é o normal do orçamento → mantém).
      AND: [
        { OR: [{ situacao: null }, { situacao: { not: 'Removido' } }] },
        ...this.channelDocConds(match),
      ],
      ...(range ? { data: range } : {}),
      ...this.vendedorClause(vendedor),
    };
  }

  // ── Filtro por CANAL (origem do lead) ────────────────────────────────
  // "Canal" aqui = origem/tráfego (Google, Meta, WhatsApp direto, LP…), a MESMA
  // classificação de leadChannel() usada no modal "origem dos leads por canal".
  // Como origem é derivada (UTM/source/tipo de conversa), resolvemos o conjunto
  // de contatos cuja origem ∈ canais e filtramos as consultas por contato.

  /** Cláusula Prisma p/ documentos: contato ∈ match (OU sem contato, se o canal
   *  'Sem lead vinculado' estiver selecionado). Vazio quando não há filtro. */
  private channelDocConds(match?: ChannelMatch | null): any[] {
    if (!match) return [];
    const or: any[] = [{ contactId: { in: match.contactIds } }];
    if (match.includeNullContact) or.push({ contactId: null });
    return [{ OR: or }];
  }

  /** Cláusula SQL p/ leads (cards sempre têm origem; 'Sem lead vinculado' não se
   *  aplica a lead). Vazio quando não há filtro. */
  private leadContactSql(match?: ChannelMatch | null): Prisma.Sql {
    if (!match) return Prisma.empty;
    return Prisma.sql`AND k.contact_id = ANY(${match.contactIds}::text[])`;
  }

  /**
   * Resolve o conjunto de contatos cuja origem ∈ canais selecionados. Deriva a
   * origem por contato (card representativo + metadados + tipo da conversa) com
   * a MESMA leadChannel() do modal. Retorna null quando não há filtro (vazio =
   * todos). Universo = contatos com card OU documento no período.
   */
  private async resolveChannelMatch(
    organizationId: string,
    range: DateRange | undefined,
    channels?: string[],
  ): Promise<ChannelMatch | null> {
    const sel = (channels ?? []).map((c) => c.trim()).filter(Boolean);
    if (!sel.length) return null;
    const selSet = new Set(sel);
    const includeNullContact = selSet.has(SEM_LEAD_CANAL);

    const rows = await this.prisma.$queryRaw<
      { contactId: string; hasCard: boolean; src: string | null; ktr: any; ctr: any; chan: string | null }[]
    >`
      WITH universe AS (
        SELECT DISTINCT contact_id AS id FROM cards
          WHERE organization_id = ${organizationId} AND contact_id IS NOT NULL
            AND ${this.rangeSql('created_at', range)}
        UNION
        SELECT DISTINCT contact_id AS id FROM tiny_documents
          WHERE organization_id = ${organizationId} AND contact_id IS NOT NULL
            AND ${this.rangeSql('data', range)}
      )
      SELECT u.id AS "contactId",
             (k.id IS NOT NULL) AS "hasCard",
             k.metadata->>'source' AS src,
             k.metadata->'tracking' AS ktr,
             ct.metadata->'tracking' AS ctr,
             (SELECT ch.type::text FROM conversations cv JOIN channels ch ON ch.id = cv.channel_id
               WHERE cv.contact_id = u.id
               ORDER BY (cv.id = k.conversation_id) DESC, cv.created_at ASC LIMIT 1) AS chan
      FROM universe u
      LEFT JOIN contacts ct ON ct.id = u.id
      LEFT JOIN LATERAL (
        SELECT k.id, k.metadata, k.conversation_id
        FROM cards k
        WHERE k.contact_id = u.id AND k.organization_id = ${organizationId}
        ORDER BY (k.assigned_to_id IS NULL), k.created_at DESC
        LIMIT 1
      ) k ON true`;

    const contactIds: string[] = [];
    for (const r of rows) {
      const canal = r.hasCard
        ? leadChannel(r.src, { ...(r.ctr ?? {}), ...(r.ktr ?? {}) }, r.chan)
        : SEM_LEAD_CANAL;
      if (selSet.has(canal)) contactIds.push(r.contactId);
    }
    return { contactIds, includeNullContact };
  }

  /** Lista as origens possíveis (para o dropdown do filtro). */
  leadChannelsList(): string[] {
    return [...LEAD_ORIGEM_CHANNELS];
  }

  /**
   * Reconciliação de exclusões do Tiny. Pedidos apagados no ERP somem da API
   * (viram 404) mas permanecem no banco e seguem contando nos totais — pior,
   * o Tiny reaproveita o número para outro pedido. Aqui:
   *   1) lista TODOS os pedidos vivos no Tiny (sem filtro de dataAtualizacao);
   *   2) cruza com o banco e junta os "suspeitos" (tinyId ausente da lista);
   *   3) CONFIRMA cada suspeito via getPedido — só marca 'Removido' quem der
   *      404 de fato. Esse passo elimina falso-positivo por paginação parcial.
   * Idempotente. @example { live: 3910, scanned: 4102, removed: 3 }
   */
  async reconcileDeletedPedidos(
    organizationId: string,
    integrationId?: string,
  ): Promise<{ live: number; scanned: number; removed: number }> {
    const integs = await this.prisma.tinyIntegration.findMany({
      where: { organizationId, status: 'active', ...(integrationId ? { id: integrationId } : {}) },
      select: { id: true },
    });
    const total = { live: 0, scanned: 0, removed: 0 };
    for (const i of integs) {
      const r = await this.reconcileAccount(organizationId, i.id);
      total.live += r.live;
      total.scanned += r.scanned;
      total.removed += r.removed;
    }
    return total;
  }

  /**
   * Reconciliação de UMA conta do Tiny. Os candidatos são SÓ os documentos
   * dessa conta — os da outra empresa nunca aparecem na listagem desta e
   * seriam marcados como excluídos por engano.
   */
  private async reconcileAccount(
    organizationId: string,
    integrationId: string,
  ): Promise<{ live: number; scanned: number; removed: number }> {
    // 1) ids vivos no Tiny.
    const liveIds = new Set<string>();
    let offset = 0;
    const limit = 100;
    let total = Infinity;
    while (offset < total) {
      const page = await this.http.listarPedidos(integrationId, { offset, limit });
      const itens = page.itens ?? [];
      total = page.paginacao?.total ?? itens.length;
      for (const p of itens) if (p?.id != null) liveIds.add(String(p.id));
      if (itens.length < limit) break;
      offset += limit;
    }
    // 2) candidatos no banco (ainda não marcados como removidos).
    const candidatos = await this.prisma.tinyDocument.findMany({
      where: { organizationId, integrationId, kind: 'PEDIDO', situacao: { not: 'Removido' } },
      select: { id: true, tinyId: true },
    });
    // Guarda: lista vazia. Numa conta grande é instabilidade/conta errada —
    // aborta. Numa conta pequena (ex.: empresa recém-conectada cujos poucos
    // pedidos foram TODOS excluídos) é real: segue, pois cada suspeito ainda
    // é confirmado um a um pelo 404 do getPedido (passo 3).
    if (liveIds.size === 0 && candidatos.length > MASS_REMOVAL_MIN) {
      this.logger.warn(
        `reconcileDeleted conta=${integrationId}: nenhum pedido vivo retornado com ${candidatos.length} no banco — abortando`,
      );
      return { live: 0, scanned: candidatos.length, removed: 0 };
    }
    const suspeitos = candidatos.filter((c) => !liveIds.has(c.tinyId));
    // TRAVA: sumiço em massa = quase certamente a conexão aponta para OUTRA
    // conta do Tiny (ou a listagem veio incompleta), não exclusões reais.
    // Aborta sem marcar nada e registra o erro na conta.
    if (this.massRemoval(suspeitos.length, candidatos.length)) {
      await this.flagMassRemoval(integrationId, 'pedidos', suspeitos.length, candidatos.length);
      return { live: liveIds.size, scanned: candidatos.length, removed: 0 };
    }

    // 3) confirma cada suspeito via detalhe (404 = realmente excluído).
    const paraRemover: string[] = [];
    for (const c of suspeitos) {
      try {
        await this.http.getPedido(integrationId, c.tinyId);
        // Existe (paginação incompleta / criado durante a varredura) — mantém.
      } catch (err: any) {
        if (err?.statusCode === 404) paraRemover.push(c.id);
        // Outros erros: não marca, tenta na próxima rodada.
      }
    }

    // 4) Orçamentos excluídos no Tiny (mesma ideia, janela de 120 dias — a
    //    listagem de orçamentos só filtra por data).
    const orcRemover = await this.findDeletedOrcamentos(organizationId, integrationId);

    if (paraRemover.length || orcRemover.length) {
      await this.prisma.tinyDocument.updateMany({
        where: { id: { in: [...paraRemover, ...orcRemover] } },
        data: { situacao: 'Removido' },
      });
    }
    // 5) EXCLUI do Kortia tudo que foi removido no Tiny (inclui os marcados
    //    antes como 'Removido' por esta rotina ou pelo enrichDetails).
    const purged = await this.purgeRemovedDocuments(organizationId);
    const removed = paraRemover.length + orcRemover.length;
    this.logger.log(
      `reconcileDeleted org=${organizationId} live=${liveIds.size} scanned=${candidatos.length} suspeitos=${suspeitos.length} pedidos=${paraRemover.length} orcamentos=${orcRemover.length} excluidos=${purged.deleted} mantidos_por_comprovante=${purged.kept}`,
    );
    return { live: liveIds.size, scanned: candidatos.length, removed };
  }

  /** Mais de 20% (e mais de 20 documentos) "sumidos" de uma vez = suspeito. */
  private massRemoval(missing: number, total: number): boolean {
    return missing > MASS_REMOVAL_MIN && missing > total * 0.2;
  }

  private async flagMassRemoval(integrationId: string, what: string, missing: number, total: number) {
    const msg =
      `Reconciliação abortada: ${missing} de ${total} ${what} não existem nesta conta do Tiny. ` +
      `A conexão pode estar em outra conta — nada foi removido.`;
    this.logger.error(`reconcileDeleted conta=${integrationId}: ${msg}`);
    await this.prisma.tinyIntegration
      .update({ where: { id: integrationId }, data: { lastError: msg } })
      .catch(() => undefined);
  }

  /** Orçamentos dos últimos 120 dias que sumiram do Tiny (confirmado por 404). */
  private async findDeletedOrcamentos(organizationId: string, integrationId: string): Promise<string[]> {
    const from = new Date(Date.now() - 120 * 24 * 3600 * 1000);
    const live = new Set<string>();
    let offset = 0;
    const limit = 100;
    let total = Infinity;
    while (offset < total) {
      const page = await this.http.listarOrcamentos(integrationId, {
        offset,
        limit,
        dataInicio: this.ymd(from),
        dataFim: this.ymd(new Date(Date.now() + 24 * 3600 * 1000)),
      });
      const itens = page.itens ?? [];
      total = page.paginacao?.total ?? itens.length;
      for (const o of itens) if (o?.id != null) live.add(String(o.id));
      if (itens.length < limit) break;
      offset += limit;
    }
    if (live.size === 0) return []; // instabilidade: não arrisca

    // Margem de 2 dias na borda da janela (data do Tiny x nossa data às 12h UTC).
    const candidatos = await this.prisma.tinyDocument.findMany({
      where: {
        organizationId,
        integrationId,
        kind: 'ORCAMENTO',
        data: { gte: new Date(from.getTime() + 2 * 24 * 3600 * 1000) },
        OR: [{ situacao: null }, { situacao: { not: 'Removido' } }],
      },
      select: { id: true, tinyId: true },
    });
    const missing = candidatos.filter((c) => !live.has(c.tinyId)).length;
    if (this.massRemoval(missing, candidatos.length)) {
      await this.flagMassRemoval(integrationId, 'orçamentos', missing, candidatos.length);
      return [];
    }
    const out: string[] = [];
    for (const c of candidatos) {
      if (live.has(c.tinyId)) continue;
      try {
        await this.http.getOrcamento(integrationId, c.tinyId);
      } catch (err: any) {
        if (err?.statusCode === 404) out.push(c.id);
      }
    }
    return out;
  }

  /**
   * Apaga do Kortia os documentos marcados 'Removido' (excluídos no Tiny).
   * Comprovante anexado não se perde: se houver um "gêmeo" vivo (mesmo
   * cliente, mesmo tipo e valor, até 3 dias — caso típico de pedido duplicado
   * e um deles apagado), o comprovante passa para ele; sem gêmeo, o documento
   * fica como 'Removido' (oculto das listas e totais) para não perder o arquivo.
   * Eventos da Meta (CAPI) do documento são apagados junto (cascade).
   */
  private async purgeRemovedDocuments(
    organizationId: string,
  ): Promise<{ deleted: number; kept: number }> {
    const removidos = await this.prisma.tinyDocument.findMany({
      where: { organizationId, situacao: 'Removido' },
      select: {
        id: true,
        kind: true,
        valor: true,
        data: true,
        contactId: true,
        tinyContatoId: true,
        integrationId: true,
        _count: { select: { receipts: true } },
      },
    });
    let deleted = 0;
    let kept = 0;
    for (const d of removidos) {
      if (d._count.receipts > 0) {
        const day = 3 * 24 * 3600 * 1000;
        const twin =
          d.data && (d.contactId || d.tinyContatoId)
            ? await this.prisma.tinyDocument.findFirst({
                where: {
                  organizationId,
                  kind: d.kind,
                  id: { not: d.id },
                  valor: d.valor ?? undefined,
                  data: {
                    gte: new Date(d.data.getTime() - day),
                    lte: new Date(d.data.getTime() + day),
                  },
                  OR: [
                    ...(d.contactId ? [{ contactId: d.contactId }] : []),
                    ...(d.tinyContatoId
                      ? [{ tinyContatoId: d.tinyContatoId, integrationId: d.integrationId }]
                      : []),
                  ],
                  AND: [{ OR: [{ situacao: null }, { situacao: { not: 'Removido' } }] }],
                },
                orderBy: { data: 'desc' },
                select: { id: true },
              })
            : null;
        if (!twin) {
          kept++;
          continue;
        }
        await this.prisma.tinyReceipt.updateMany({
          where: { tinyDocumentId: d.id },
          data: { tinyDocumentId: twin.id },
        });
      }
      await this.prisma.tinyDocument.delete({ where: { id: d.id } }).catch(() => undefined);
      deleted++;
    }
    return { deleted, kept };
  }

  /**
   * Define manualmente o vendedor de um pedido/orçamento. Marca
   * vendedorManual=true pra o sync do Tiny não sobrescrever depois. Passar
   * vendedor vazio/null grava "sem vendedor" (também travado). Escopado por org.
   */
  async setVendedor(
    organizationId: string,
    docId: string,
    vendedor: string | null,
  ): Promise<{ ok: true; vendedor: string | null }> {
    const v = vendedor && vendedor.trim() ? vendedor.trim() : null;
    const res = await this.prisma.tinyDocument.updateMany({
      where: { id: docId, organizationId },
      data: { vendedor: v, vendedorManual: true },
    });
    if (res.count === 0) throw new NotFoundException('Documento não encontrado');
    return { ok: true, vendedor: v };
  }

  /**
   * Vincula MANUALMENTE um lead (Contact do CRM) a um pedido/orçamento — usado
   * quando o match automático não encontrou o cliente. `contactId` null desfaz
   * o vínculo e devolve o documento ao match automático (o próximo sync tenta
   * casar de novo). Enquanto houver vínculo manual, o sync NÃO o sobrescreve.
   */
  async setMatch(
    organizationId: string,
    docId: string,
    contactId: string | null,
  ): Promise<{
    ok: true;
    lead: { id: string; name: string | null; phone: string | null } | null;
  }> {
    let lead: { id: string; name: string | null; phone: string | null } | null =
      null;
    if (contactId) {
      const c = await this.prisma.contact.findFirst({
        where: { id: contactId, organizationId, deletedAt: null },
        select: { id: true, name: true, phone: true },
      });
      if (!c) throw new NotFoundException('Lead não encontrado');
      lead = c;
    }
    const res = await this.prisma.tinyDocument.updateMany({
      where: { id: docId, organizationId },
      data: contactId
        ? { contactId, matchedBy: 'manual', matchManual: true }
        : { contactId: null, matchedBy: null, matchManual: false },
    });
    if (res.count === 0) throw new NotFoundException('Documento não encontrado');
    // Enriquece o lead recém-vinculado com os dados do documento (best-effort).
    if (contactId) {
      await this.enrichLinkedContacts(organizationId, { contactId }).catch(
        () => undefined,
      );
    }
    return { ok: true, lead };
  }

  /**
   * Busca leads (Contacts do CRM) pra o seletor de vínculo manual. Casa por
   * nome/e-mail (texto) e, quando o termo tem dígitos, por telefone e CPF/CNPJ.
   * @example searchLeads(org, "maria") -> { items: [{ id, name, phone, email }] }
   */
  async searchLeads(
    organizationId: string,
    q: string,
    limit = 10,
  ): Promise<{
    items: Array<{ id: string; name: string | null; phone: string | null; email: string | null }>;
  }> {
    const term = (q ?? '').trim();
    if (term.length < 2) return { items: [] };
    const like = `%${term}%`;
    const digits = term.replace(/\D/g, '');
    const dp = digits.length >= 4 ? `%${digits}%` : null;
    const lim = Math.min(Math.max(limit, 1), 25);
    const items = await this.prisma.$queryRaw<
      Array<{ id: string; name: string | null; phone: string | null; email: string | null }>
    >`
      SELECT id, name, phone, email
      FROM contacts
      WHERE organization_id = ${organizationId}
        AND deleted_at IS NULL
        AND (
          name ILIKE ${like}
          OR email ILIKE ${like}
          OR (${dp}::text IS NOT NULL AND regexp_replace(COALESCE(phone, ''), '\D', '', 'g') LIKE ${dp})
          OR (${dp}::text IS NOT NULL AND regexp_replace(
                COALESCE(metadata->>'cpfCnpj', metadata->>'cpf', metadata->>'cnpj', metadata->>'documento', ''),
                '\D', '', 'g') LIKE ${dp})
        )
      ORDER BY name ASC NULLS LAST
      LIMIT ${lim}`;
    return { items };
  }

  /**
   * Lista de vendedores distintos (venda efetiva + propostas) no período, pra
   * popular o dropdown do filtro. Ignora o próprio filtro de vendedor pra a
   * lista de opções não encolher quando um vendedor já está selecionado.
   * @example { vendedores: ['GABRIELLA ...', 'Kelen ...'], hasSemVendedor: true }
   */
  async vendors(
    organizationId: string,
    from?: string,
    to?: string,
  ): Promise<{ vendedores: string[]; hasSemVendedor: boolean }> {
    const range = this.buildRange(from, to);
    const pw = this.pedidoWhere(organizationId, range);
    const ow = this.orcamentoWhere(organizationId, range);
    const [vp, vo] = await Promise.all([
      this.prisma.tinyDocument.groupBy({ by: ['vendedor'], where: pw }),
      this.prisma.tinyDocument.groupBy({ by: ['vendedor'], where: ow }),
    ]);
    const set = new Set<string>();
    let hasSemVendedor = false;
    for (const r of [...vp, ...vo]) {
      const v = r.vendedor?.trim();
      if (v && v !== '—') set.add(v);
      else hasSemVendedor = true;
    }
    return {
      vendedores: [...set].sort((a, b) => a.localeCompare(b, 'pt-BR')),
      hasSemVendedor,
    };
  }

  /**
   * Resumo pros cards do topo: totais (valor + contagem) de pedidos e
   * propostas, mais o breakdown por vendedor. Respeita o período e os filtros
   * de venda efetiva. @example { pedidos:{count,total}, orcamentos:{...},
   * porVendedor:[{ vendedor, pedidosCount, pedidosTotal, propostasCount, propostasTotal }] }
   */
  async summary(
    organizationId: string,
    from?: string,
    to?: string,
    vendedor?: string,
    channels?: string[],
    empresas?: string[],
  ) {
    const range = this.buildRange(from, to);
    const match = await this.resolveChannelMatch(organizationId, range, channels);
    const pw = this.pedidoWhere(organizationId, range, vendedor, match, empresas);
    const ow = this.orcamentoWhere(organizationId, range, vendedor, match, empresas);

    // Leads do período = PESSOAS únicas (countUniqueLeads), não cards — base
    // das taxas de conversão do funil. Não filtra por vendedor.
    // Leads "sem resposta": regra única em common/waiting-reply.sql.ts (robô na
    // abertura conta como resposta; depois que o cliente responde, só resposta
    // HUMANA conta) + leads que nunca receberam nada (ex.: LP sem conversa).

    const [pedidos, orcamentos, vendPed, vendOrc, leadsCount, leadsNoResponseCount] =
      await Promise.all([
        this.prisma.tinyDocument.aggregate({
          where: pw,
          _count: { _all: true },
          _sum: { valor: true },
        }),
        this.prisma.tinyDocument.aggregate({
          where: ow,
          _count: { _all: true },
          _sum: { valor: true },
        }),
        this.prisma.tinyDocument.groupBy({
          by: ['vendedor'],
          where: pw,
          _count: { _all: true },
          _sum: { valor: true },
        }),
        this.prisma.tinyDocument.groupBy({
          by: ['vendedor'],
          where: ow,
          _count: { _all: true },
          _sum: { valor: true },
        }),
        this.countUniqueLeads(organizationId, range, match),
        this.countLeadsNoResponse(organizationId, range, match),
      ]);

    const leadsNoResponse = leadsNoResponseCount;

    // Comparativo com o PERÍODO ANTERIOR de mesmo tamanho (mesma base dos
    // cards e do leads/dia). Só dá pra comparar quando há janela fechada
    // (from E to). Em "Tudo"/janela aberta, previous=null e o front esconde
    // os chips de variação.
    const DAY_MS = 24 * 60 * 60 * 1000;
    let previous: {
      pedidos: { count: number; total: number };
      orcamentos: { count: number; total: number };
      leads: { count: number; perDay: number };
    } | null = null;
    let periodDays: number | null = null;

    if (range?.gte && range?.lte) {
      const lenMs = range.lte.getTime() - range.gte.getTime();
      periodDays = Math.max(1, Math.ceil(lenMs / DAY_MS));
      const prevRange: DateRange = {
        gte: new Date(range.gte.getTime() - lenMs),
        lte: new Date(range.gte.getTime() - 1),
      };
      const prevMatch = await this.resolveChannelMatch(organizationId, prevRange, channels);
      const [pedPrev, orcPrev, leadsPrev] = await Promise.all([
        this.prisma.tinyDocument.aggregate({
          where: this.pedidoWhere(organizationId, prevRange, vendedor, prevMatch, empresas),
          _count: { _all: true },
          _sum: { valor: true },
        }),
        this.prisma.tinyDocument.aggregate({
          where: this.orcamentoWhere(organizationId, prevRange, vendedor, prevMatch, empresas),
          _count: { _all: true },
          _sum: { valor: true },
        }),
        this.countUniqueLeads(organizationId, prevRange, prevMatch),
      ]);
      previous = {
        pedidos: {
          count: pedPrev._count._all,
          total: Number(pedPrev._sum.valor ?? 0),
        },
        orcamentos: {
          count: orcPrev._count._all,
          total: Number(orcPrev._sum.valor ?? 0),
        },
        leads: {
          count: leadsPrev,
          perDay: Number((leadsPrev / periodDays).toFixed(2)),
        },
      };
    }

    // Une pedidos e propostas por nome de vendedor.
    type VendRow = {
      vendedor: string;
      leadsCount: number;
      pedidosCount: number;
      pedidosTotal: number;
      propostasCount: number;
      propostasTotal: number;
    };
    const byVend = new Map<string, VendRow>();
    const key = (v: string | null) => v?.trim() || 'Sem vendedor';
    const row = (k: string): VendRow =>
      byVend.get(k) ?? { vendedor: k, leadsCount: 0, pedidosCount: 0, pedidosTotal: 0, propostasCount: 0, propostasTotal: 0 };
    for (const r of vendPed) {
      const k = key(r.vendedor);
      const e = row(k);
      e.pedidosCount += r._count._all;
      e.pedidosTotal += Number(r._sum.valor ?? 0);
      byVend.set(k, e);
    }
    for (const r of vendOrc) {
      const k = key(r.vendedor);
      const e = row(k);
      e.propostasCount += r._count._all;
      e.propostasTotal += Number(r._sum.valor ?? 0);
      byVend.set(k, e);
    }

    // Leads do período por vendedor (responsável do card) — best-effort: se
    // falhar, a tabela segue sem a coluna preenchida.
    try {
      await this.attachLeadsPerVendor(organizationId, range, byVend, row, vendedor, match);
    } catch (err: any) {
      this.logger.warn(`leads por vendedor falhou (org=${organizationId}): ${err?.message ?? err}`);
    }

    const porVendedor = [...byVend.values()].sort(
      (a, b) => b.pedidosTotal - a.pedidosTotal || b.leadsCount - a.leadsCount,
    );

    return {
      pedidos: { count: pedidos._count._all, total: Number(pedidos._sum.valor ?? 0) },
      orcamentos: { count: orcamentos._count._all, total: Number(orcamentos._sum.valor ?? 0) },
      leads: {
        count: leadsCount,
        // média de leads/dia no período (null quando a janela é aberta/"Tudo")
        perDay:
          periodDays != null
            ? Number((leadsCount / periodDays).toFixed(2))
            : null,
        // leads sem resposta do time (nenhum OUTBOUND) no período
        noResponse: leadsNoResponse,
      },
      previous,
      porVendedor,
    };
  }

  /**
   * Série temporal de VENDAS (pedidos venda efetiva), PROPOSTAS e LEADS do
   * período, para gráficos (dashboard mobile). Usa exatamente os mesmos
   * filtros dos cards (pedidoWhere/orcamentoWhere/pessoa única por bucket),
   * então a soma dos buckets de pedidos/propostas BATE com o summary.
   *
   * Granularidade automática p/ não explodir pontos no celular:
   *   ≤ 62 dias → dia · ≤ 200 dias → semana (seg) · acima/aberto → mês.
   * Buckets no fuso do expediente da org (businessTimezone). Buckets vazios
   * são preenchidos com zero; zeros à esquerda (ex.: "Tudo" desde 2020) são
   * aparados.
   *
   * @example dailySeries(org, '2026-11-01T03:00:00Z', '2026-11-10T23:00:00Z') →
   *   { bucket: 'day', points: [{ date: '2026-11-01', pedidos: 3, vendas: 8450.5,
   *     propostas: 7, propostasValor: 21900, leads: 41 }, ...] }
   */
  async dailySeries(
    organizationId: string,
    from?: string,
    to?: string,
  ): Promise<{
    bucket: 'day' | 'week' | 'month';
    points: Array<{
      date: string;
      pedidos: number;
      vendas: number;
      propostas: number;
      propostasValor: number;
      leads: number;
    }>;
  }> {
    const range = this.buildRange(from, to);
    const org = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: { businessTimezone: true },
    });
    const tz = org?.businessTimezone || 'America/Sao_Paulo';

    const DAY_MS = 24 * 60 * 60 * 1000;
    const days =
      range?.gte && range?.lte
        ? Math.ceil((range.lte.getTime() - range.gte.getTime()) / DAY_MS)
        : Infinity;
    const bucket: 'day' | 'week' | 'month' = days <= 62 ? 'day' : days <= 200 ? 'week' : 'month';

    const [peds, orcs, leadRows] = await Promise.all([
      this.prisma.tinyDocument.findMany({
        where: this.pedidoWhere(organizationId, range),
        select: { data: true, valor: true },
      }),
      this.prisma.tinyDocument.findMany({
        where: this.orcamentoWhere(organizationId, range),
        select: { data: true, valor: true },
      }),
      // bucket vem de whitelist acima → Prisma.raw é seguro aqui.
      this.prisma.$queryRaw<{ d: string; n: number }[]>`
        SELECT to_char(date_trunc(${Prisma.raw(`'${bucket}'`)},
                 (k.created_at AT TIME ZONE 'UTC') AT TIME ZONE ${tz}), 'YYYY-MM-DD') AS d,
               COUNT(DISTINCT ${LEAD_PERSON_KEY})::int AS n
        FROM cards k LEFT JOIN contacts ct ON ct.id = k.contact_id
        WHERE k.organization_id = ${organizationId} AND ${this.rangeSql('k.created_at', range)}
        GROUP BY 1`,
    ]);

    const toKey = this.bucketKeyFn(tz, bucket);
    type Pt = { date: string; pedidos: number; vendas: number; propostas: number; propostasValor: number; leads: number };
    const map = new Map<string, Pt>();
    const pt = (k: string): Pt => {
      let p = map.get(k);
      if (!p) {
        p = { date: k, pedidos: 0, vendas: 0, propostas: 0, propostasValor: 0, leads: 0 };
        map.set(k, p);
      }
      return p;
    };
    for (const d of peds) {
      if (!d.data) continue;
      const p = pt(toKey(d.data));
      p.pedidos += 1;
      p.vendas += Number(d.valor ?? 0);
    }
    for (const d of orcs) {
      if (!d.data) continue;
      const p = pt(toKey(d.data));
      p.propostas += 1;
      p.propostasValor += Number(d.valor ?? 0);
    }
    for (const r of leadRows) pt(r.d).leads += r.n;

    // Preenche buckets vazios entre o 1º e o último ponto (ou o range).
    const start = range?.gte ? toKey(range.gte) : [...map.keys()].sort()[0];
    const end = toKey(range?.lte ?? new Date());
    if (start) {
      for (let k = start, guard = 0; k <= end && guard < 2000; k = this.nextBucket(k, bucket), guard++) pt(k);
    }
    const points = [...map.values()]
      .filter((p) => p.date <= end)
      .sort((a, b) => a.date.localeCompare(b.date))
      .map((p) => ({ ...p, vendas: Math.round(p.vendas * 100) / 100, propostasValor: Math.round(p.propostasValor * 100) / 100 }));
    const firstNonZero = points.findIndex((p) => p.pedidos || p.propostas || p.leads);
    return { bucket, points: firstNonZero > 0 ? points.slice(firstNonZero) : points };
  }

  /** Converte um instante na chave do bucket (YYYY-MM-DD) no fuso informado.
   *  Semana começa na segunda (igual ao date_trunc('week') do Postgres). */
  private bucketKeyFn(tz: string, bucket: 'day' | 'week' | 'month'): (d: Date) => string {
    const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
    return (d: Date) => {
      const day = fmt.format(d); // YYYY-MM-DD
      if (bucket === 'day') return day;
      if (bucket === 'month') return `${day.slice(0, 7)}-01`;
      const [y, m, dd] = day.split('-').map(Number);
      const u = new Date(Date.UTC(y, m - 1, dd));
      const dow = (u.getUTCDay() + 6) % 7; // 0 = segunda
      u.setUTCDate(u.getUTCDate() - dow);
      return u.toISOString().slice(0, 10);
    };
  }

  private nextBucket(key: string, bucket: 'day' | 'week' | 'month'): string {
    const [y, m, d] = key.split('-').map(Number);
    const u = new Date(Date.UTC(y, m - 1, d));
    if (bucket === 'day') u.setUTCDate(u.getUTCDate() + 1);
    else if (bucket === 'week') u.setUTCDate(u.getUTCDate() + 7);
    else u.setUTCMonth(u.getUTCMonth() + 1);
    return u.toISOString().slice(0, 10);
  }

  /**
   * Soma em `leadsCount` os cards criados no período, pelo RESPONSÁVEL do card.
   *
   * O Tiny só tem o NOME do vendedor ("GABRIELLA APPEL GURKIEVCZ") e o CRM tem
   * o usuário ("Gabriella Appel"): casamos pelo 1º nome, só quando é único dos
   * dois lados. Sem casamento, o vendedor aparece com o nome do usuário do CRM
   * (linha só com leads). Cards sem responsável vão para "Sem vendedor".
   * Com filtro de vendedor, só conta os leads de quem casa com esse filtro.
   *
   * @example Gabriella com 42 cards no período →
   *   { vendedor: 'GABRIELLA APPEL GURKIEVCZ', leadsCount: 42, pedidosCount: 4, ... }
   */
  private async attachLeadsPerVendor<R extends { leadsCount: number }>(
    organizationId: string,
    range: DateRange | undefined,
    byVend: Map<string, R>,
    row: (k: string) => R,
    vendedorFilter?: string,
    match?: ChannelMatch | null,
  ): Promise<void> {
    // Vendedor EFETIVO do lead: o do card; se o card estiver sem, o da
    // conversa do contato (a vinculada ao card primeiro). Lead que já tem
    // vendedor na conversa NÃO conta como "Sem vendedor".
    const [leadsByUserRaw, members] = await Promise.all([
      this.prisma.$queryRaw<{ assignedToId: string | null; n: number }[]>`
        WITH k AS (
          SELECT k.id, k.created_at,
                 ${LEAD_PERSON_KEY} AS person,
                 COALESCE(k.assigned_to_id, (
                   SELECT cv.assigned_to_id FROM conversations cv
                   WHERE cv.contact_id = k.contact_id AND cv.organization_id = k.organization_id
                     AND cv.assigned_to_id IS NOT NULL
                   ORDER BY (cv.id = k.conversation_id) DESC, cv.last_message_at DESC NULLS LAST
                   LIMIT 1)) AS owner
          FROM cards k
          LEFT JOIN contacts ct ON ct.id = k.contact_id
          WHERE k.organization_id = ${organizationId} AND ${this.rangeSql('k.created_at', range)}
            ${this.leadContactSql(match)}
        ),
        -- 1 lead = 1 pessoa: se a mesma pessoa tem mais de um card no período,
        -- conta uma vez, pro vendedor do card mais recente que tem vendedor.
        p AS (
          SELECT DISTINCT ON (person) person, owner FROM k
          ORDER BY person, (owner IS NULL), created_at DESC
        )
        SELECT owner AS "assignedToId", COUNT(*)::int AS n FROM p GROUP BY 1`,
      this.prisma.userOrganization.findMany({
        where: { organizationId },
        select: { user: { select: { id: true, name: true } } },
      }),
    ]);
    const leadsByUser = leadsByUserRaw.map((r) => ({ assignedToId: r.assignedToId, _count: { _all: r.n } }));
    if (!leadsByUser.length) return;

    const keyOf = this.vendorKeyResolver([...byVend.keys()], members);
    const filterKey = vendedorFilter?.trim() || null;

    for (const g of leadsByUser) {
      const k = keyOf(g.assignedToId);
      if (filterKey && k !== filterKey) continue;
      const e = row(k);
      e.leadsCount += g._count._all;
      byVend.set(k, e);
    }
  }


  /**
   * Usuário do CRM (dono do lead) → chave da linha "Por vendedor": o nome do
   * vendedor no Tiny quando o 1º nome casa de forma única; senão o nome do
   * usuário. null → "Sem vendedor". Mesma regra da coluna Leads.
   */
  private vendorKeyResolver(
    vendorKeys: string[],
    members: { user: { id: string; name: string } | null }[],
  ): (userId: string | null) => string {
    const vendByFirst = new Map<string, string[]>();
    for (const k of vendorKeys) {
      if (k === 'Sem vendedor') continue;
      const f = this.normNameTokens(k)[0];
      if (f) vendByFirst.set(f, [...(vendByFirst.get(f) ?? []), k]);
    }
    const usersByFirst = new Map<string, number>();
    for (const m of members) {
      const f = this.normNameTokens(m.user?.name)[0];
      if (f) usersByFirst.set(f, (usersByFirst.get(f) ?? 0) + 1);
    }
    const userName = new Map(members.filter((m) => m.user).map((m) => [m.user!.id, m.user!.name]));
    return (userId) => {
      if (!userId) return 'Sem vendedor';
      const name = userName.get(userId) ?? 'Usuário removido';
      const f = this.normNameTokens(name)[0];
      const vendKeys = f ? vendByFirst.get(f) : undefined;
      return vendKeys?.length === 1 && usersByFirst.get(f!) === 1 ? vendKeys[0] : name;
    };
  }

  /**
   * ORIGEM dos leads do período por CANAL + TEMPO DE RESPOSTA, geral ou de um
   * vendedor (mesma chave da tabela "Por vendedor"). Mesmo conjunto de leads
   * da coluna Leads: 1 pessoa = 1 lead, dono efetivo (card → conversa).
   *
   * Tempo de resposta = do lead entrar (criação do card) até a 1ª mensagem
   * HUMANA ao cliente em qualquer número (regra única: vendedora no CRM,
   * celular ou Salesbot disparado por ela). Mediana em horário corrido e em
   * EXPEDIENTE (ignora noite/fim de semana/feriado da agenda da empresa).
   *
   * @example leadsByChannel(org, '2026-11-01', '2026-11-30', 'Kelen do Rosario de Moraes')
   *   → { total: 65, canais: [{ canal: 'Google', leads: 21, respondidos: 20,
   *        medianaMin: 12, medianaExpedienteMin: 7, ate15minPct: 0.71 }, ...] }
   */
  async leadsByChannel(organizationId: string, from?: string, to?: string, vendedor?: string) {
    const range = this.buildRange(from, to);
    const human = humanOutboundSql('m');
    const [rows, members, vendPed, vendOrc, org, me, docs] = await Promise.all([
      this.prisma.$queryRaw<
        {
          createdAt: Date;
          owner: string | null;
          src: string | null;
          ktr: any;
          ctr: any;
          chan: string | null;
          firstHuman: Date | null;
        }[]
      >`
        WITH k AS (
          SELECT k.id, k.created_at, k.contact_id, k.conversation_id, k.metadata,
                 ${LEAD_PERSON_KEY} AS person,
                 COALESCE(k.assigned_to_id, (
                   SELECT cv.assigned_to_id FROM conversations cv
                   WHERE cv.contact_id = k.contact_id AND cv.organization_id = k.organization_id
                     AND cv.assigned_to_id IS NOT NULL
                   ORDER BY (cv.id = k.conversation_id) DESC, cv.last_message_at DESC NULLS LAST
                   LIMIT 1)) AS owner
          FROM cards k
          LEFT JOIN contacts ct ON ct.id = k.contact_id
          WHERE k.organization_id = ${organizationId} AND ${this.rangeSql('k.created_at', range)}
        ),
        p AS (
          SELECT DISTINCT ON (person) * FROM k
          ORDER BY person, (owner IS NULL), created_at DESC
        )
        SELECT p.created_at AS "createdAt", p.owner,
               p.metadata->>'source' AS src,
               p.metadata->'tracking' AS ktr,
               ct.metadata->'tracking' AS ctr,
               (SELECT ch.type::text FROM conversations cv JOIN channels ch ON ch.id = cv.channel_id
                 WHERE cv.contact_id = p.contact_id
                 ORDER BY (cv.id = p.conversation_id) DESC, cv.created_at ASC LIMIT 1) AS chan,
               (SELECT min(m.created_at) FROM conversations cv JOIN messages m ON m.conversation_id = cv.id
                 WHERE cv.contact_id = p.contact_id AND ${human}
                   AND m.created_at >= p.created_at - interval '1 minute') AS "firstHuman"
        FROM p LEFT JOIN contacts ct ON ct.id = p.contact_id`,
      this.prisma.userOrganization.findMany({
        where: { organizationId },
        select: { user: { select: { id: true, name: true } } },
      }),
      vendedor
        ? this.prisma.tinyDocument.groupBy({ by: ['vendedor'], where: this.pedidoWhere(organizationId, range) })
        : Promise.resolve([] as { vendedor: string | null }[]),
      vendedor
        ? this.prisma.tinyDocument.groupBy({ by: ['vendedor'], where: this.orcamentoWhere(organizationId, range) })
        : Promise.resolve([] as { vendedor: string | null }[]),
      this.prisma.organization.findUnique({
        where: { id: organizationId },
        select: { businessHours247: true, businessTimezone: true, businessHoursSchedule: true, businessHolidays: true },
      }),
      this.leadScope.restrictedUserId(organizationId),
      this.docsByChannel(organizationId, range, vendedor),
    ]);

    let leads = rows;
    if (me) leads = leads.filter((r) => r.owner === me); // vendedora: só os dela
    if (vendedor) {
      const keys = [...new Set([...vendPed, ...vendOrc].map((v) => v.vendedor?.trim() || 'Sem vendedor'))];
      const keyOf = this.vendorKeyResolver(keys, members as any);
      leads = leads.filter((r) => keyOf(r.owner) === vendedor.trim());
    }

    type Agg = {
      leads: number; respondidos: number; min: number[]; exp: number[]; ate15: number;
      propostas: number; propostasValor: number; pedidos: number; pedidosValor: number;
    };
    const blank = (): Agg => ({
      leads: 0, respondidos: 0, min: [], exp: [], ate15: 0,
      propostas: 0, propostasValor: 0, pedidos: 0, pedidosValor: 0,
    });
    const by = new Map<string, Agg>();
    const all: Agg = blank();
    for (const r of leads) {
      const canal = leadChannel(r.src, { ...(r.ctr ?? {}), ...(r.ktr ?? {}) }, r.chan);
      const a = by.get(canal) ?? blank();
      for (const g of [a, all]) {
        g.leads++;
        if (r.firstHuman) {
          const start = new Date(r.createdAt);
          const end = new Date(r.firstHuman);
          const real = Math.max(0, (end.getTime() - start.getTime()) / 60000);
          const exp = org ? businessMinutesBetween(org as any, start, end) : real;
          g.respondidos++;
          g.min.push(real);
          g.exp.push(exp);
          if (exp <= 15) g.ate15++;
        }
      }
      by.set(canal, a);
    }
    // Propostas/pedidos do período no canal do lead do contato. Vendedora
    // restrita: só os documentos de leads dela (mesma regra da coluna Leads).
    for (const d of docs) {
      if (me && d.owner !== me) continue;
      const a = by.get(d.canal) ?? blank();
      for (const g of [a, all]) {
        if (d.kind === 'PEDIDO') {
          g.pedidos++;
          g.pedidosValor += d.valor;
        } else {
          g.propostas++;
          g.propostasValor += d.valor;
        }
      }
      by.set(d.canal, a);
    }
    const r2 = (n: number) => Math.round(n * 100) / 100;
    const out = (canal: string, a: Agg) => ({
      canal,
      leads: a.leads,
      respondidos: a.respondidos,
      semResposta: a.leads - a.respondidos,
      medianaMin: median(a.min),
      medianaExpedienteMin: median(a.exp),
      mediaExpedienteMin: a.exp.length ? Math.round(a.exp.reduce((x, y) => x + y, 0) / a.exp.length) : null,
      ate15minPct: a.leads ? a.ate15 / a.leads : null,
      propostas: a.propostas,
      propostasValor: r2(a.propostasValor),
      pedidos: a.pedidos,
      pedidosValor: r2(a.pedidosValor),
    });
    return {
      vendedor: vendedor?.trim() || null,
      total: out('Total', all),
      canais: [...by.entries()]
        .map(([c, a]) => out(c, a))
        .sort((x, y) =>
          // "Sem lead vinculado" sempre por último
          Number(x.canal === SEM_LEAD_CANAL) - Number(y.canal === SEM_LEAD_CANAL) ||
          y.leads - x.leads || y.pedidosValor - x.pedidosValor),
    };
  }

  /**
   * Propostas e pedidos do PERÍODO (por data do documento, MESMO filtro dos
   * cards "Qtd. de propostas"/pedidos — então o Total bate com a tela)
   * atribuídos ao CANAL de origem do lead do contato vinculado.
   *
   * Qual card do contato define o canal: o mais recente criado ATÉ a data do
   * documento (a entrada que gerou a negociação); se todos forem posteriores,
   * o mais antigo. Documento sem contato vinculado ou contato sem card cai em
   * "Sem lead vinculado". O canal usa a mesma leadChannel() da coluna Leads.
   *
   * @example → [{ kind: 'PEDIDO', valor: 4890, canal: 'Meta Ads', owner: 'userKelen' },
   *             { kind: 'ORCAMENTO', valor: 1200, canal: 'Sem lead vinculado', owner: null }]
   */
  private async docsByChannel(
    organizationId: string,
    range: DateRange | undefined,
    vendedor?: string,
  ): Promise<Array<{ kind: 'PEDIDO' | 'ORCAMENTO'; valor: number; canal: string; owner: string | null }>> {
    const [peds, orcs] = await Promise.all([
      this.prisma.tinyDocument.findMany({
        where: this.pedidoWhere(organizationId, range, vendedor),
        select: { id: true },
      }),
      this.prisma.tinyDocument.findMany({
        where: this.orcamentoWhere(organizationId, range, vendedor),
        select: { id: true },
      }),
    ]);
    const ids = [...peds, ...orcs].map((d) => d.id);
    if (ids.length === 0) return [];

    const rows = await this.prisma.$queryRaw<
      {
        kind: string;
        valor: number | null;
        hasCard: boolean;
        src: string | null;
        ktr: any;
        ctr: any;
        chan: string | null;
        owner: string | null;
      }[]
    >`
      SELECT d.kind, d.valor::float AS valor,
             (c.id IS NOT NULL) AS "hasCard",
             c.metadata->>'source' AS src,
             c.metadata->'tracking' AS ktr,
             ct.metadata->'tracking' AS ctr,
             (SELECT ch.type::text FROM conversations cv JOIN channels ch ON ch.id = cv.channel_id
               WHERE cv.contact_id = d.contact_id
               ORDER BY (cv.id = c.conversation_id) DESC, cv.created_at ASC LIMIT 1) AS chan,
             COALESCE(c.assigned_to_id, (
               SELECT cv.assigned_to_id FROM conversations cv
               WHERE cv.contact_id = d.contact_id AND cv.organization_id = d.organization_id
                 AND cv.assigned_to_id IS NOT NULL
               ORDER BY (cv.id = c.conversation_id) DESC, cv.last_message_at DESC NULLS LAST
               LIMIT 1)) AS owner
      FROM tiny_documents d
      LEFT JOIN contacts ct ON ct.id = d.contact_id
      LEFT JOIN LATERAL (
        SELECT k.id, k.metadata, k.conversation_id, k.assigned_to_id
        FROM cards k
        WHERE k.contact_id = d.contact_id AND k.organization_id = d.organization_id
        ORDER BY (k.created_at <= COALESCE(d.data, now())) DESC,
                 CASE WHEN k.created_at <= COALESCE(d.data, now()) THEN k.created_at END DESC NULLS LAST,
                 k.created_at ASC
        LIMIT 1
      ) c ON true
      WHERE d.id = ANY(${ids})`;

    return rows.map((r) => ({
      kind: r.kind === 'PEDIDO' ? 'PEDIDO' : 'ORCAMENTO',
      valor: Number(r.valor ?? 0),
      canal: r.hasCard ? leadChannel(r.src, { ...(r.ctr ?? {}), ...(r.ktr ?? {}) }, r.chan) : SEM_LEAD_CANAL,
      owner: r.owner,
    }));
  }

  // ── Leads sem resposta (regra única) ─────────────────────────────────

  /** Filtro de período em SQL (colunas timestamp em UTC). */
  private rangeSql(col: string, range?: DateRange): Prisma.Sql {
    const c = Prisma.raw(col);
    const parts: Prisma.Sql[] = [];
    if (range?.gte) parts.push(Prisma.sql`${c} >= (${range.gte.toISOString()}::timestamptz AT TIME ZONE 'UTC')`);
    if (range?.lte) parts.push(Prisma.sql`${c} <= (${range.lte.toISOString()}::timestamptz AT TIME ZONE 'UTC')`);
    return parts.length ? Prisma.join(parts, ' AND ') : Prisma.sql`true`;
  }

  /**
   * Cards (leads) do período SEM RESPOSTA, com o motivo:
   *  - 'sem_contato' = ninguém nunca enviou nada pro contato (inclui lead de LP
   *    sem conversa);
   *  - ou o `kind` da conversa esperando resposta humana (waiting-reply.sql).
   */
  private leadsNoResponseSql(
    organizationId: string,
    range?: DateRange,
    scopeUserId?: string | null,
    match?: ChannelMatch | null,
  ): Prisma.Sql {
    // Vendedora: só os leads DELA (vendedor do card; sem, o da conversa).
    const scope = scopeUserId
      ? Prisma.sql`AND COALESCE(k.assigned_to_id, (
          SELECT cv.assigned_to_id FROM conversations cv
          WHERE cv.contact_id = k.contact_id AND cv.organization_id = k.organization_id
            AND cv.assigned_to_id IS NOT NULL
          ORDER BY (cv.id = k.conversation_id) DESC, cv.last_message_at DESC NULLS LAST
          LIMIT 1)) = ${scopeUserId}`
      : Prisma.empty;
    return Prisma.sql`
      WITH k AS (
        SELECT k.id, k.contact_id, k.created_at, k.status, ${LEAD_PERSON_KEY} AS person
        FROM cards k LEFT JOIN contacts ct ON ct.id = k.contact_id
        WHERE k.organization_id = ${organizationId} AND ${this.rangeSql('k.created_at', range)}
          ${scope}
          ${this.leadContactSql(match)}
      ),
      w AS (
        ${waitingConversationsSql(Prisma.sql`c.organization_id = ${organizationId}
          AND c.contact_id IN (SELECT contact_id FROM k WHERE contact_id IS NOT NULL)
          AND c.status <> 'CLOSED'`)}
      ),
      wk AS (
        SELECT DISTINCT ON ("contactId") "contactId", kind, "waitingSince"
        FROM w ORDER BY "contactId", "waitingSince" DESC
      )
      SELECT DISTINCT ON (k.person)
             k.id AS "cardId", k.created_at AS "createdAt",
             COALESCE(wk.kind, 'sem_contato') AS motivo,
             wk."waitingSince" AS "waitingSince"
      FROM k
      LEFT JOIN wk ON wk."contactId" = k.contact_id
        -- "esperando" só vale pra lead EM ANDAMENTO (card aberto) e depois de
        -- 15 min (mesmo limite do alerta) — lead ganho/perdido ou conversa
        -- encerrada não é pendência.
        AND k.status = 'OPEN'
        AND wk."waitingSince" < (now() AT TIME ZONE 'UTC') - interval '15 minutes'
      WHERE wk."contactId" IS NOT NULL
         OR NOT EXISTS (
           SELECT 1 FROM conversations cv JOIN messages m ON m.conversation_id = cv.id
           WHERE cv.contact_id = k.contact_id AND m.direction = 'OUTBOUND'
         )
      -- 1 por pessoa (card mais recente)
      ORDER BY k.person, k.created_at DESC`;
  }

  /**
   * Leads ÚNICOS do período: pessoas distintas, não cards. A mesma pessoa com
   * card da LP + card do WhatsApp (ou 2 contatos com o mesmo telefone) conta 1.
   */
  private async countUniqueLeads(organizationId: string, range?: DateRange, match?: ChannelMatch | null): Promise<number> {
    const rows = await this.prisma.$queryRaw<{ n: number }[]>`
      SELECT COUNT(DISTINCT ${LEAD_PERSON_KEY})::int AS n
      FROM cards k LEFT JOIN contacts ct ON ct.id = k.contact_id
      WHERE k.organization_id = ${organizationId} AND ${this.rangeSql('k.created_at', range)}
        ${this.leadContactSql(match)}`;
    return rows[0]?.n ?? 0;
  }

  private async countLeadsNoResponse(organizationId: string, range?: DateRange, match?: ChannelMatch | null): Promise<number> {
    const me = await this.leadScope.restrictedUserId(organizationId);
    const rows = await this.prisma.$queryRaw<{ n: number }[]>`
      SELECT COUNT(*)::int AS n FROM (${this.leadsNoResponseSql(organizationId, range, me, match)}) x`;
    return rows[0]?.n ?? 0;
  }

  /**
   * LISTA dos leads SEM RESPOSTA do período (o drill-down do card "Sem
   * resposta"). Mesma definição do contador (leadsNoResponseSql): nunca
   * contatado OU esperando resposta humana (robô na abertura conta como
   * resposta; cliente que respondeu ao robô e ficou sem humano, não). NÃO filtra por
   * vendedor — igual ao contador — pra bater com o número mostrado.
   *
   * Para cada lead resolve:
   *  - conversationId pra abrir no inbox (o do card; senão a conversa mais
   *    recente do contato), ou null quando não há conversa nenhuma;
   *  - origem da PRIMEIRA criação no CRM:
   *      'whatsapp' = veio de mensagem do lead no WhatsApp (há INBOUND do
   *                   contato até/antes da criação do card — o inbound criou o
   *                   card via ensureEntryCard);
   *      'funil'    = criado como CARD no funil (Lead Ads / Landing Page /
   *                   manual), sem conversa ou com o 1º inbound DEPOIS do card.
   *
   * Paginado (offset) — ordena do mais novo pro mais antigo.
   */
  async leadsNoResponseList(
    organizationId: string,
    from?: string,
    to?: string,
    page = 1,
    limit = 50,
    channels?: string[],
  ) {
    const range = this.buildRange(from, to);
    const take = Math.min(Math.max(limit, 1), 200);
    const skip = (Math.max(page, 1) - 1) * take;

    const match = await this.resolveChannelMatch(organizationId, range, channels);
    // Mesma regra do contador (summary) — total e página saem do mesmo SQL.
    const base = this.leadsNoResponseSql(
      organizationId,
      range,
      await this.leadScope.restrictedUserId(organizationId),
      match,
    );
    const [countRows, pageRows] = await Promise.all([
      this.prisma.$queryRaw<{ n: number }[]>`SELECT COUNT(*)::int AS n FROM (${base}) x`,
      this.prisma.$queryRaw<{ cardId: string; motivo: string; waitingSince: Date | null }[]>`
        SELECT "cardId", motivo, "waitingSince" FROM (${base}) x
        ORDER BY "createdAt" DESC OFFSET ${skip} LIMIT ${take}`,
    ]);
    const total = countRows[0]?.n ?? 0;
    const motivoByCard = new Map(pageRows.map((r) => [r.cardId, r]));

    const [cards] = await Promise.all([
      this.prisma.card.findMany({
        where: { organizationId, id: { in: pageRows.map((r) => r.cardId) } },
        select: {
          id: true,
          title: true,
          createdAt: true,
          conversationId: true,
          contact: { select: { id: true, name: true, phone: true } },
          assignedTo: { select: { id: true, name: true } },
        },
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    // Resolve origem + conversa pra abrir, por contato (1 query só pra página).
    const contactIds = [
      ...new Set(cards.map((c) => c.contact?.id).filter((x): x is string => !!x)),
    ];
    const convs = contactIds.length
      ? await this.prisma.conversation.findMany({
          where: { contactId: { in: contactIds } },
          select: {
            id: true,
            contactId: true,
            lastMessageAt: true,
            assignedTo: { select: { id: true, name: true } },
          },
          orderBy: { lastMessageAt: 'desc' },
        })
      : [];

    // Agrega 1º e último INBOUND por conversa (server-side), depois reduz por
    // contato. 1º inbound → detecta origem; último inbound → "tempo sem contato".
    const convToContact = new Map<string, string | null>(
      convs.map((cv) => [cv.id, cv.contactId]),
    );
    const convIds = convs.map((cv) => cv.id);
    const inboundAgg = convIds.length
      ? await this.prisma.message.groupBy({
          by: ['conversationId'],
          where: { conversationId: { in: convIds }, direction: 'INBOUND' as const },
          _min: { createdAt: true },
          _max: { createdAt: true },
        })
      : [];

    const firstInboundByContact = new Map<string, Date>();
    const lastInboundByContact = new Map<string, Date>();
    for (const a of inboundAgg) {
      const cid = convToContact.get(a.conversationId);
      if (!cid) continue;
      if (a._min.createdAt) {
        const cur = firstInboundByContact.get(cid);
        if (!cur || a._min.createdAt < cur) firstInboundByContact.set(cid, a._min.createdAt);
      }
      if (a._max.createdAt) {
        const cur = lastInboundByContact.get(cid);
        if (!cur || a._max.createdAt > cur) lastInboundByContact.set(cid, a._max.createdAt);
      }
    }
    // Conversa mais recente por contato (convs já ordenadas desc) — p/ abrir inbox.
    const latestConvByContact = new Map<string, string>();
    // Vendedora da conversa do contato (fallback quando o card está sem).
    const convSellerByContact = new Map<string, { id: string; name: string }>();
    for (const cv of convs) {
      if (cv.contactId && !latestConvByContact.has(cv.contactId)) {
        latestConvByContact.set(cv.contactId, cv.id);
      }
      if (cv.contactId && cv.assignedTo && !convSellerByContact.has(cv.contactId)) {
        convSellerByContact.set(cv.contactId, cv.assignedTo);
      }
    }

    // Tolerância: o card do inbound é criado logo DEPOIS da mensagem; damos 2min.
    const EPS_MS = 2 * 60 * 1000;
    const items = cards.map((c) => {
      const cid = c.contact?.id ?? null;
      const firstInbound = cid ? firstInboundByContact.get(cid) : undefined;
      const origem: 'whatsapp' | 'funil' =
        firstInbound && firstInbound.getTime() <= c.createdAt.getTime() + EPS_MS
          ? 'whatsapp'
          : 'funil';
      const conversationId =
        c.conversationId ?? (cid ? latestConvByContact.get(cid) ?? null : null);
      // "Tempo sem contato": desde a última mensagem do cliente; se nunca houve
      // inbound (lead só de card/funil), desde a criação do lead.
      const lastInbound = cid ? lastInboundByContact.get(cid) : undefined;
      const lastContactAt = (lastInbound ?? c.createdAt).toISOString();
      return {
        cardId: c.id,
        title: c.title,
        name: c.contact?.name ?? c.title ?? null,
        phone: c.contact?.phone ?? null,
        conversationId,
        origem,
        /** sem_contato | nunca_respondido | apos_robo | aguardando_vendedor */
        motivo: motivoByCard.get(c.id)?.motivo ?? 'sem_contato',
        createdAt: c.createdAt.toISOString(),
        // Vendedora atribuída: a do card; sem, a da conversa do contato.
        vendedor: (c.assignedTo ?? (cid ? convSellerByContact.get(cid) : undefined))?.name ?? null,
        vendedorId: (c.assignedTo ?? (cid ? convSellerByContact.get(cid) : undefined))?.id ?? null,
        // Esperando: desde a última mensagem do cliente sem resposta humana.
        lastContactAt: motivoByCard.get(c.id)?.waitingSince
          ? new Date(motivoByCard.get(c.id)!.waitingSince!).toISOString()
          : lastContactAt,
      };
    });

    return {
      items,
      pagination: {
        page: Math.max(page, 1),
        limit: take,
        total,
        totalPages: Math.ceil(total / take),
      },
    };
  }

  /**
   * Mapa id->nome dos vendedores, derivado do `raw` dos PEDIDOS (a listagem de
   * pedidos traz vendedor {id, nome}). O detalhe do ORÇAMENTO só traz
   * vendedor.id — sem nome — e o endpoint /vendedores do Tiny não devolve nome;
   * por isso resolvemos o nome por este mapa. Consulta barata (poucos
   * vendedores) via JSON no Postgres.
   */
  private async buildVendedorMap(
    organizationId: string,
    integrationId: string,
  ): Promise<Map<string, string>> {
    // O id do vendedor é da CONTA do Tiny (outra empresa tem outros ids).
    const rows = await this.prisma.$queryRaw<Array<{ id: string | null; nome: string | null }>>`
      SELECT DISTINCT raw->'vendedor'->>'id' AS id, raw->'vendedor'->>'nome' AS nome
      FROM tiny_documents
      WHERE organization_id = ${organizationId}
        AND integration_id = ${integrationId}
        AND kind = 'PEDIDO'
        AND raw->'vendedor'->>'id' IS NOT NULL
        AND raw->'vendedor'->>'nome' IS NOT NULL
    `;
    const map = new Map<string, string>();
    for (const r of rows) if (r.id && r.nome) map.set(String(r.id), r.nome);
    return map;
  }

  /** Mapa id->nome de vendedor por conta, carregado sob demanda numa rodada. */
  private vendorMapLoader(organizationId: string) {
    const cache = new Map<string, Map<string, string>>();
    return async (integrationId: string) => {
      let m = cache.get(integrationId);
      if (!m) {
        m = await this.buildVendedorMap(organizationId, integrationId);
        cache.set(integrationId, m);
      }
      return m;
    };
  }

  /**
   * Backfill único: reprocessa as PROPOSTAS que ficaram sem vendedor ('—' ou
   * null) — relê o detalhe, pega vendedor.id e resolve o nome pelo mapa dos
   * pedidos. Só grava quando resolve um nome (não sobrescreve com null).
   * Idempotente. @example { scanned: 151, updated: 151 }
   */
  async backfillVendedoresOrcamento(
    organizationId: string,
  ): Promise<{ scanned: number; updated: number }> {
    const vendMapOf = this.vendorMapLoader(organizationId);
    const pend = await this.prisma.tinyDocument.findMany({
      where: {
        organizationId,
        kind: 'ORCAMENTO',
        integration: { status: 'active' },
        OR: [{ vendedor: null }, { vendedor: '—' }],
      },
      select: { id: true, tinyId: true, integrationId: true },
    });
    let updated = 0;
    for (const d of pend) {
      try {
        const det = await this.http.getOrcamento(d.integrationId, d.tinyId);
        const vendMap = await vendMapOf(d.integrationId);
        const vid = det?.vendedor?.id != null ? String(det.vendedor.id) : null;
        const nome = det?.vendedor?.nome ?? (vid ? vendMap.get(vid) : undefined) ?? null;
        if (nome) {
          await this.prisma.tinyDocument.update({
            where: { id: d.id },
            data: { vendedor: nome },
          });
          updated++;
        }
      } catch (err: any) {
        this.logger.warn(
          `backfill vendedor orçamento ${d.tinyId} falhou: ${err?.message ?? err}`,
        );
      }
    }
    this.logger.log(
      `backfillVendedoresOrcamento org=${organizationId} scanned=${pend.length} updated=${updated}`,
    );
    return { scanned: pend.length, updated };
  }

  /**
   * Enriquecimento sob demanda via detalhe do Tiny (capado por rodada):
   *  - PEDIDO candidato (não cancelado/incompleto, não-marketplace) sem
   *    natureza → busca detalhe e preenche natureza (+ vendedor se faltar).
   *  - ORÇAMENTO sem vendedor → busca detalhe e preenche vendedor.
   * Best-effort: falha numa não derruba as outras. O cron completa ao longo
   * dos ciclos (rows que continuam nulas são retentadas).
   */
  /**
   * Lê do detalhe do Tiny o FRETE (+ outras despesas) dos pedidos de venda
   * direta, para a comissão ser calculada só sobre produtos. Re-lê quando o
   * valor do pedido mudou desde a última leitura (freteValorRef ≠ valor).
   * Mais recentes primeiro; `from`/`to` restringem ao mês da apuração.
   * @example await enrichFreight(org, { limit: 30 }) // → { checked: 30, failed: 0 }
   */
  async enrichFreight(
    organizationId: string,
    opts: { limit: number; from?: Date; to?: Date },
  ): Promise<{ checked: number; failed: number }> {
    const rows = await this.prisma.$queryRaw<
      { id: string; tinyId: string; integrationId: string; valor: any }[]
    >`
      SELECT d.id, d.tiny_id AS "tinyId", d.integration_id AS "integrationId", d.valor
      FROM tiny_documents d
      JOIN tiny_integrations ti ON ti.id = d.integration_id AND ti.status = 'active'
      WHERE d.organization_id = ${organizationId}
        AND kind = 'PEDIDO' AND is_marketplace = false
        AND natureza ILIKE '%venda%'
        AND COALESCE(situacao, '') <> ALL(${PEDIDO_STATUS_EXCLUIDOS}::text[])
        AND (frete_checked_at IS NULL OR valor_produtos IS NULL OR frete_valor_ref IS DISTINCT FROM valor)
        ${opts.from ? Prisma.sql`AND data >= (${opts.from.toISOString()}::timestamptz AT TIME ZONE 'UTC')` : Prisma.empty}
        ${opts.to ? Prisma.sql`AND data <= (${opts.to.toISOString()}::timestamptz AT TIME ZONE 'UTC')` : Prisma.empty}
      ORDER BY data DESC NULLS LAST
      LIMIT ${opts.limit}`;
    let checked = 0;
    let failed = 0;
    for (const r of rows) {
      try {
        const det = await this.http.getPedido(r.integrationId, r.tinyId);
        const frete = this.parseDecimal(det?.valorFrete) ?? 0;
        const outras = this.parseDecimal(det?.valorOutrasDespesas) ?? 0;
        const totalProdutos = this.parseDecimal(det?.valorTotalProdutos);
        const desconto = this.parseDecimal(det?.valorDesconto) ?? 0;
        // Produtos LÍQUIDOS = produtos − desconto. Sem o total de produtos no
        // detalhe, deriva do total do pedido: total − frete − outras despesas.
        const produtos =
          totalProdutos != null
            ? totalProdutos - desconto
            : Number(r.valor ?? 0) - frete - outras;
        await this.prisma.tinyDocument.update({
          where: { id: r.id },
          data: {
            valorFrete: frete as any,
            valorProdutos: Math.max(0, Math.round(produtos * 100) / 100) as any,
            freteCheckedAt: new Date(),
            freteValorRef: r.valor,
          },
        });
        checked++;
      } catch (err: any) {
        failed++;
        if (err?.statusCode !== 404) {
          this.logger.warn(`frete do pedido ${r.tinyId} falhou: ${err?.message ?? err}`);
        }
      }
    }
    return { checked, failed };
  }

  private async enrichDetails(organizationId: string, limit: number): Promise<void> {
    const half = Math.ceil(limit / 2);
    const [pedidos, orcamentos] = await Promise.all([
      this.prisma.tinyDocument.findMany({
        where: {
          organizationId,
          kind: 'PEDIDO',
          natureza: null,
          isMarketplace: false,
          situacao: { notIn: PEDIDO_STATUS_EXCLUIDOS },
          integration: { status: 'active' },
        },
        select: { id: true, tinyId: true, vendedor: true, integrationId: true },
        take: half,
      }),
      this.prisma.tinyDocument.findMany({
        where: { organizationId, kind: 'ORCAMENTO', vendedor: null, integration: { status: 'active' } },
        select: { id: true, tinyId: true, integrationId: true },
        take: half,
      }),
    ]);

    for (const d of pedidos) {
      try {
        const det = await this.http.getPedido(d.integrationId, d.tinyId);
        await this.prisma.tinyDocument.update({
          where: { id: d.id },
          data: {
            natureza: det?.naturezaOperacao?.nome ?? '—',
            ...(d.vendedor ? {} : { vendedor: det?.vendedor?.nome ?? null }),
          },
        });
      } catch (err: any) {
        // 404 = pedido excluído no Tiny (número pode ser reaproveitado). Marca
        // como Removido pra sair dos totais em vez de retentar pra sempre.
        if (err?.statusCode === 404) {
          await this.prisma.tinyDocument
            .update({ where: { id: d.id }, data: { situacao: 'Removido' } })
            .catch(() => undefined);
          continue;
        }
        this.logger.warn(`enrich pedido ${d.tinyId} falhou: ${err?.message ?? err}`);
      }
    }
    // Mapa id->nome (o detalhe do orçamento só traz vendedor.id), por conta.
    const vendMapOf = this.vendorMapLoader(organizationId);
    for (const d of orcamentos) {
      try {
        const det = await this.http.getOrcamento(d.integrationId, d.tinyId);
        const vendMap = await vendMapOf(d.integrationId);
        const vid = det?.vendedor?.id != null ? String(det.vendedor.id) : null;
        // '—' sinaliza "resolvido sem vendedor" e evita retentar pra sempre.
        const nome = det?.vendedor?.nome ?? (vid ? vendMap.get(vid) : undefined) ?? '—';
        await this.prisma.tinyDocument.update({
          where: { id: d.id },
          data: { vendedor: nome },
        });
      } catch (err: any) {
        this.logger.warn(`enrich orçamento ${d.tinyId} falhou: ${err?.message ?? err}`);
      }
    }
  }

  /**
   * Listagem paginada de documentos por tipo, com o LEAD vinculado (contato do
   * CRM) já embutido — pronto pra tabela do frontend. Ordena por data desc.
   */
  /**
   * Status do comprovante de um pedido: compara a soma dos comprovantes com o
   * total. 'na' = não se aplica (orçamento). Usado no filtro e na listagem.
   */
  private computeComprovanteStatus(
    kind: string,
    valor: number | null,
    count: number,
    soma: number,
  ): 'sem' | 'parcial' | 'confere' | 'excedente' | 'na' {
    if (kind !== 'PEDIDO') return 'na';
    if (count === 0) return 'sem';
    if (valor == null) return 'confere';
    const diff = soma - valor;
    if (Math.abs(diff) <= 0.01) return 'confere';
    return diff < 0 ? 'parcial' : 'excedente';
  }

  async listDocuments(
    organizationId: string,
    kind: 'PEDIDO' | 'ORCAMENTO',
    page = 1,
    limit = 30,
    from?: string,
    to?: string,
    vendedor?: string,
    comprovanteStatus?: string,
    channels?: string[],
    empresas?: string[],
  ) {
    const range = this.buildRange(from, to);
    const match = await this.resolveChannelMatch(organizationId, range, channels);
    const baseWhere =
      kind === 'PEDIDO'
        ? this.pedidoWhere(organizationId, range, vendedor, match, empresas)
        : this.orcamentoWhere(organizationId, range, vendedor, match, empresas);
    const take = Math.min(Math.max(limit, 1), 100);
    const skip = (Math.max(page, 1) - 1) * take;
    const orderBy = [
      { data: 'desc' as const },
      { createdAt: 'desc' as const },
    ];
    const contactSelect = {
      contact: { select: { id: true, name: true, phone: true, email: true } },
    };

    // Filtro por status de comprovante (só pedidos). 'sem' resolve por relação
    // (sem join de soma); 'parcial'/'confere'/'excedente' precisam da soma vs
    // total — aí materializamos os ids que batem, com a mesma ordenação, e
    // paginamos sobre eles.
    const statusFilter =
      kind === 'PEDIDO' && comprovanteStatus ? comprovanteStatus : null;
    const sumBased =
      !!statusFilter &&
      ['parcial', 'confere', 'excedente'].includes(statusFilter);

    let where: Record<string, any> = baseWhere;
    let total: number;
    let pageIds: string[] | null = null;

    if (sumBased) {
      const candidates = await this.prisma.tinyDocument.findMany({
        where,
        orderBy,
        select: { id: true, valor: true },
      });
      const candIds = candidates.map((c) => c.id);
      const candRec = new Map<string, { count: number; soma: number }>();
      if (candIds.length > 0) {
        const agg = await this.prisma.tinyReceipt.groupBy({
          by: ['tinyDocumentId'],
          where: { tinyDocumentId: { in: candIds } },
          _count: { _all: true },
          _sum: { valor: true },
        });
        for (const g of agg) {
          candRec.set(g.tinyDocumentId, {
            count: g._count._all,
            soma: Number(g._sum.valor ?? 0),
          });
        }
      }
      const matchedIds = candidates
        .filter((c) => {
          const rec = candRec.get(c.id);
          return (
            this.computeComprovanteStatus(
              'PEDIDO',
              c.valor != null ? Number(c.valor) : null,
              rec?.count ?? 0,
              rec?.soma ?? 0,
            ) === statusFilter
          );
        })
        .map((c) => c.id);
      total = matchedIds.length;
      pageIds = matchedIds.slice(skip, skip + take);
    } else {
      if (statusFilter === 'sem') {
        where = { ...baseWhere, receipts: { none: {} } };
      }
      total = await this.prisma.tinyDocument.count({ where });
    }

    const rows = await this.prisma.tinyDocument.findMany({
      where: pageIds ? { ...where, id: { in: pageIds } } : where,
      orderBy,
      ...(pageIds ? {} : { skip, take }),
      include: { ...contactSelect, integration: { select: { id: true, label: true, accountName: true } } },
    });

    // Resolve a conversa mais recente de cada lead (contato) desta página, num
    // único batch, pra o front conseguir "ir para a conversa" a partir do pedido.
    const contactIds = [
      ...new Set(
        rows
          .map((d) => d.contact?.id)
          .filter((v): v is string => typeof v === 'string'),
      ),
    ];
    const convByContact = new Map<string, string>();
    // Última mensagem ENVIADA ao cliente (OUTBOUND), por contato — pode estar em
    // qualquer canal do lead, então reduzimos ao mais recente entre as conversas.
    const lastSentByContact = new Map<string, Date>();
    if (contactIds.length > 0) {
      const convs = await this.prisma.conversation.findMany({
        where: { organizationId, contactId: { in: contactIds } },
        orderBy: { lastMessageAt: 'desc' },
        select: { id: true, contactId: true },
      });
      const convToContact = new Map<string, string>();
      for (const c of convs) {
        if (!c.contactId) continue;
        convToContact.set(c.id, c.contactId);
        if (!convByContact.has(c.contactId)) {
          convByContact.set(c.contactId, c.id);
        }
      }
      const convIds = convs.map((c) => c.id);
      if (convIds.length > 0) {
        const grouped = await this.prisma.message.groupBy({
          by: ['conversationId'],
          where: { conversationId: { in: convIds }, direction: 'OUTBOUND' },
          _max: { createdAt: true },
        });
        for (const g of grouped) {
          const cid = convToContact.get(g.conversationId);
          const at = g._max.createdAt;
          if (cid && at) {
            const cur = lastSentByContact.get(cid);
            if (!cur || at > cur) lastSentByContact.set(cid, at);
          }
        }
      }
    }

    // Comprovantes de pagamento (vários por pedido): conta + soma dos valores
    // por documento desta página, pra comparar com o total e alertar na linha.
    const docIds = rows.map((d) => d.id);
    const recByDoc = new Map<string, { count: number; soma: number }>();
    if (docIds.length > 0) {
      const agg = await this.prisma.tinyReceipt.groupBy({
        by: ['tinyDocumentId'],
        where: { tinyDocumentId: { in: docIds } },
        _count: { _all: true },
        _sum: { valor: true },
      });
      for (const g of agg) {
        recByDoc.set(g.tinyDocumentId, {
          count: g._count._all,
          soma: Number(g._sum.valor ?? 0),
        });
      }
    }
    const statusComprovante = (d: (typeof rows)[number]) => {
      const rec = recByDoc.get(d.id);
      return this.computeComprovanteStatus(
        d.kind,
        d.valor != null ? Number(d.valor) : null,
        rec?.count ?? 0,
        rec?.soma ?? 0,
      );
    };

    return {
      items: rows.map((d) => ({
        id: d.id,
        kind: d.kind,
        tinyId: d.tinyId,
        // Empresa (conta do Tiny) de onde veio o documento.
        integrationId: d.integrationId,
        empresa: d.integration?.label || d.integration?.accountName || 'Tiny',
        numero: d.numero,
        situacao: d.situacao,
        data: d.data,
        valor: d.valor != null ? Number(d.valor) : null,
        clienteNome: d.clienteNome,
        clienteTelefone: d.clienteTelefone,
        vendedor: d.vendedor,
        matchedBy: d.matchedBy,
        // Produtos líquidos e frete (lidos do detalhe do Tiny para o valor atual
        // do pedido); null enquanto não apurados.
        ...(() => {
          const ok =
            d.freteCheckedAt != null &&
            d.valorProdutos != null &&
            d.freteValorRef != null &&
            d.valor != null &&
            Number(d.freteValorRef) === Number(d.valor);
          return {
            valorProdutos: ok ? Number(d.valorProdutos) : null,
            valorFrete: ok ? Number(d.valorFrete ?? 0) : null,
          };
        })(),
        // Comprovantes: quantos, soma e status vs total do pedido.
        comprovanteCount: recByDoc.get(d.id)?.count ?? 0,
        comprovanteSoma: recByDoc.get(d.id)?.soma ?? 0,
        comprovanteStatus: statusComprovante(d),
        // Dias entre a data do documento (orçamento/pedido) e a última mensagem
        // enviada ao cliente. null quando falta data ou nunca houve envio.
        diasOrcamentoUltimaMsg:
          d.contact && d.data && lastSentByContact.get(d.contact.id)
            ? Math.round(
                (lastSentByContact.get(d.contact.id)!.getTime() -
                  new Date(d.data).getTime()) /
                  86_400_000,
              )
            : null,
        // Lead vinculado do CRM (null quando não casou).
        lead: d.contact
          ? {
              id: d.contact.id,
              name: d.contact.name,
              phone: d.contact.phone,
              conversationId: convByContact.get(d.contact.id) ?? null,
            }
          : null,
      })),
      pagination: {
        page: Math.max(page, 1),
        limit: take,
        total,
        totalPages: Math.max(1, Math.ceil(total / take)),
      },
    };
  }

  /**
   * "Ver conversa" / "Chamar" a partir de um pedido/orçamento do ERP.
   *
   * Resolve — sob demanda — a conversa do lead vinculado ao documento:
   *  1. Sem lead (contato) casado -> 400 (não há a quem chamar).
   *  2. Existe QUALQUER conversa do contato (aberta OU fechada, inclusive uma
   *     criada DEPOIS do vínculo) -> devolve a mais recente. É o "religar":
   *     a listagem materializa o link a cada carga; aqui garantimos no clique.
   *  3. Nenhuma conversa -> inicia uma nova no WhatsApp: escolhe o canal ativo
   *     (reaproveita o que o contato já usa; senão o único/1º), garante o
   *     ContactChannel pelo telefone e cria a conversa PENDING.
   *
   * Idempotente: nunca cria conversa duplicada — só cria quando não existe
   * nenhuma. Devolve o id pro front navegar pra /inbox?conversationId=...
   *
   * @returns { conversationId, created } — created=true quando abriu uma nova.
   */
  async resolveOrStartConversation(
    organizationId: string,
    docId: string,
  ): Promise<{ conversationId: string; created: boolean }> {
    const doc = await this.prisma.tinyDocument.findFirst({
      where: { id: docId, organizationId },
      include: { contact: { select: { id: true, name: true, phone: true } } },
    });
    if (!doc) throw new NotFoundException('Documento não encontrado');
    if (!doc.contact) {
      throw new BadRequestException(
        'Pedido sem lead vinculado — não há contato para iniciar conversa.',
      );
    }
    const contact = doc.contact;

    // (2) Reaproveita QUALQUER conversa existente do contato — cobre a conversa
    //     criada depois do vínculo. Mais recente primeiro.
    const existing = await this.prisma.conversation.findFirst({
      where: { organizationId, contactId: contact.id },
      orderBy: [{ lastMessageAt: 'desc' }, { updatedAt: 'desc' }],
      select: { id: true },
    });
    if (existing) {
      this.logger.log(
        `[tiny] doc=${docId} contato=${contact.id}: conversa ${existing.id} religada`,
      );
      return { conversationId: existing.id, created: false };
    }

    // (3) Nenhuma conversa -> inicia no WhatsApp.
    const phone = (contact.phone || '').replace(/\D/g, '');
    if (!phone) {
      throw new BadRequestException(
        'Contato sem telefone válido — não é possível iniciar a conversa.',
      );
    }
    const channelId = await this.pickWhatsappChannel(organizationId, contact.id);
    if (!channelId) {
      throw new BadRequestException(
        'Nenhum canal de WhatsApp ativo para iniciar a conversa.',
      );
    }

    // Garante o ContactChannel (chaveado pelo telefone; o LID chega quando o
    // cliente responder e o resolvedor unifica). Falha de unicidade não bloqueia
    // a conversa — só loga.
    const cc = await this.prisma.contactChannel.findFirst({
      where: { contactId: contact.id, channelId },
      select: { id: true },
    });
    if (!cc) {
      try {
        await this.prisma.contactChannel.create({
          data: {
            contactId: contact.id,
            channelId,
            externalId: phone,
            profileName: contact.name,
          },
        });
      } catch (err: any) {
        this.logger.warn(
          `[tiny] ContactChannel não criado (contato=${contact.id}, canal=${channelId}): ${err?.message ?? err}`,
        );
      }
    }

    const protocol = `${new Date()
      .toISOString()
      .slice(0, 10)
      .replace(/-/g, '')}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    const conv = await this.prisma.conversation.create({
      data: {
        organizationId,
        channelId,
        contactId: contact.id,
        status: ConversationStatus.PENDING,
        protocol,
        isGroup: false,
      },
      select: { id: true },
    });
    await this.prisma.conversationAuditLog.create({
      data: {
        conversationId: conv.id,
        action: 'CREATED',
        toValue: ConversationStatus.PENDING,
        metadata: { trigger: 'tiny_erp_start', tinyDocumentId: docId },
      },
    });
    this.logger.log(
      `[tiny] doc=${docId} contato=${contact.id}: nova conversa ${conv.id} no canal ${channelId}`,
    );
    return { conversationId: conv.id, created: true };
  }

  /**
   * Escolhe o canal de WhatsApp ativo pra iniciar a conversa do lead:
   * reaproveita o canal que o contato JÁ usa (se ativo); senão o único/1º ativo.
   * Retorna null quando a org não tem canal de WhatsApp ativo.
   */
  private async pickWhatsappChannel(
    organizationId: string,
    contactId: string,
  ): Promise<string | null> {
    const channels = await this.prisma.channel.findMany({
      where: {
        organizationId,
        isActive: true,
        deletedAt: null,
        type: {
          in: ['WHATSAPP_ZAPI', 'WHATSAPP_OFFICIAL', 'WHATSAPP_ZAPPFY'] as any,
        },
      },
      orderBy: { createdAt: 'asc' },
      select: { id: true },
    });
    if (channels.length === 0) return null;
    if (channels.length === 1) return channels[0].id;

    // Multi-canal: prioriza o canal que o contato já usa (thread existente).
    const ids = channels.map((c) => c.id);
    const used = await this.prisma.contactChannel.findFirst({
      where: { contactId, channelId: { in: ids } },
      select: { channelId: true },
    });
    return used?.channelId ?? channels[0].id;
  }

  /**
   * Itens de um documento (pedido/orçamento) — buscados SOB DEMANDA no Tiny
   * (o detalhe traz `itens`, a listagem não). Usado pela linha expansível.
   * Normaliza pro shape { descricao, sku, quantidade, valorUnitario, valorTotal }.
   */
  async getItems(organizationId: string, docId: string) {
    const doc = await this.prisma.tinyDocument.findFirst({
      where: { id: docId, organizationId },
      select: { kind: true, tinyId: true, integrationId: true },
    });
    if (!doc) throw new BadRequestException('Documento não encontrado');

    const detail =
      doc.kind === 'PEDIDO'
        ? await this.http.getPedido(doc.integrationId, doc.tinyId)
        : await this.http.getOrcamento(doc.integrationId, doc.tinyId);

    const itens: any[] = Array.isArray(detail?.itens) ? detail.itens : [];

    const totalProdutos = this.parseDecimal(detail?.valorTotalProdutos);
    const desconto = this.parseDecimal(detail?.valorDesconto);

    // Pagamento pode vir num objeto `pagamento` ou espalhado no detalhe / nas
    // parcelas. Loga as chaves uma vez pra confirmar o shape real nos logs.
    const pg = detail?.pagamento ?? {};
    const parcela0 = Array.isArray(pg?.parcelas) ? pg.parcelas[0] : undefined;
    if (pg && Object.keys(pg).length) {
      this.logger.debug(
        `tiny pagamento shape (doc ${docId}): ${JSON.stringify(Object.keys(pg))}` +
          (parcela0 ? ` parcela0=${JSON.stringify(Object.keys(parcela0))}` : ''),
      );
    }

    return {
      items: itens.map((it) => {
        const prod = it?.produto ?? {};
        const qtd = Number(it?.quantidade ?? 0);
        const unit = Number(it?.valorUnitario ?? it?.valor ?? 0);
        return {
          descricao: prod.descricao ?? it?.descricao ?? '(sem descrição)',
          sku: prod.sku ?? it?.codigo ?? null,
          quantidade: qtd,
          valorUnitario: unit,
          valorTotal: Number((qtd * unit).toFixed(2)),
          infoAdicional: it?.infoAdicional ?? null,
        };
      }),
      // Resumo financeiro do pedido (do detalhe). Nomes da v3; caem pra
      // alternativas quando o recurso é orçamento.
      resumo: {
        totalProdutos,
        desconto,
        // % de desconto: usa o nativo do Tiny quando houver; senão deriva
        // do valor sobre o total de produtos (ex.: 693,79 / 5.781,58 = 12%).
        descontoPercent: this.tinyDescontoPercent(detail, totalProdutos, desconto),
        frete: this.parseDecimal(detail?.valorFrete),
        outrasDespesas: this.parseDecimal(detail?.valorOutrasDespesas),
        total: this.parseDecimal(
          detail?.valorTotalPedido ?? detail?.valorTotal ?? detail?.valorTotalProdutos,
        ),
        condicaoPagamento:
          pg?.condicaoPagamento ?? detail?.condicaoPagamento ?? null,
        // Forma de recebimento / meio / conta bancária (defensivo em múltiplos
        // caminhos do payload; null quando ausente → UI esconde).
        formaRecebimento: this.pickStr(
          pg?.formaPagamento?.nome,
          pg?.formaPagamento,
          parcela0?.formaPagamento?.nome,
          parcela0?.formaPagamento,
          detail?.formaPagamento?.nome,
          detail?.formaPagamento,
        ),
        meioPagamento: this.pickStr(
          pg?.meioPagamento?.nome,
          pg?.meioPagamento,
          parcela0?.meioPagamento?.nome,
          parcela0?.meioPagamento,
          detail?.meioPagamento?.nome,
          detail?.meioPagamento,
        ),
        contaBancaria: this.pickStr(
          pg?.conta?.nome,
          pg?.contaBancaria?.nome,
          pg?.nomeConta,
          parcela0?.conta?.nome,
          parcela0?.contaBancaria?.nome,
          parcela0?.nomeConta,
          detail?.conta?.nome,
          detail?.contaBancaria?.nome,
        ),
      },
    };
  }

  /** Primeiro valor string não-vazio dentre os candidatos. */
  private pickStr(...candidates: any[]): string | null {
    for (const c of candidates) {
      if (typeof c === 'string' && c.trim()) return c.trim();
    }
    return null;
  }

  /** % de desconto do pedido: nativo do Tiny ou derivado (valor/total). */
  private tinyDescontoPercent(
    detail: any,
    totalProdutos: number | null,
    desconto: number | null,
  ): number | null {
    // Campos nativos possíveis (número ou string tipo "12" / "12,00%").
    const nativo =
      detail?.percentualDesconto ??
      detail?.descontoPercentual ??
      (typeof detail?.desconto === 'string' && detail.desconto.includes('%')
        ? detail.desconto
        : undefined);
    if (nativo != null) {
      const n = parseFloat(String(nativo).replace('%', '').replace(',', '.'));
      if (Number.isFinite(n) && n > 0) return Number(n.toFixed(2));
    }
    // Deriva do valor sobre o total de produtos.
    if (totalProdutos && totalProdutos > 0 && desconto && desconto > 0) {
      return Number(((desconto / totalProdutos) * 100).toFixed(2));
    }
    return null;
  }

  /** Documentos (pedidos + orçamentos) vinculados a um contato, mais recentes primeiro. */
  async listForContact(organizationId: string, contactId: string) {
    const docs = await this.prisma.tinyDocument.findMany({
      where: { organizationId, contactId },
      orderBy: [{ data: 'desc' }, { createdAt: 'desc' }],
      take: 100,
    });
    return {
      pedidos: docs.filter((d) => d.kind === 'PEDIDO'),
      orcamentos: docs.filter((d) => d.kind === 'ORCAMENTO'),
    };
  }
}

/** Mediana arredondada (minutos); null sem amostra. */
function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const a = [...xs].sort((x, y) => x - y);
  const m = Math.floor(a.length / 2);
  return Math.round(a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2);
}
