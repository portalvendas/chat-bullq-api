import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { NotificationsModule } from '../notifications/notifications.module';
import { LeadCallbacksController } from './lead-callbacks.controller';
import { LeadCallbacksService } from './lead-callbacks.service';
import { LEAD_CALLBACKS_QUEUE, LeadCallbacksCron, LeadCallbacksProcessor } from './lead-callbacks.cron';

/** Rechamadas de lead: agenda + aviso na hora (sino fixo + push) + gestor se atrasar. */
@Module({
  imports: [NotificationsModule, BullModule.registerQueue({ name: LEAD_CALLBACKS_QUEUE })],
  controllers: [LeadCallbacksController],
  providers: [LeadCallbacksService, LeadCallbacksCron, LeadCallbacksProcessor],
  exports: [LeadCallbacksService],
})
export class LeadCallbacksModule {}
