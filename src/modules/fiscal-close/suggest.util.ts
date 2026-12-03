import { nameMatches } from './nfe-parser.util';
import { conferirItens, type NotaItem, type PedidoItem } from './item-match.util';

/**
 * SUGESTÃO DE PEDIDO para uma nota sem vínculo (ou vinculada errado).
 * Pontua cada pedido candidato (sem nota ou com faturamento parcial):
 *   nome do cliente confere ........................ +40
 *   número parecido (1 dígito trocado/invertido) ... +30  · diferença ≤ 2 ... +10
 *   itens da nota batem com o que FALTA no parcial .. até +45
 *   itens da nota batem com os itens do pedido ...... até +25
 *   pedido com faturamento parcial ................. +10
 *   pedido antes da emissão (até 60 dias) ........... +5 · pedido depois da emissão −20
 * Só sugere com ≥ 35 pontos e ao menos um sinal forte (nome, número ou itens).
 * Ex.: nota "HELENA 11941" × pedido #11914 Helena Souza (parcial, falta 3× Nicho)
 *   → 40 + 30 + 45 + 10 + 5 = 130, motivos ["nome confere", "número parecido (11941 × 11914)", …]
 */

export interface SugestaoCandidato {
  id: string;
  numero: string | null;
  cliente: string | null;
  data: Date | null;
  valor: number;
  empresa: string | null;
  parcial: boolean;
  /** Itens do pedido (Tiny), quando já lidos. */
  itensPedido: PedidoItem[] | null;
  /** O que ainda falta faturar (só para parcial). */
  faltando: PedidoItem[] | null;
}

export interface SugestaoNota {
  ref: { numero: string; nome: string | null } | null;
  emissao: Date | null;
  itens: NotaItem[];
}

export interface Sugestao {
  pedidoId: string;
  numero: string | null;
  cliente: string | null;
  data: Date | null;
  valor: number;
  empresa: string | null;
  parcial: boolean;
  score: number;
  motivos: string[];
}

const DAY = 86400000;

/** 11914 × 11941 (inversão) ou 11914 × 11916 (1 dígito) = parecido. */
export function numeroParecido(a: string, b: string): boolean {
  if (!a || !b || a === b || a.length !== b.length) return false;
  const diff: number[] = [];
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) diff.push(i);
  if (diff.length === 1) return true;
  return diff.length === 2 && diff[1] === diff[0] + 1 && a[diff[0]] === b[diff[1]] && a[diff[1]] === b[diff[0]];
}

/** Fração (0..1) da quantidade da nota reconhecida nos itens dados. */
function fracItens(itens: PedidoItem[], nota: NotaItem[]): number {
  const total = nota.reduce((s, n) => s + (Number(n.quantidade) || 0), 0);
  if (!total || !itens.length) return 0;
  const conf = conferirItens(itens, nota);
  const fora = conf.naoIdentificados.reduce((s, n) => s + n.quantidade, 0);
  return Math.max(0, (total - fora) / total);
}

export function pontuar(nota: SugestaoNota, c: SugestaoCandidato): Sugestao | null {
  let score = 0;
  let forte = false;
  const motivos: string[] = [];
  const ref = nota.ref;

  if (ref?.nome && nameMatches(ref.nome, c.cliente) === true) {
    score += 40;
    forte = true;
    motivos.push(`nome confere (${ref.nome})`);
  }
  if (ref?.numero && c.numero) {
    if (numeroParecido(ref.numero, c.numero)) {
      score += 30;
      forte = true;
      motivos.push(`número parecido (${ref.numero} × ${c.numero})`);
    } else if (/^\d+$/.test(ref.numero) && /^\d+$/.test(c.numero) && Math.abs(+ref.numero - +c.numero) <= 2 && ref.numero !== c.numero) {
      score += 10;
      motivos.push(`número próximo (${ref.numero} × ${c.numero})`);
    }
  }
  if (nota.itens.length) {
    if (c.parcial && c.faltando?.length) {
      const f = fracItens(c.faltando, nota.itens);
      if (f >= 0.5) {
        score += Math.round(45 * f);
        forte = true;
        motivos.push(f >= 0.99 ? 'itens da nota = o que falta no pedido' : `${Math.round(f * 100)}% dos itens batem com o que falta`);
      }
    } else if (c.itensPedido?.length) {
      const f = fracItens(c.itensPedido, nota.itens);
      if (f >= 0.5) {
        score += Math.round(25 * f);
        forte = true;
        motivos.push(`${Math.round(f * 100)}% dos itens batem com o pedido`);
      }
    }
  }
  if (c.parcial) {
    score += 10;
    motivos.push('pedido com faturamento parcial');
  }
  if (nota.emissao && c.data) {
    const dias = (nota.emissao.getTime() - c.data.getTime()) / DAY;
    if (dias < -2) score -= 20;
    else if (dias <= 60) score += 5;
  }
  if (!forte || score < 35) return null;
  return {
    pedidoId: c.id,
    numero: c.numero,
    cliente: c.cliente,
    data: c.data,
    valor: c.valor,
    empresa: c.empresa,
    parcial: c.parcial,
    score,
    motivos,
  };
}

/** Melhores sugestões (maior pontuação primeiro). */
export function sugerir(nota: SugestaoNota, candidatos: SugestaoCandidato[], limite = 5): Sugestao[] {
  const out: Sugestao[] = [];
  for (const c of candidatos) {
    const s = pontuar(nota, c);
    if (s) out.push(s);
  }
  return out.sort((a, b) => b.score - a.score).slice(0, limite);
}
