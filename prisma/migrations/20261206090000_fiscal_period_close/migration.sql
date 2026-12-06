-- Fechamento do período (mês do pedido): custos do mês + resultado; ao fechar,
-- guarda a foto dos números e trava alterações até o dono reabrir.
CREATE TABLE "fiscal_period_closes" (
  "id" TEXT NOT NULL,
  "organization_id" TEXT NOT NULL,
  "month" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'OPEN',
  "custos" JSONB NOT NULL DEFAULT '{}',
  "snapshot" JSONB,
  "closed_at" TIMESTAMP(3),
  "closed_by_id" TEXT,
  "reopened_at" TIMESTAMP(3),
  "reopened_by_id" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "fiscal_period_closes_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "uq_fiscal_period_org_month" ON "fiscal_period_closes"("organization_id", "month");
CREATE INDEX "idx_fiscal_period_org_status" ON "fiscal_period_closes"("organization_id", "status");
