import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { RealtimeGateway } from '../realtime/realtime.gateway';

@Processor('notifications', { concurrency: 10 })
export class NotificationProcessor extends WorkerHost {
  private readonly logger = new Logger(NotificationProcessor.name);

  constructor(private readonly realtimeGateway: RealtimeGateway) {
    super();
  }

  async process(job: Job): Promise<any> {
    const { notificationId, recipientId, type, title, body, data, replaces, replacedUnread, silent } = job.data;

    this.realtimeGateway.emitToUser(recipientId, 'notification:new', {
      id: notificationId,
      recipientId,
      type,
      title,
      body,
      data,
      // Colapso ("só a última vale"): o sino remove estes ids e não soma no contador.
      replaces: replaces ?? [],
      replacedUnread: replacedUnread ?? 0,
      silent: !!silent,
      createdAt: new Date().toISOString(),
    });

    this.logger.log(`Notification delivered via WS: ${notificationId} to user:${recipientId}`);

    return { delivered: true, channels: ['in-app'] };
  }
}
