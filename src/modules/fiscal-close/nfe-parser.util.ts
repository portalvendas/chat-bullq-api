/**
 * Leitura de XML de NF-e (modelo 55, layout 4.00) SEM dependência externa.
 * O layout da NF-e é fixo e sem atributos nos campos usados, então extraímos
 * por tag (aceitando prefixo de namespace). Também acha a REFERÊNCIA do
 * pedido de venda que a fábrica escreve na observação da nota.
 *
 * Ex. (observação da Von Ort, no fim do infCpl e do infAdProd de cada item):
 *   "...NAO GERA DIREITO A CREDITO FISCAL DE IPI.. HELENA 11914 BRASPRESS"
 *   → { numero: "11914", nome: "HELENA", transportadora: "BRASPRESS" }
 */

export interface NfeItem {
  codigo: string | null;
  descricao: string | null;
  quantidade: number | null;
  valor: number | null;
  infAdProd: string | null;
}

export interface OrderRef {
  numero: string;
  nome: string | null;
  transportadora: string | null;
  fonte: 'observacao' | 'item' | 'xPed' | 'texto';
}

export interface ParsedNfe {
  chave: string;
  numero: string | null;
  serie: string | null;
  emissao: Date | null;
  natOp: string | null;
  /** 0 = entrada, 1 = saída (do ponto de vista do emitente). */
  tipo: string | null;
  emitenteCnpj: string | null;
  emitenteNome: string | null;
  destinatarioDoc: string | null;
  destinatarioNome: string | null;
  valorTotal: number | null;
  valorProdutos: number | null;
  valorFrete: number | null;
  valorDesconto: number | null;
  observacao: string | null;
  itens: NfeItem[];
  /** cStat do protocolo (100 = autorizada); null quando o XML não tem protocolo. */
  statusSefaz: string | null;
  refs: OrderRef[];
}

export class NfeParseError extends Error {}

const ENT: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function decode(s: string): string {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e: string) => {
      if (e[0] === '#') {
        const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(code) ? String.fromCodePoint(code) : '';
      }
      return ENT[e.toLowerCase()] ?? '';
    })
    .trim();
}

