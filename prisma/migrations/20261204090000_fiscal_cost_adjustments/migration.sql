-- Abatimentos de custo concedidos pela fábrica para um pedido (ex.: nota com
-- produto diferente; a diferença é descontada em faturas futuras). Reduzem o
-- custo do pedido (margem) e, quando marcados como abatidos num mês, reduzem
-- o valor a pagar da fatura daquele mês.
CREATE TABLE "fiscal_cost_adjustments" (
  "id" TEXT NOT NULL,
  "organization_id" TEXT NOT NULL,
  "tiny_document_id" TEXT NOT NULL,
  "valor" DECIMAL(14,2) NOT NULL,
  "motivo" TEXT NOT NULL,
  "abatido_mes" TEXT,
  "created_by_id" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "fiscal_cost_adjustments_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "idx_fiscal_adj_org" ON "fiscal_cost_adjustments"("organization_id");
CREATE INDEX "idx_fiscal_adj_doc" ON "fiscal_cost_adjustments"("tiny_document_id");
CREATE INDEX "idx_fiscal_adj_org_mes" ON "fiscal_cost_adjustments"("organization_id", "abatido_mes");
ALTER TABLE "fiscal_cost_adjustments" ADD CONSTRAINT "fiscal_cost_adjustments_tiny_document_id_fkey"
  FOREIGN KEY ("tiny_document_id") REFERENCES "tiny_documents"("id") ON DELETE CASCADE ON UPDATE CASCADE;
