/**
 * Gatilho de Salesbot "ORÇAMENTO LANÇADO" (triggerType = 'PROPOSAL').
 *
 * Em vez da etapa do funil, o bot entra pelas propostas que existem de fato no
 * CRM (orçamentos do Tiny ligados ao lead). Cada ORÇAMENTO entra no bot uma
 * única vez (cadence_enrollments: cadenceId + tinyDocumentId), quando:
 *   - foi lançado há entre `minDays` e `maxDays` dias;
 *   - não está cancelado/aprovado/reprovado (mesma lista da recuperação por IA);
 *   - (excludePedido) o cliente não fechou pedido depois dele;
 *   - (noReplyDays) o cliente não escreveu nos últimos N dias;
 *   - (minValue) vale pelo menos X;
 *   - (pipelineId/stageId) o lead tem card nesse funil/etapa — opcional.
 * Config em cadences.trigger_config.
 *
 * Ex.: { minDays: 2, maxDays: 30, noReplyDays: 2, excludePedido: true, minValue: 500 }
 *   → orçamentos de 2 a 30 dias atrás, ≥ R$ 500, sem pedido depois e cliente
 *     calado há 2+ dias.
 */
export interface ProposalTriggerConfig {
  minDays: number;
  maxDays: number;
  noReplyDays: number;
  excludePedido: boolean;
  minValue: number | null;
  pipelineId: string | null;
  stageId: string | null;
}

export const DEFAULT_PROPOSAL_TRIGGER: ProposalTriggerConfig = {
  minDays: 2,
  maxDays: 30,
  noReplyDays: 2,
  excludePedido: true,
  minValue: null,
  pipelineId: null,
  stageId: null,
};

/** Orçamentos por varredura e por bot (protege a fila na primeira ligada). */
export const PROPOSAL_SCAN_LIMIT = 30;

const int = (v: unknown, d: number) => {
  if (v == null || v === '') return d;
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : NaN;
};
const id = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** Normaliza/valida. Lança Error com mensagem para o usuário. */
export function sanitizeProposalTrigger(raw: any): ProposalTriggerConfig {
  const minDays = int(raw?.minDays, DEFAULT_PROPOSAL_TRIGGER.minDays);
  const maxDays = int(raw?.maxDays, DEFAULT_PROPOSAL_TRIGGER.maxDays);
  const noReplyDays = int(raw?.noReplyDays, DEFAULT_PROPOSAL_TRIGGER.noReplyDays);
  if (!(minDays >= 0 && minDays <= 365)) throw new Error('"Lançado há pelo menos" deve ser de 0 a 365 dias');
  if (!(maxDays >= 1 && maxDays <= 365)) throw new Error('"Até" deve ser de 1 a 365 dias');
  if (maxDays < minDays) throw new Error('O limite de dias precisa ser maior que o mínimo');
  if (!(noReplyDays >= 0 && noReplyDays <= 365)) throw new Error('"Sem resposta há" deve ser de 0 a 365 dias');
  const mv = raw?.minValue == null || raw?.minValue === '' ? null : Number(raw.minValue);
  if (mv != null && !(Number.isFinite(mv) && mv >= 0)) throw new Error('Valor mínimo inválido');
  return {
    minDays,
    maxDays,
    noReplyDays,
    excludePedido: raw?.excludePedido !== false,
    minValue: mv ? Math.round(mv * 100) / 100 : null,
    pipelineId: id(raw?.pipelineId),
    stageId: id(raw?.stageId),
  };
}

/** Lê a config salva (tolerante). */
export function readProposalTrigger(raw: unknown): ProposalTriggerConfig {
  try {
    return sanitizeProposalTrigger(raw ?? {});
  } catch {
    return { ...DEFAULT_PROPOSAL_TRIGGER };
  }
}

/** Janela de datas do orçamento: [agora − maxDays, agora − minDays]. */
export function proposalWindow(now: Date, cfg: ProposalTriggerConfig): { from: Date; to: Date } {
  const DAY = 86_400_000;
  return { from: new Date(now.getTime() - cfg.maxDays * DAY), to: new Date(now.getTime() - cfg.minDays * DAY) };
}

/** Situação que não deve ser recuperada? (case-insensitive; vazio = normal no Tiny). */
export function situacaoExcluida(situacao: string | null | undefined, excluidas: readonly string[]): boolean {
  const s = String(situacao ?? '').trim().toLowerCase();
  return !!s && excluidas.some((x) => x.toLowerCase() === s);
}

/** Texto curto do gatilho para a lista de Salesbots. */
export function describeProposalTrigger(cfg: ProposalTriggerConfig): string {
  const partes = [`orçamento de ${cfg.minDays} a ${cfg.maxDays} dias`];
  if (cfg.noReplyDays) partes.push(`sem resposta há ${cfg.noReplyDays}d`);
  if (cfg.excludePedido) partes.push('sem pedido');
  if (cfg.minValue) partes.push(`≥ R$ ${cfg.minValue.toLocaleString('pt-BR')}`);
  return partes.join(' · ');
}