/** Conteúdo do 1º elemento `<tag ...>…</tag>` (com ou sem prefixo de namespace). */
function block(xml: string | null, tag: string): string | null {
  if (!xml) return null;
  const re = new RegExp(`<(?:[\\w-]+:)?${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w-]+:)?${tag}>`);
  const m = re.exec(xml);
  return m ? m[1] : null;
}
function blocks(xml: string | null, tag: string): string[] {
  if (!xml) return [];
  const re = new RegExp(`<(?:[\\w-]+:)?${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w-]+:)?${tag}>`, 'g');
  const out: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) out.push(m[1]);
  return out;
}
function text(xml: string | null, tag: string): string | null {
  const b = block(xml, tag);
  if (b == null) return null;
  const v = decode(b);
  return v || null;
}
function num(v: string | null): number | null {
  if (v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
const digits = (v: string | null) => (v ? v.replace(/\D/g, '') : '') || null;

/** Lê um XML de NF-e. Lança NfeParseError se não for NF-e. */
export function parseNfeXml(xmlRaw: string): ParsedNfe {
  const xml = xmlRaw.replace(/^﻿/, '');
  const infMatch = /<(?:[\w-]+:)?infNFe\b([^>]*)>([\s\S]*?)<\/(?:[\w-]+:)?infNFe>/.exec(xml);
  if (!infMatch) throw new NfeParseError('Não é um XML de NF-e (sem infNFe)');
  const attrs = infMatch[1];
  const inf = infMatch[2];

  const prot = block(xml, 'infProt');
  const idAttr = /Id="NFe(\d{44})"/.exec(attrs)?.[1] ?? null;
  const chave = digits(text(prot, 'chNFe')) ?? idAttr;
  if (!chave || chave.length !== 44) throw new NfeParseError('Chave de acesso da NF-e não encontrada');

  const ide = block(inf, 'ide');
  const emit = block(inf, 'emit');
  const dest = block(inf, 'dest');
  const tot = block(block(inf, 'total'), 'ICMSTot');
  const infAdic = block(inf, 'infAdic');
  const emissaoRaw = text(ide, 'dhEmi') ?? text(ide, 'dEmi');
  const emissao = emissaoRaw ? new Date(emissaoRaw.length === 10 ? `${emissaoRaw}T12:00:00-03:00` : emissaoRaw) : null;

  const itens: NfeItem[] = blocks(inf, 'det').map((d) => {
    const prod = block(d, 'prod');
    return {
      codigo: text(prod, 'cProd'),
      descricao: text(prod, 'xProd'),
      quantidade: num(text(prod, 'qCom')),
      valor: num(text(prod, 'vProd')),
      infAdProd: text(d, 'infAdProd'),
    };
  });
  const observacao = [text(infAdic, 'infCpl'), text(infAdic, 'infAdFisco')].filter(Boolean).join(' ') || null;
  const xPeds = [
    text(block(inf, 'compra'), 'xPed'),
    ...blocks(inf, 'det').map((d) => text(block(d, 'prod'), 'xPed')),
  ].filter((v): v is string => !!v);

  return {
    chave,
    numero: text(ide, 'nNF'),
    serie: text(ide, 'serie'),
    emissao: emissao && !isNaN(emissao.getTime()) ? emissao : null,
    natOp: text(ide, 'natOp'),
    tipo: text(ide, 'tpNF'),
    emitenteCnpj: digits(text(emit, 'CNPJ') ?? text(emit, 'CPF')),
    emitenteNome: text(emit, 'xFant') ?? text(emit, 'xNome'),
    destinatarioDoc: digits(text(dest, 'CNPJ') ?? text(dest, 'CPF')),
    destinatarioNome: text(dest, 'xNome'),
    valorTotal: num(text(tot, 'vNF')),
    valorProdutos: num(text(tot, 'vProd')),
    valorFrete: num(text(tot, 'vFrete')),
    valorDesconto: num(text(tot, 'vDesc')),
    observacao,
    itens,
    statusSefaz: text(prot, 'cStat'),
    refs: extractOrderRefs(text(infAdic, 'infCpl'), itens.map((i) => i.infAdProd), xPeds),
  };
}

const L = 'A-Za-zÀ-ÖØ-öø-ÿ';
/** "NOME [NOME…] 11914 TRANSPORTADORA" no FIM do texto (padrão da fábrica). */
const TAIL_RE = new RegExp(
  `(?<![0-9${L}:])([${L}][${L}'´\`-]*(?:\\s+[${L}][${L}'´\`-]*){0,3})\\s+(\\d{3,7})(?:\\s+([${L}][${L}\\s'-]{0,40}?))?\\s*$`,
);
/** "PEDIDO 11914", "PED. Nº 11914", "Pedido: 11914". */
const PEDIDO_RE = /\bPED(?:IDO)?\.?\s*(?:N[º°o.]?\s*)?[:#-]?\s*(\d{3,7})\b/gi;

function tailRef(s: string | null, fonte: OrderRef['fonte']): OrderRef | null {
  if (!s) return null;
  // O infCpl é uma sequência de frases; a referência vem na ÚLTIMA.
  const parts = s.split(/\.\s+|\.\.+/).map((x) => x.trim()).filter(Boolean);
  const last = parts.length ? parts[parts.length - 1] : s.trim();
  const m = TAIL_RE.exec(last);
  if (!m) return null;
  return {
    numero: m[2],
    nome: m[1].trim().toUpperCase() || null,
    transportadora: m[3]?.trim().toUpperCase() || null,
    fonte,
  };
}

/**
 * Referências de pedido citadas na nota, sem repetição de número (a 1ª vence):
 *  1) fim da observação geral (infCpl);  2) fim do infAdProd de cada item;
 *  3) campos xPed (pedido de compra);    4) "PEDIDO 123" em qualquer texto.
 */
export function extractOrderRefs(
  infCpl: string | null,
  itensAdProd: Array<string | null>,
  xPeds: string[] = [],
): OrderRef[] {
  const out = new Map<string, OrderRef>();
  const add = (r: OrderRef | null) => {
    if (r && !out.has(r.numero)) out.set(r.numero, r);
  };
  add(tailRef(infCpl, 'observacao'));
  for (const a of itensAdProd) add(tailRef(a, 'item'));
  for (const x of xPeds) {
    const n = x.replace(/\D/g, '');
    if (n.length >= 3 && n.length <= 7) add({ numero: n, nome: null, transportadora: null, fonte: 'xPed' });
  }
  for (const s of [infCpl, ...itensAdProd]) {
    if (!s) continue;
    for (const m of s.matchAll(PEDIDO_RE)) add({ numero: m[1], nome: null, transportadora: null, fonte: 'texto' });
  }
  return [...out.values()];
}

/** Normaliza nome p/ comparação: sem acento, maiúsculo, só letras. */
export function normName(s: string | null | undefined): string[] {
  return String(s ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toUpperCase()
    .replace(/[^A-Z\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2);
}

/**
 * O nome citado na nota "confere" com o cliente do pedido? Basta UMA palavra
 * do nome da nota (com 3+ letras) existir no nome do cliente — a fábrica
 * costuma escrever só o 1º nome ou o sobrenome ("ROGULSKI").
 *   nameMatches("HELENA", "Helena Maria Souza") → true
 */
export function nameMatches(refName: string | null, cliente: string | null): boolean | null {
  const a = normName(refName).filter((t) => t.length >= 3);
  const b = new Set(normName(cliente));
  if (!a.length || !b.size) return null; // sem dado para comparar
  return a.some((t) => b.has(t));
}

// ── Detalhe completo (visualização da nota na tela, estilo DANFE) ─────────

export interface NfeParty {
  nome: string | null;
  fantasia: string | null;
  doc: string | null;
  ie: string | null;
  endereco: string | null;
  telefone: string | null;
  email: string | null;
}

export interface NfeDetailItem {
  n: number;
  codigo: string | null;
  descricao: string | null;
  ncm: string | null;
  cfop: string | null;
  unidade: string | null;
  quantidade: number | null;
  valorUnitario: number | null;
  valor: number | null;
  desconto: number | null;
  ipi: number | null;
  icms: number | null;
  infAdProd: string | null;
}

export interface NfeDetail {
  chave: string | null;
  numero: string | null;
  serie: string | null;
  modelo: string | null;
  emissao: string | null;
  saida: string | null;
  natOp: string | null;
  tipo: 'entrada' | 'saida' | null;
  emitente: NfeParty;
  destinatario: NfeParty;
  itens: NfeDetailItem[];
  totais: {
    produtos: number | null;
    frete: number | null;
    seguro: number | null;
    desconto: number | null;
    outros: number | null;
    ipi: number | null;
    icms: number | null;
    icmsSt: number | null;
    total: number | null;
  };
  transporte: {
    modalidade: string | null;
    transportadora: string | null;
    doc: string | null;
    volumes: number | null;
    especie: string | null;
    pesoBruto: number | null;
    pesoLiquido: number | null;
  };
  duplicatas: Array<{ numero: string | null; vencimento: string | null; valor: number | null }>;
  pagamentos: Array<{ forma: string; valor: number | null }>;
  infCpl: string | null;
  infAdFisco: string | null;
  protocolo: { numero: string | null; data: string | null; status: string | null; motivo: string | null } | null;
}

const MOD_FRETE: Record<string, string> = {
  '0': 'Por conta do emitente (CIF)',
  '1': 'Por conta do destinatário (FOB)',
  '2': 'Por conta de terceiros',
  '3': 'Próprio, do remetente',
  '4': 'Próprio, do destinatário',
  '9': 'Sem frete',
};
const T_PAG: Record<string, string> = {
  '01': 'Dinheiro',
  '02': 'Cheque',
  '03': 'Cartão de crédito',
  '04': 'Cartão de débito',
  '05': 'Crédito loja',
  '10': 'Vale alimentação',
  '11': 'Vale refeição',
  '12': 'Vale presente',
  '13': 'Vale combustível',
  '15': 'Boleto',
  '16': 'Depósito',
  '17': 'PIX',
  '18': 'Transferência',
  '19': 'Fidelidade / cashback',
  '90': 'Sem pagamento',
  '99': 'Outros',
};

function party(xml: string | null, enderTag: 'enderEmit' | 'enderDest'): NfeParty {
  const end = block(xml, enderTag);
  const cep = digits(text(end, 'CEP'));
  const endereco =
    [
      [text(end, 'xLgr'), text(end, 'nro')].filter(Boolean).join(', '),
      text(end, 'xCpl'),
      text(end, 'xBairro'),
      [text(end, 'xMun'), text(end, 'UF')].filter(Boolean).join('/'),
      cep ? `CEP ${cep.replace(/^(\d{5})(\d{3})$/, '$1-$2')}` : null,
    ]
      .filter(Boolean)
      .join(' · ') || null;
  return {
    nome: text(xml, 'xNome'),
    fantasia: text(xml, 'xFant'),
    doc: digits(text(xml, 'CNPJ') ?? text(xml, 'CPF')),
    ie: text(xml, 'IE'),
    endereco,
    telefone: text(end, 'fone'),
    email: text(xml, 'email'),
  };
}

/**
 * Lê TUDO o que a tela mostra de uma NF-e já salva (o XML original fica no
 * banco, então não precisa de migração para novos campos).
 * Ex.: parseNfeDetail(xml).itens[0] → { n: 1, descricao: "BALCÃO …", ncm: "94034000", cfop: "6101", quantidade: 1, valorUnitario: 850, valor: 850, … }
 */
export function parseNfeDetail(xmlRaw: string): NfeDetail {
  const xml = xmlRaw.replace(/^﻿/, '');
  const infMatch = /<(?:[\w-]+:)?infNFe\b([^>]*)>([\s\S]*?)<\/(?:[\w-]+:)?infNFe>/.exec(xml);
  if (!infMatch) throw new NfeParseError('Não é um XML de NF-e (sem infNFe)');
  const inf = infMatch[2];
  const prot = block(xml, 'infProt');
  const ide = block(inf, 'ide');
  const tot = block(block(inf, 'total'), 'ICMSTot');
  const transp = block(inf, 'transp');
  const transporta = block(transp, 'transporta');
  const vol = block(transp, 'vol');
  const infAdic = block(inf, 'infAdic');
  const tpNF = text(ide, 'tpNF');

  const itens: NfeDetailItem[] = blocks(inf, 'det').map((d, i) => {
    const prod = block(d, 'prod');
    const imp = block(d, 'imposto');
    return {
      n: i + 1,
      codigo: text(prod, 'cProd'),
      descricao: text(prod, 'xProd'),
      ncm: text(prod, 'NCM'),
      cfop: text(prod, 'CFOP'),
      unidade: text(prod, 'uCom'),
      quantidade: num(text(prod, 'qCom')),
      valorUnitario: num(text(prod, 'vUnCom')),
      valor: num(text(prod, 'vProd')),
      desconto: num(text(prod, 'vDesc')),
      ipi: num(text(block(imp, 'IPI'), 'vIPI')),
      icms: num(text(block(imp, 'ICMS'), 'vICMS')),
      infAdProd: text(d, 'infAdProd'),
    };
  });

  return {
    chave: digits(text(prot, 'chNFe')) ?? /Id="NFe(\d{44})"/.exec(infMatch[1])?.[1] ?? null,
    numero: text(ide, 'nNF'),
    serie: text(ide, 'serie'),
    modelo: text(ide, 'mod'),
    emissao: text(ide, 'dhEmi') ?? text(ide, 'dEmi'),
    saida: text(ide, 'dhSaiEnt') ?? text(ide, 'dSaiEnt'),
    natOp: text(ide, 'natOp'),
    tipo: tpNF === '0' ? 'entrada' : tpNF === '1' ? 'saida' : null,
    emitente: party(block(inf, 'emit'), 'enderEmit'),
    destinatario: party(block(inf, 'dest'), 'enderDest'),
    itens,
    totais: {
      produtos: num(text(tot, 'vProd')),
      frete: num(text(tot, 'vFrete')),
      seguro: num(text(tot, 'vSeg')),
      desconto: num(text(tot, 'vDesc')),
      outros: num(text(tot, 'vOutro')),
      ipi: num(text(tot, 'vIPI')),
      icms: num(text(tot, 'vICMS')),
      icmsSt: num(text(tot, 'vST')),
      total: num(text(tot, 'vNF')),
    },
    transporte: {
      modalidade: MOD_FRETE[text(transp, 'modFrete') ?? ''] ?? null,
      transportadora: text(transporta, 'xNome'),
      doc: digits(text(transporta, 'CNPJ') ?? text(transporta, 'CPF')),
      volumes: num(text(vol, 'qVol')),
      especie: text(vol, 'esp'),
      pesoBruto: num(text(vol, 'pesoB')),
      pesoLiquido: num(text(vol, 'pesoL')),
    },
    duplicatas: blocks(block(inf, 'cobr'), 'dup').map((d) => ({
      numero: text(d, 'nDup'),
      vencimento: text(d, 'dVenc'),
      valor: num(text(d, 'vDup')),
    })),
    pagamentos: blocks(block(inf, 'pag'), 'detPag').map((p) => {
      const cod = text(p, 'tPag') ?? '';
      return { forma: T_PAG[cod] ?? (text(p, 'xPag') || `Código ${cod || '—'}`), valor: num(text(p, 'vPag')) };
    }),
    infCpl: text(infAdic, 'infCpl'),
    infAdFisco: text(infAdic, 'infAdFisco'),
    protocolo: prot
      ? { numero: text(prot, 'nProt'), data: text(prot, 'dhRecbto'), status: text(prot, 'cStat'), motivo: text(prot, 'xMotivo') }
      : null,
  };
}
