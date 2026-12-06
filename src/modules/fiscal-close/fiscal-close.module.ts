import { Module } from '@nestjs/common';
import { TinyModule } from '../tiny-erp/tiny.module';
import { CommissionsModule } from '../commissions/commissions.module';
import { FiscalCloseController } from './fiscal-close.controller';
import { FiscalCloseService } from './fiscal-close.service';
import { FiscalPeriodService } from './fiscal-period.service';
import { PeriodLockService } from './period-lock.service';

/** Fechamento de faturas: XML de NF-e do fornecedor × pedidos do CRM + fechamento do período. */
@Module({
  imports: [TinyModule, CommissionsModule],
  controllers: [FiscalCloseController],
  providers: [FiscalCloseService, FiscalPeriodService, PeriodLockService],
})
export class FiscalCloseModule {}
