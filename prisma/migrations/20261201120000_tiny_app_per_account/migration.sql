-- App OAuth próprio por conta do Tiny (apps do Tiny são privados por conta).
ALTER TABLE "tiny_integrations" ADD COLUMN IF NOT EXISTS "client_id" TEXT;
ALTER TABLE "tiny_integrations" ADD COLUMN IF NOT EXISTS "client_secret_enc" TEXT;
