import { Module } from '@nestjs/common';
import { TinyModule } from '../tiny-erp/tiny.module';
import { FiscalCloseController } from './fiscal-close.controller';
import { FiscalCloseService } from './fiscal-close.service';

/** Fechamento de faturas: XML de NF-e do fornecedor × pedidos do CRM. */
@Module({
  imports: [TinyModule],
  controllers: [FiscalCloseController],
  providers: [FiscalCloseService],
})
export class FiscalCloseModule {}
