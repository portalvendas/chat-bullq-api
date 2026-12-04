import { Injectable } from '@nestjs/common';
import { Prisma, NotificationType } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';

@Injectable()
export class NotificationsRepository {
  constructor(private readonly prisma: PrismaService) {}

  async create(data: Prisma.NotificationUncheckedCreateInput) {
    return this.prisma.notification.create({ data });
  }

  async findByUser(userId: string, orgId: string, skip: number, take: number) {
    const [notifications, total] = await this.prisma.$transaction([
      this.prisma.notification.findMany({
        where: { recipientId: userId, organizationId: orgId },
        orderBy: { createdAt: 'desc' },
        skip,
        take,
      }),
      this.prisma.notification.count({
        where: { recipientId: userId, organizationId: orgId },
      }),
    ]);
    return { notifications, total };
  }

  /** Tipos que pedem AÇÃO — ficam fixos no topo do sino enquanto não lidos. */
  static readonly ACTIONABLE: NotificationType[] = [
    'LEAD_WAITING',
    'LEAD_CALLBACK',
    'SLA_BREACH',
    'SLA_WARNING',
    'CARD_INACTIVE',
    'MENTION',
    'AI_TOOL_FAILURE',
  ] as NotificationType[];

  async findUnreadActionable(userId: string, orgId: string, take: number) {
    return this.prisma.notification.findMany({
      where: {
        recipientId: userId,
        organizationId: orgId,
        isRead: false,
        type: { in: NotificationsRepository.ACTIONABLE },
      },
      orderBy: { createdAt: 'desc' },
      take,
    });
  }

  async countUnread(userId: string, orgId: string) {
    return this.prisma.notification.count({
      where: { recipientId: userId, organizationId: orgId, isRead: false },
    });
  }

  async markRead(id: string) {
    return this.prisma.notification.update({
      where: { id },
      data: { isRead: true, readAt: new Date() },
    });
  }

  /**
   * Avisos que só saem quando RESOLVIDOS (o job de lead sem contato os marca
   * como lidos ao detectar o contato/vínculo/fechamento) — "Marcar todas" não
   * os toca.
   */
  static readonly STICKY_KINDS = ['lead_no_contact', 'card_no_contact', 'lead_callback'];

  async markAllRead(userId: string, orgId: string) {
    const count = await this.prisma.$executeRaw`
      UPDATE notifications SET is_read = true, read_at = now()
      WHERE recipient_id = ${userId} AND organization_id = ${orgId} AND is_read = false
        AND COALESCE(data->>'kind', '') <> ALL(${NotificationsRepository.STICKY_KINDS})`;
    return { count };
  }
}
