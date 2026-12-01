-- Várias contas do Tiny (uma por empresa/ERP) na mesma organização.

-- 1) Integração: deixa de ser 1 por org; ganha nome (label) e chave da conta.
DROP INDEX IF EXISTS "tiny_integrations_organization_id_key";
ALTER TABLE "tiny_integrations" ADD COLUMN IF NOT EXISTS "label" TEXT;
ALTER TABLE "tiny_integrations" ADD COLUMN IF NOT EXISTS "account_key" TEXT;
CREATE INDEX IF NOT EXISTS "idx_tinyinteg_org" ON "tiny_integrations"("organization_id");
UPDATE "tiny_integrations" SET "label" = COALESCE("account_name", 'Tiny') WHERE "label" IS NULL;

-- 2) Documento: de qual conta veio. Backfill = a integração existente da org.
ALTER TABLE "tiny_documents" ADD COLUMN IF NOT EXISTS "integration_id" TEXT;

UPDATE "tiny_documents" d
SET "integration_id" = (
  SELECT i."id" FROM "tiny_integrations" i
  WHERE i."organization_id" = d."organization_id"
  ORDER BY i."created_at" ASC
  LIMIT 1)
WHERE d."integration_id" IS NULL;

-- Org com documentos e sem integração (caso raro): cria uma integração "legado" revogada.
INSERT INTO "tiny_integrations" ("id", "organization_id", "status", "label", "created_at", "updated_at")
SELECT 'legacy_' || md5(x."organization_id"), x."organization_id", 'revoked', 'Tiny', now(), now()
FROM (SELECT DISTINCT "organization_id" FROM "tiny_documents" WHERE "integration_id" IS NULL) x
ON CONFLICT ("id") DO NOTHING;

UPDATE "tiny_documents" SET "integration_id" = 'legacy_' || md5("organization_id")
WHERE "integration_id" IS NULL;

ALTER TABLE "tiny_documents" ALTER COLUMN "integration_id" SET NOT NULL;
ALTER TABLE "tiny_documents"
  ADD CONSTRAINT "tiny_documents_integration_id_fkey"
  FOREIGN KEY ("integration_id") REFERENCES "tiny_integrations"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- 3) Unicidade por CONTA (o id do Tiny repete entre empresas).
DROP INDEX IF EXISTS "uq_tinydoc_org_kind_tinyid";
CREATE UNIQUE INDEX "uq_tinydoc_integ_kind_tinyid" ON "tiny_documents"("integration_id", "kind", "tiny_id");
CREATE INDEX IF NOT EXISTS "idx_tinydoc_org_integ" ON "tiny_documents"("organization_id", "integration_id");
