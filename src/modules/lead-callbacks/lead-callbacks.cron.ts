import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import type { Job, Queue } from 'bullmq';
import { LeadCallbacksService } from './lead-callbacks.service';

export const LEAD_CALLBACKS_QUEUE = 'lead-callbacks';
const SCAN_JOB = 'scan-callbacks';
const REPEAT_PATTERN = '* * * * *'; // a cada minuto: o aviso sai no minuto agendado
const REPEAT_JOB_ID = 'lead-callbacks-scan-cron';

/** Registra a varredura das rechamadas (BullMQ repeatable, padrão do projeto). */
@Injectable()
export class LeadCallbacksCron implements OnModuleInit {
  private readonly logger = new Logger(LeadCallbacksCron.name);

  constructor(@InjectQueue(LEAD_CALLBACKS_QUEUE) private readonly queue: Queue) {}

  async onModuleInit(): Promise<void> {
    try {
      for (const r of await this.queue.getRepeatableJobs()) {
        if ((r.name === SCAN_JOB || r.id === REPEAT_JOB_ID) && r.pattern !== REPEAT_PATTERN) {
          await this.queue.removeRepeatableByKey(r.key);
        }
      }
      await this.queue.add(
        SCAN_JOB,
        {},
        { repeat: { pattern: REPEAT_PATTERN }, jobId: REPEAT_JOB_ID, removeOnComplete: 10, removeOnFail: 10 },
      );
    } catch (err: any) {
      this.logger.error(`Falha ao registrar varredura de rechamadas: ${err?.message ?? err}`);
    }
  }
}

@Processor(LEAD_CALLBACKS_QUEUE, { concurrency: 1 })
export class LeadCallbacksProcessor extends WorkerHost {
  constructor(private readonly service: LeadCallbacksService) {
    super();
  }

  async process(job: Job): Promise<void> {
    if (job.name !== SCAN_JOB) return;
    await this.service.run();
  }
}
