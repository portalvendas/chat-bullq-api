import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { NotificationsModule } from '../notifications/notifications.module';
import { LeadWaitingService } from './lead-waiting.service';
import { LeadNoContactService } from './lead-no-contact.service';
import { LEAD_WAITING_QUEUE, LeadWaitingCron, LeadWaitingProcessor } from './lead-waiting.cron';

/** Alerta o vendedor quando um lead fica esperando resposta humana ou sem 1º contato (1h/2h/3h). */
@Module({
  imports: [NotificationsModule, BullModule.registerQueue({ name: LEAD_WAITING_QUEUE })],
  providers: [LeadWaitingService, LeadNoContactService, LeadWaitingCron, LeadWaitingProcessor],
  exports: [LeadWaitingService, LeadNoContactService],
})
export class LeadWaitingModule {}
