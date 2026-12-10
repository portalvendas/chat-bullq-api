import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { NotificationsModule } from '../notifications/notifications.module';
import { PipelinesModule } from '../pipelines/pipelines.module';
import { LeadFirstContactController } from './lead-first-contact.controller';
import { LeadFirstContactService } from './lead-first-contact.service';
import { LEAD_FIRST_CONTACT_QUEUE, LeadFirstContactCron, LeadFirstContactProcessor } from './lead-first-contact.cron';

/** 1º contato automático de leads de formulário pelo WhatsApp Oficial (modelo aprovado). */
@Module({
  imports: [
    NotificationsModule,
    PipelinesModule,
    BullModule.registerQueue({ name: LEAD_FIRST_CONTACT_QUEUE }, { name: 'outbound-messages' }),
  ],
  controllers: [LeadFirstContactController],
  providers: [LeadFirstContactService, LeadFirstContactCron, LeadFirstContactProcessor],
})
export class LeadFirstContactModule {}
