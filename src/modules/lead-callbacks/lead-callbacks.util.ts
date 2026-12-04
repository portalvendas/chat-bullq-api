/**
 * Regras puras das rechamadas (testáveis sem banco).
 */

export type CallbackStatus = 'PENDING' | 'DONE' | 'CANCELED';
export const LATE_ADMIN_MINUTES = 60;
/** Mensagem do vendedor a partir de X min antes do horário conclui a rechamada sozinha. */
export const AUTO_DONE_WINDOW_MINUTES = 10;

/**
 * Valida a data/hora agendada: aceita até 5 min no passado (relógio do
 * navegador) e no máximo 1 ano à frente.
 * Ex.: parseScheduledAt('2026-12-05T14:30:00-03:00', now) → Date
 */
export function parseScheduledAt(v: unknown, now = new Date()): Date {
  const d = new Date(String(v ?? ''));
  if (isNaN(d.getTime())) throw new Error('Informe a data e a hora da rechamada');
  if (d.getTime() < now.getTime() - 5 * 60_000) throw new Error('A rechamada precisa ser no futuro');
  if (d.getTime() > now.getTime() + 366 * 86_400_000) throw new Error('Agende no máximo 1 ano à frente');
  return d;
}

/** Situação para a tela: atrasada (passou do horário), hoje, ou próxima. */
export function callbackBucket(scheduledAt: Date, now: Date, tz = 'America/Sao_Paulo'): 'atrasada' | 'hoje' | 'proxima' {
  if (scheduledAt.getTime() <= now.getTime()) return 'atrasada';
  const day = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: tz });
  return day(scheduledAt) === day(now) ? 'hoje' : 'proxima';
}

/** "hoje 14:30" / "amanhã 09:00" / "05/12 14:30" no fuso da empresa. */
export function quando(d: Date, now: Date, tz = 'America/Sao_Paulo'): string {
  const hora = d.toLocaleTimeString('pt-BR', { timeZone: tz, hour: '2-digit', minute: '2-digit' });
  const day = (x: Date) => x.toLocaleDateString('en-CA', { timeZone: tz });
  const amanha = new Date(now.getTime() + 86_400_000);
  if (day(d) === day(now)) return `hoje ${hora}`;
  if (day(d) === day(amanha)) return `amanhã ${hora}`;
  return `${d.toLocaleDateString('pt-BR', { timeZone: tz, day: '2-digit', month: '2-digit' })} ${hora}`;
}

/** Link que abre o lead: conversa (Inbox) ou card no funil. */
export function callbackUrl(c: { conversationId: string | null; cardId: string | null; pipelineId: string | null }): string {
  if (c.conversationId) return `/inbox?conversationId=${c.conversationId}`;
  if (c.cardId && c.pipelineId) return `/pipelines/${c.pipelineId}?card=${encodeURIComponent(c.cardId)}`;
  return '/inbox';
}
