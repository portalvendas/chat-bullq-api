import { Module } from '@nestjs/common';
import { FiscalCloseController } from './fiscal-close.controller';
import { FiscalCloseService } from './fiscal-close.service';

/** Fechamento de faturas: XML de NF-e do fornecedor × pedidos do CRM. */
@Module({
  controllers: [FiscalCloseController],
  providers: [FiscalCloseService],
})
export class FiscalCloseModule {}
