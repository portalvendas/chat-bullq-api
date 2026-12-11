-- Gatilho de Salesbot por orçamento lançado (PROPOSAL): filtros + entradas únicas por orçamento.
ALTER TABLE "cadences" ADD COLUMN "trigger_config" JSONB NOT NULL DEFAULT '{}';

CREATE TABLE "cadence_enrollments" (
    "id" TEXT NOT NULL,
    "cadence_id" TEXT NOT NULL,
    "ref_key" TEXT NOT NULL,
    "conversation_id" TEXT,
    "status" TEXT NOT NULL,
    "reason" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "cadence_enrollments_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "uq_cadence_enrollment_ref" ON "cadence_enrollments"("cadence_id", "ref_key");
CREATE INDEX "idx_cadence_enrollment_time" ON "cadence_enrollments"("cadence_id", "created_at");
ALTER TABLE "cadence_enrollments" ADD CONSTRAINT "cadence_enrollments_cadence_id_fkey" FOREIGN KEY ("cadence_id") REFERENCES "cadences"("id") ON DELETE CASCADE ON UPDATE CASCADE;
