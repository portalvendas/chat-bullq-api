/**
 * CONFERÊNCIA ITEM A ITEM — itens do pedido (Tiny) × itens das notas da fábrica.
 *
 * As descrições não são idênticas (o Tiny usa o nome de venda; a fábrica, o
 * de produção), então pareamos por SEMELHANÇA de palavras (sem acento, sem
 * unidades), ou pelo código quando for igual ao SKU. Cada item da nota abate
 * a quantidade do item do pedido mais parecido que ainda tem saldo.
 *
 * Ex.: pedido [2× "Balcão 80cm Off White", 3× "Nicho 40cm"]
 *      notas  [2× "BALCAO 80 CM OFF WHITE C/ PORTAS" (NF 1234)]
 *   → itens: Balcão (2 de 2, NF 1234) · Nicho (0 de 3, falta 3); confiável.
 *
 * `confiavel` = todo item das notas foi reconhecido no pedido. Só então a
 * lista "o que falta" é mostrada item a item; senão mostramos só o total.
 */

export interface PedidoItem {
  descricao: string | null;
  sku?: string | null;
  quantidade: number;
}
export interface NotaItem {
  descricao: string | null;
  codigo?: string | null;
  quantidade: number | null;
  /** Número da NF de onde veio o item. */
  nota?: string | null;
}
export interface ItemConferido {
  descricao: string | null;
  sku: string | null;
  pedido: number;
  faturado: number;
  falta: number;
  notas: string[];
}
export interface ConferenciaItens {
  itens: ItemConferido[];
  /** Itens das notas que não foram reconhecidos no pedido (ou excederam). */
  naoIdentificados: Array<{ descricao: string | null; quantidade: number; nota: string | null }>;
  confiavel: boolean;
}

const STOP = new Set([
  'DE', 'DA', 'DO', 'DAS', 'DOS', 'COM', 'SEM', 'PARA', 'POR', 'EM', 'NA', 'NO', 'E', 'C', 'P', 'X',
  'CM', 'MM', 'M', 'UN', 'UND', 'PC', 'PCS', 'KIT', 'COR', 'MOD', 'REF',
]);
const MIN_SCORE = 0.5;
const EPS = 1e-6;

/** Palavras significativas de uma descrição ("Balcão 80cm c/ portas" → BALCAO, 80, PORTAS). */
export function tokens(s: string | null | undefined): string[] {
  const norm = String(s ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toUpperCase()
    .replace(/(\d)([A-Z])/g, '$1 $2')
    .replace(/([A-Z])(\d)/g, '$1 $2')
    .replace(/[^A-Z0-9]+/g, ' ');
  return [...new Set(norm.split(' ').filter((t) => t.length >= 2 && !STOP.has(t)).map((t) => t.replace(/^0+(?=\d)/, '')))];
}

/** Semelhança 0..1: código = SKU → 1; senão palavras em comum / palavras da descrição menor. */
export function similaridade(a: { descricao: string | null; sku?: string | null }, b: { descricao: string | null; codigo?: string | null }): number {
  const sku = (a.sku ?? '').trim().toUpperCase();
  const cod = (b.codigo ?? '').trim().toUpperCase();
  if (sku && cod && sku === cod) return 1;
  const ta = tokens(a.descricao);
  const tb = new Set(tokens(b.descricao));
  const menor = Math.min(ta.length, tb.size);
  if (!menor) return 0;
  const comum = ta.filter((t) => tb.has(t)).length;
  return comum / menor;
}

export function conferirItens(pedido: PedidoItem[], notas: NotaItem[]): ConferenciaItens {
  const itens: ItemConferido[] = pedido.map((p) => ({
    descricao: p.descricao,
    sku: p.sku ?? null,
    pedido: Number(p.quantidade) || 0,
    faturado: 0,
    falta: Number(p.quantidade) || 0,
    notas: [],
  }));
  const naoIdentificados: ConferenciaItens['naoIdentificados'] = [];

  for (const n of notas) {
    let qtd = Number(n.quantidade) || 0;
    if (qtd <= 0) continue;
    // Candidatos por semelhança (melhor primeiro); com saldo antes dos sem saldo.
    const ranked = itens
      .map((it, i) => ({ i, s: similaridade({ descricao: it.descricao, sku: it.sku }, n) }))
      .filter((x) => x.s >= MIN_SCORE)
      .sort((x, y) => y.s - x.s);
    for (const { i } of ranked) {
      if (qtd <= EPS) break;
      const it = itens[i];
      if (it.falta <= EPS) continue;
      const q = Math.min(qtd, it.falta);
      it.faturado += q;
      it.falta -= q;
      qtd -= q;
      if (n.nota && !it.notas.includes(n.nota)) it.notas.push(n.nota);
    }
    if (qtd > EPS) naoIdentificados.push({ descricao: n.descricao, quantidade: round(qtd), nota: n.nota ?? null });
  }
  for (const it of itens) {
    it.faturado = round(it.faturado);
    it.falta = round(Math.max(0, it.falta));
  }
  return { itens, naoIdentificados, confiavel: naoIdentificados.length === 0 };
}

const round = (n: number) => Math.round(n * 10000) / 10000;
