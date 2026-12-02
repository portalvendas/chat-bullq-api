-- Fechamento de faturas: notas do fornecedor (XML) × pedidos do CRM.
CREATE TABLE "fiscal_invoices" (
  "id" TEXT NOT NULL,
  "organization_id" TEXT NOT NULL,
  "chave" TEXT NOT NULL,
  "numero" TEXT,
  "serie" TEXT,
  "emissao" TIMESTAMP(3),
  "emitente_cnpj" TEXT,
  "emitente_nome" TEXT,
  "destinatario_doc" TEXT,
  "destinatario_nome" TEXT,
  "valor_total" DECIMAL(14,2),
  "valor_produtos" DECIMAL(14,2),
  "valor_frete" DECIMAL(14,2),
  "status_sefaz" TEXT,
  "observacao" TEXT,
  "refs" JSONB NOT NULL DEFAULT '[]',
  "itens" JSONB NOT NULL DEFAULT '[]',
  "status" TEXT NOT NULL DEFAULT 'sem_vinculo',
  "alerta" TEXT,
  "nota" TEXT,
  "tiny_document_id" TEXT,
  "matched_by" TEXT,
  "validated_by_id" TEXT,
  "validated_at" TIMESTAMP(3),
  "file_name" TEXT,
  "xml" TEXT NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "fiscal_invoices_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "uq_fiscal_invoice_org_chave" ON "fiscal_invoices"("organization_id", "chave");
CREATE INDEX "idx_fiscal_invoice_org_status" ON "fiscal_invoices"("organization_id", "status");
CREATE INDEX "idx_fiscal_invoice_org_emissao" ON "fiscal_invoices"("organization_id", "emissao");
CREATE INDEX "idx_fiscal_invoice_doc" ON "fiscal_invoices"("tiny_document_id");
ALTER TABLE "fiscal_invoices" ADD CONSTRAINT "fiscal_invoices_tiny_document_id_fkey"
  FOREIGN KEY ("tiny_document_id") REFERENCES "tiny_documents"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "fiscal_order_reviews" (
  "id" TEXT NOT NULL,
  "organization_id" TEXT NOT NULL,
  "tiny_document_id" TEXT NOT NULL,
  "no_invoice_needed" BOOLEAN NOT NULL DEFAULT false,
  "nota" TEXT,
  "reviewed_by_id" TEXT,
  "reviewed_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "fiscal_order_reviews_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "fiscal_order_reviews_tiny_document_id_key" ON "fiscal_order_reviews"("tiny_document_id");
CREATE INDEX "idx_fiscal_review_org" ON "fiscal_order_reviews"("organization_id");
ALTER TABLE "fiscal_order_reviews" ADD CONSTRAINT "fiscal_order_reviews_tiny_document_id_fkey"
  FOREIGN KEY ("tiny_document_id") REFERENCES "tiny_documents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "fiscal_close_configs" (
  "organization_id" TEXT NOT NULL,
  "start_date" TIMESTAMP(3) NOT NULL,
  "stale_days" INTEGER NOT NULL DEFAULT 20,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "fiscal_close_configs_pkey" PRIMARY KEY ("organization_id")
);
