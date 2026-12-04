-- Rechamadas agendadas de leads (aviso ao vendedor na hora + admin se atrasar).
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'LEAD_CALLBACK';

CREATE TABLE "lead_callbacks" (
  "id" TEXT NOT NULL,
  "organization_id" TEXT NOT NULL,
  "contact_id" TEXT,
  "conversation_id" TEXT,
  "card_id" TEXT,
  "assigned_to_id" TEXT,
  "created_by_id" TEXT,
  "scheduled_at" TIMESTAMP(3) NOT NULL,
  "note" TEXT,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "notified_at" TIMESTAMP(3),
  "admin_notified_at" TIMESTAMP(3),
  "done_at" TIMESTAMP(3),
  "done_by_id" TEXT,
  "done_how" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "lead_callbacks_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "idx_callback_org_status_time" ON "lead_callbacks"("organization_id", "status", "scheduled_at");
CREATE INDEX "idx_callback_user_status_time" ON "lead_callbacks"("assigned_to_id", "status", "scheduled_at");
CREATE INDEX "idx_callback_conv" ON "lead_callbacks"("conversation_id");
CREATE INDEX "idx_callback_card" ON "lead_callbacks"("card_id");
ALTER TABLE "lead_callbacks" ADD CONSTRAINT "lead_callbacks_contact_id_fkey" FOREIGN KEY ("contact_id") REFERENCES "contacts"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "lead_callbacks" ADD CONSTRAINT "lead_callbacks_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "conversations"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "lead_callbacks" ADD CONSTRAINT "lead_callbacks_card_id_fkey" FOREIGN KEY ("card_id") REFERENCES "cards"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "lead_callbacks" ADD CONSTRAINT "lead_callbacks_assigned_to_id_fkey" FOREIGN KEY ("assigned_to_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
