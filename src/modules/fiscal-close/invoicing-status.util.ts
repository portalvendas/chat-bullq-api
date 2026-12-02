/**
 * FATURAMENTO PARCIAL — um pedido pode ser faturado pela fábrica em várias
 * notas. O pedido só está COMPLETO quando a soma das quantidades dos itens
 * das notas alcança a soma das quantidades dos itens do pedido no Tiny.
 * Decisão manual do dono prevalece (a fábrica pode agrupar/quebrar itens).
 *
 *   faturamento({ itensPedido: 5, itensNotas: 3, manual: null })
 *     → { status: 'parcial', origem: 'itens', itensPedido: 5, itensNotas: 3 }
 *   faturamento({ itensPedido: 5, itensNotas: 3, manual: true })
 *     → { status: 'completo', origem: 'manual', … }
 *   faturamento({ itensPedido: null, itensNotas: 2, manual: null })
 *     → { status: 'completo', origem: 'sem_itens', … }  (itens ainda não lidos do Tiny)
 */
export type FaturamentoStatus = 'completo' | 'parcial';
export type FaturamentoOrigem = 'manual' | 'itens' | 'sem_itens';

export interface Faturamento {
  status: FaturamentoStatus;
  origem: FaturamentoOrigem;
  /** Soma das quantidades dos itens do pedido (null = ainda não lidos). */
  itensPedido: number | null;
  /** Soma das quantidades dos itens de todas as notas vinculadas. */
  itensNotas: number;
}

const round4 = (n: number) => Math.round(n * 10000) / 10000;

export function faturamento(i: { itensPedido: number | null; itensNotas: number; manual: boolean | null }): Faturamento {
  const itensPedido = i.itensPedido != null && i.itensPedido > 0 ? round4(i.itensPedido) : null;
  const itensNotas = round4(Math.max(0, i.itensNotas || 0));
  if (i.manual === true) return { status: 'completo', origem: 'manual', itensPedido, itensNotas };
  if (i.manual === false) return { status: 'parcial', origem: 'manual', itensPedido, itensNotas };
  if (itensPedido == null) return { status: 'completo', origem: 'sem_itens', itensPedido, itensNotas };
  return {
    status: itensNotas + 1e-6 >= itensPedido ? 'completo' : 'parcial',
    origem: 'itens',
    itensPedido,
    itensNotas,
  };
}

/** Soma de `quantidade` dos itens (JSON salvo em FiscalInvoice.itens). */
export function somaQuantidades(itens: unknown): number {
  if (!Array.isArray(itens)) return 0;
  return itens.reduce((s, it: any) => s + (Number(it?.quantidade) || 0), 0);
}
