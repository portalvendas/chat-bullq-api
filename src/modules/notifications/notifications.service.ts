import { Injectable, Logger } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { NotificationType } from '@prisma/client';
import { NotificationsRepository } from './notifications.repository';
import { PrismaService } from '../../database/prisma.service';
import { LeadScopeService } from '../lead-distribution/lead-scope.service';

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  constructor(
    private readonly repository: NotificationsRepository,
    private readonly prisma: PrismaService,
    @InjectQueue('notifications') private readonly notifQueue: Queue,
    private readonly leadScope: LeadScopeService,
  ) {}

  /**
   * Notificação sobre um LEAD/conversa que já tem vendedora: as OUTRAS
   * vendedoras não recebem (cada uma só vê os próprios leads). Gestores e a
   * dona continuam recebendo. Sem conversa/dono → não filtra.
   */
  private async dropOtherSellers(
    organizationId: string,
    recipients: string[],
    data?: Record<string, any>,
  ): Promise<string[]> {
    const conversationId = data?.conversationId as string | undefined;
    if (!conversationId) return recipients;
    try {
      const conv = await this.prisma.conversation.findFirst({
        where: { id: conversationId, organizationId },
        select: { assignedToId: true },
      });
      const owner = conv?.assignedToId;
      if (!owner) return recipients;
      const sellers = await this.leadScope.sellerIds(organizationId);
      return recipients.filter((id) => id === owner || !sellers.has(id));
    } catch (err: any) {
      this.logger.warn(`dropOtherSellers falhou: ${err?.message ?? err}`);
      return recipients;
    }
  }

  /**
   * Cria e entrega uma notificação.
   *
   * `collapseKey` (opcional) = "só a última vale": apaga as notificações
   * anteriores do MESMO destinatário com a mesma chave antes de criar a nova.
   * Usado em mensagens de cliente (1 por conversa = a última mensagem) e nos
   * alertas de lead sem contato (o degrau 2h substitui o de 1h).
   * O evento realtime leva `replaces` (ids removidos) e `replacedUnread`, para
   * o sino trocar o item sem inflar o contador, e `silent` quando a anterior
   * foi há menos de 90 s (rajada: não toca beep/toast de novo).
   *
   * Ex.: collapseKey "msg:<conversationId>" → o sino mostra só
   *      "Maisa Coelho: 16 mm de profundidade" (a última), não as 4 mensagens.
   */
  async notify(params: {
    recipientId: string;
    organizationId: string;
    type: NotificationType;
    title: string;
    body: string;
    data?: Record<string, any>;
    collapseKey?: string;
  }) {
    const data = { ...(params.data || {}), ...(params.collapseKey ? { collapseKey: params.collapseKey } : {}) };
    let replaces: string[] = [];
    let replacedUnread = 0;
    let silent = false;
    if (params.collapseKey) {
      try {
        const prev = await this.prisma.notification.findMany({
          where: {
            recipientId: params.recipientId,
            organizationId: params.organizationId,
            data: { path: ['collapseKey'], equals: params.collapseKey },
          },
          select: { id: true, isRead: true, createdAt: true },
        });
        if (prev.length) {
          replaces = prev.map((n) => n.id);
          replacedUnread = prev.filter((n) => !n.isRead).length;
          const newest = Math.max(...prev.map((n) => n.createdAt.getTime()));
          silent = replacedUnread > 0 && Date.now() - newest < 90_000;
          await this.prisma.notification.deleteMany({ where: { id: { in: replaces } } });
        }
      } catch (err: any) {
        // Falha no colapso não pode impedir o aviso: segue criando a nova.
        this.logger.warn(`collapse de notificação falhou (${params.collapseKey}): ${err?.message ?? err}`);
      }
    }

    const notification = await this.repository.create({
      recipientId: params.recipientId,
      organizationId: params.organizationId,
      type: params.type,
      title: params.title,
      body: params.body,
      data,
    });

    await this.notifQueue.add('deliver', {
      notificationId: notification.id,
      recipientId: params.recipientId,
      organizationId: params.organizationId,
      type: params.type,
      title: params.title,
      body: params.body,
      data,
      replaces,
      replacedUnread,
      silent,
    });

    return notification;
  }

  async notifyOrgAgents(params: {
    organizationId: string;
    excludeUserId?: string;
    type: NotificationType;
    title: string;
    body: string;
    data?: Record<string, any>;
  }) {
    const members = await this.prisma.userOrganization.findMany({
      where: { organizationId: params.organizationId },
      select: { userId: true },
    });

    const recipients = await this.dropOtherSellers(
      params.organizationId,
      members.map((m) => m.userId).filter((id) => id !== params.excludeUserId),
      params.data,
    );

    for (const recipientId of recipients) {
      await this.notify({
        recipientId,
        organizationId: params.organizationId,
        type: params.type,
        title: params.title,
        body: params.body,
        data: params.data,
      });
    }
  }

  /**
   * Notifica o RESPONSÁVEL (assignedTo) + os GESTORES (OWNER/ADMIN) da org.
   * Dedupe automático (se o responsável é gestor, recebe uma vez) e exclui o
   * ator que gerou o evento (excludeUserId), pra ele não se auto-notificar.
   */
  async notifyManagersAndUser(params: {
    organizationId: string;
    responsibleUserId?: string | null;
    excludeUserId?: string | null;
    type: NotificationType;
    title: string;
    body: string;
    data?: Record<string, any>;
    collapseKey?: string;
  }) {
    const managers = await this.prisma.userOrganization.findMany({
      where: {
        organizationId: params.organizationId,
        role: { in: ['OWNER', 'ADMIN'] },
      },
      select: { userId: true },
    });

    const recipients = new Set<string>(managers.map((m) => m.userId));
    if (params.responsibleUserId) recipients.add(params.responsibleUserId);
    if (params.excludeUserId) recipients.delete(params.excludeUserId);
    const allowed = await this.dropOtherSellers(params.organizationId, [...recipients], params.data);

    for (const recipientId of allowed) {
      await this.notify({
        recipientId,
        organizationId: params.organizationId,
        type: params.type,
        title: params.title,
        body: params.body,
        data: params.data,
        collapseKey: params.collapseKey,
      });
    }
    return { delivered: allowed.length };
  }

  async findByUser(userId: string, orgId: string, page: number, limit: number) {
    const skip = (page - 1) * limit;
    const { notifications: recent, total } = await this.repository.findByUser(userId, orgId, skip, limit);
    const unreadCount = await this.repository.countUnread(userId, orgId);
    // PRIORIDADE: na 1ª página, os alertas "a resolver" não lidos vêm sempre
    // (até 50), mesmo que uma rajada de mensagens os empurre para fora das
    // últimas `limit`. O sino os mostra fixos no topo.
    let notifications = recent;
    if (page === 1) {
      const pinned = await this.repository.findUnreadActionable(userId, orgId, 50);
      const seen = new Set(pinned.map((n) => n.id));
      notifications = [...pinned, ...recent.filter((n) => !seen.has(n.id))];
    }
    return {
      notifications,
      unreadCount,
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  async markRead(id: string) {
    return this.repository.markRead(id);
  }

  async markAllRead(userId: string, orgId: string) {
    return this.repository.markAllRead(userId, orgId);
  }

  async getUnreadCount(userId: string, orgId: string) {
    return this.repository.countUnread(userId, orgId);
  }
}
