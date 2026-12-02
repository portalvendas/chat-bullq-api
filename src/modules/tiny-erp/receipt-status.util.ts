/**
 * Status do comprovante de um pedido: soma dos comprovantes × total do pedido.
 * Função pura, usada na listagem de Pedidos & Propostas e nos relatórios de
 * comissão (mesma regra em todo o sistema).
 *   'sem'       nenhum comprovante anexado
 *   'parcial'   soma menor que o total (ex.: só a entrada)
 *   'confere'   soma = total (tolerância de R$ 0,01)
 *   'excedente' soma maior que o total
 *   'na'        não se aplica (orçamento)
 * Ex.: comprovanteStatus('PEDIDO', 1150, 2, 1150) → 'confere'
 */
export type ComprovanteStatus = 'sem' | 'parcial' | 'confere' | 'excedente' | 'na';

export function comprovanteStatus(kind: string, valor: number | null, count: number, soma: number): ComprovanteStatus {
  if (kind !== 'PEDIDO') return 'na';
  if (count === 0) return 'sem';
  if (valor == null) return 'confere';
  const diff = soma - valor;
  if (Math.abs(diff) <= 0.01) return 'confere';
  return diff < 0 ? 'parcial' : 'excedente';
}
