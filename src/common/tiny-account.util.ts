import type { PrismaClient } from '@prisma/client';

/**
 * Várias contas do Tiny (empresas) na mesma organização: o NÚMERO do pedido/
 * orçamento pode repetir entre elas (as duas têm o pedido 1965). Ids externos
 * montados a partir do número — event_id da Meta (KORTIA-PED-1965) e order id
 * da conversão offline do Google (PED-1965) — colidiriam e a plataforma
 * descartaria a venda da segunda empresa como "duplicada".
 *
 * Regra: a conta PRINCIPAL (a mais antiga da org) mantém o formato de sempre
 * (sem quebrar a deduplicação com o Pixel do site nem reenviar nada); as
 * demais ganham uma marca curta da conta antes do número.
 *   accountNumberTag("cmx…a1b2c3", "cmx…principal") → "A1B2C3-"
 *   accountNumberTag("cmx…principal", "cmx…principal") → ""
 */
export function accountNumberTag(integrationId: string | null | undefined, primaryId: string | null): string {
  if (!integrationId || !primaryId || integrationId === primaryId) return '';
  return `${integrationId.slice(-6).toUpperCase()}-`;
}

const primaryCache = new Map<string, { at: number; id: string | null }>();

/** Id da conta principal (mais antiga) do Tiny da org. Cache de 10 min. */
export async function primaryTinyIntegrationId(
  prisma: Pick<PrismaClient, 'tinyIntegration'>,
  organizationId: string,
): Promise<string | null> {
  const hit = primaryCache.get(organizationId);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.id;
  const first = await prisma.tinyIntegration.findFirst({
    where: { organizationId },
    orderBy: { createdAt: 'asc' },
    select: { id: true },
  });
  const id = first?.id ?? null;
  primaryCache.set(organizationId, { at: Date.now(), id });
  return id;
}
