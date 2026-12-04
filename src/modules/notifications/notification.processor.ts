import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { PushService } from './push.service';

@Processor('notifications', { concurrency: 10 })
export class NotificationProcessor extends WorkerHost {
  private readonly logger = new Logger(NotificationProcessor.name);

  constructor(
    private readonly realtimeGateway: RealtimeGateway,
    private readonly push: PushService,
  ) {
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

    // Push do navegador/celular (aba fechada) — só para avisos marcados com
    // data.push (ex.: rechamada na hora). Nunca falha a entrega no sino.
    let pushed = 0;
    if (data?.push && !silent) {
      pushed = await this.push
        .sendToUser(recipientId, {
          title,
          body,
          url: typeof data.url === 'string' ? data.url : undefined,
          tag: typeof data.collapseKey === 'string' ? data.collapseKey : notificationId,
        })
        .catch(() => 0);
    }

    return { delivered: true, channels: pushed ? ['in-app', 'push'] : ['in-app'] };
  }
}
