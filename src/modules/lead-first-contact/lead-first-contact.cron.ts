import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import type { Job, Queue } from 'bullmq';
import { LeadFirstContactService } from './lead-first-contact.service';

export const LEAD_FIRST_CONTACT_QUEUE = 'lead-first-contact';
const SCAN_JOB = 'scan-first-contact';
const REPEAT_PATTERN = '* * * * *'; // a cada minuto: carência de 10 min sai em ~10–11 min
const REPEAT_JOB_ID = 'lead-first-contact-scan-cron';

/** Registra a varredura do 1º contato automático (BullMQ repeatable, padrão do projeto). */
@Injectable()
export class LeadFirstContactCron implements OnModuleInit {
  private readonly logger = new Logger(LeadFirstContactCron.name);

  constructor(@InjectQueue(LEAD_FIRST_CONTACT_QUEUE) private readonly queue: Queue) {}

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
      this.logger.error(`Falha ao registrar varredura do 1º contato: ${err?.message ?? err}`);
    }
  }
}

@Processor(LEAD_FIRST_CONTACT_QUEUE, { concurrency: 1 })
export class LeadFirstContactProcessor extends WorkerHost {
  constructor(private readonly service: LeadFirstContactService) {
    super();
  }

  async process(job: Job): Promise<void> {
    if (job.name !== SCAN_JOB) return;
    await this.service.run();
  }
}
