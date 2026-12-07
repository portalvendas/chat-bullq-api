/**
 * FECHAMENTO DO PERÍODO — cálculo do resultado do mês (função pura, testável).
 *
 *   Faturamento (venda dos pedidos do mês)
 * − Frete dos pedidos (apurado no Tiny — repassado à transportadora)
 * − Taxas de pagamento (valor de cada comprovante × taxa do período:
 *   Pix, boleto, crédito 1x…12x — cadastradas no fechamento do mês)
 * − Custo dos produtos (notas da fábrica − abatimentos)
 * = Margem bruta
 * − Tráfego pago (Meta + Google + outros)
 * − Imposto apurado
 * − Vendedores (comissão + salário/encargos)
 * − Outros custos
 * = Resultado do mês
 *
 * Cada linha traz o % sobre o faturamento. Indicadores: ticket médio, custo de
 * tráfego por pedido e ROAS (faturamento ÷ tráfego).
 * Ex.: faturamento 100.000, frete 4.000, custo 45.000, tráfego 8.000,
 *      imposto 6.000, vendedores 9.000, outros 2.000 → resultado 26.000 (26%).
 */

export interface PeriodBase {
  faturamento: number;
  pedidos: number;
  custoNotas: number;
  abatimentos: number;
  /** Frete dos pedidos do mês (apurado no Tiny). Fotos antigas não têm → 0. */
  frete?: number;
  /** Pedidos do mês com frete ainda não apurado no Tiny (entram com frete 0). */
  fretePendentes?: number;
  /** Valor recebido por forma de pagamento (dos comprovantes): { pix: 1200, credito_6: 3000, … }. */
  porForma?: Record<string, number>;
}

/** Taxas (%) do período cobradas pela maquininha/banco. credito[0] = 1x … credito[11] = 12x. */
export interface PeriodTaxas {
  pix: number;
  boleto: number;
  credito: number[];
}

/**
 * Forma de pagamento de um comprovante → chave da taxa.
 *   pix → 'pix' · boleto → 'boleto' · cartão/parcelamento → 'credito_N' (N = parcelas, 1 se não informado, até 12)
 *   transferência, dinheiro, outro, desconhecido → a própria forma (sem taxa)
 * Ex.: formaKey('parcelamento', 6) → 'credito_6'; formaKey('cartao', null) → 'credito_1'
 */
export function formaKey(metodo: string | null | undefined, parcelas: number | null | undefined): string {
  const m = String(metodo ?? 'desconhecido').toLowerCase();
  if (m === 'pix' || m === 'boleto') return m;
  if (m === 'cartao' || m === 'parcelamento') {
    const n = Math.min(12, Math.max(1, Math.trunc(Number(parcelas) || 1)));
    return `credito_${n}`;
  }
  return ['transferencia', 'dinheiro', 'outro'].includes(m) ? m : 'desconhecido';
}

/** Taxa (%) para a chave da forma; 0 para formas sem taxa. */
export function taxaDe(key: string, t: PeriodTaxas | undefined): number {
  if (!t) return 0;
  if (key === 'pix') return t.pix;
  if (key === 'boleto') return t.boleto;
  const m = /^credito_(\d+)$/.exec(key);
  return m ? (t.credito.at(Number(m[1]) - 1) ?? 0) : 0;
}

/** Custo das taxas = Σ valor de cada forma × taxa (%). */
export function custoTaxas(porForma: Record<string, number> | undefined, t: PeriodTaxas | undefined): number {
  if (!porForma || !t) return 0;
  return r2(Object.entries(porForma).reduce((s, [k, v]) => s + (v * taxaDe(k, t)) / 100, 0));
}

export interface PeriodCustos {
  trafego: { meta: number; google: number; outros: number };
  imposto: number;
  vendedores: Array<{ vendedor: string; comissao: number; salario: number }>;
  outros: Array<{ descricao: string; valor: number }>;
  observacao: string | null;
  /** Taxas de cartão/Pix/boleto do período (%). */
  taxas: PeriodTaxas;
}

export interface PeriodLinha {
  key: string;
  label: string;
  valor: number;
  pct: number | null;
  tipo: 'receita' | 'custo' | 'subtotal' | 'resultado';
}

const MAX = 100_000_000;
const r2 = (n: number) => Math.round(n * 100) / 100;
const pct = (v: number, base: number) => (base > 0 ? Math.round((v / base) * 1000) / 10 : null);

function money(v: unknown, campo: string): number {
  if (v === undefined || v === null || v === '') return 0;
  const str = String(v).trim();
  // "1.234,56" (pt-BR) ou "1234.56"; número já vem pronto da tela.
  const n = typeof v === 'number' ? v : str.includes(',') ? Number(str.replace(/\./g, '').replace(',', '.')) : Number(str);
  if (!Number.isFinite(n) || n < 0 || n > MAX) throw new Error(`Valor inválido em ${campo}`);
  return r2(n);
}

function taxa(v: unknown, campo: string): number {
  if (v === undefined || v === null || v === '') return 0;
  const n = typeof v === 'number' ? v : Number(String(v).trim().replace(',', '.'));
  if (!Number.isFinite(n) || n < 0 || n > 30) throw new Error(`Taxa inválida em ${campo} (0 a 30%)`);
  return Math.round(n * 1000) / 1000;
}

export function emptyTaxas(): PeriodTaxas {
  return { pix: 0, boleto: 0, credito: Array.from({ length: 12 }, () => 0) };
}

export function sanitizeTaxas(raw: any): PeriodTaxas {
  const cred = Array.isArray(raw?.credito) ? raw.credito : [];
  return {
    pix: taxa(raw?.pix, 'Pix'),
    boleto: taxa(raw?.boleto, 'Boleto'),
    credito: Array.from({ length: 12 }, (_, i) => taxa(cred.at(i), `crédito ${i + 1}x`)),
  };
}

/**
 * Taxas cadastradas em "Configurar", válidas A PARTIR de um mês (AAAA-MM) até a
 * próxima vigência. Ex.: [{desde:'2026-10',…}, {desde:'2027-02',…}] → nov/2026
 * usa a de out/2026; mar/2027 usa a de fev/2027. Mês fechado guarda as suas na foto.
 */
export interface TaxaVigencia extends PeriodTaxas {
  desde: string;
}

export function sanitizeVigencia(raw: any): TaxaVigencia {
  const desde = String(raw?.desde ?? '');
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(desde)) throw new Error('Informe o mês a partir do qual as taxas valem (AAAA-MM)');
  return { desde, ...sanitizeTaxas(raw) };
}

/** Lê as vigências salvas (ignora as inválidas), ordenadas da mais antiga para a mais nova. */
export function readVigencias(raw: unknown): TaxaVigencia[] {
  if (!Array.isArray(raw)) return [];
  const out = new Map<string, TaxaVigencia>();
  for (const r of raw) {
    try {
      const v = sanitizeVigencia(r);
      out.set(v.desde, v);
    } catch {
      /* vigência inválida salva — ignora */
    }
  }
  return [...out.values()].sort((a, b) => a.desde.localeCompare(b.desde));
}

/** Vigência que vale no mês (a mais recente com desde ≤ mês), ou null. */
export function taxasVigentes(vigencias: TaxaVigencia[], month: string): TaxaVigencia | null {
  let found: TaxaVigencia | null = null;
  for (const v of vigencias) if (v.desde <= month) found = v;
  return found;
}

/** Inclui/substitui a vigência do mesmo mês. */
export function upsertVigencia(vigencias: TaxaVigencia[], v: TaxaVigencia): TaxaVigencia[] {
  return [...vigencias.filter((x) => x.desde !== v.desde), v].sort((a, b) => a.desde.localeCompare(b.desde));
}

/** Taxas salvas têm algum valor? (para herdar as do mês anterior quando o mês está em branco) */
export function hasTaxas(t: PeriodTaxas | undefined | null): boolean {
  return !!t && (t.pix > 0 || t.boleto > 0 || t.credito.some((x) => x > 0));
}

/** Normaliza/valida o que vem da tela. Lança Error com a mensagem para o usuário. */
export function sanitizeCustos(raw: any): PeriodCustos {
  const t = raw?.trafego ?? {};
  const vendedores = Array.isArray(raw?.vendedores) ? raw.vendedores : [];
  const outros = Array.isArray(raw?.outros) ? raw.outros : [];
  if (vendedores.length > 100 || outros.length > 100) throw new Error('Linhas demais (máximo 100)');
  return {
    trafego: {
      meta: money(t.meta, 'Meta Ads'),
      google: money(t.google, 'Google Ads'),
      outros: money(t.outros, 'Outros (tráfego)'),
    },
    imposto: money(raw?.imposto, 'Imposto apurado'),
    vendedores: vendedores
      .map((v: any) => ({
        vendedor: String(v?.vendedor ?? '').trim().slice(0, 120),
        comissao: money(v?.comissao, `comissão de ${v?.vendedor ?? 'vendedor'}`),
        salario: money(v?.salario, `salário de ${v?.vendedor ?? 'vendedor'}`),
      }))
      .filter((v: { vendedor: string; comissao: number; salario: number }) => v.vendedor || v.comissao || v.salario),
    outros: outros
      .map((o: any) => ({ descricao: String(o?.descricao ?? '').trim().slice(0, 120), valor: money(o?.valor, `"${o?.descricao ?? 'outro custo'}"`) }))
      .filter((o: { descricao: string; valor: number }) => o.descricao || o.valor),
    observacao: raw?.observacao ? String(raw.observacao).trim().slice(0, 2000) || null : null,
    taxas: sanitizeTaxas(raw?.taxas),
  };
}

export function emptyCustos(): PeriodCustos {
  return { trafego: { meta: 0, google: 0, outros: 0 }, imposto: 0, vendedores: [], outros: [], observacao: null, taxas: emptyTaxas() };
}

export function computeResultado(base: PeriodBase, c: PeriodCustos) {
  const fat = r2(base.faturamento);
  const frete = r2(Math.max(0, base.frete ?? 0));
  const taxasPg = custoTaxas(base.porForma, c.taxas);
  const custoProdutos = r2(Math.max(0, base.custoNotas - base.abatimentos));
  const margemBruta = r2(fat - frete - taxasPg - custoProdutos);
  const trafego = r2(c.trafego.meta + c.trafego.google + c.trafego.outros);
  const vendedores = r2(c.vendedores.reduce((s, v) => s + v.comissao + v.salario, 0));
  const outros = r2(c.outros.reduce((s, o) => s + o.valor, 0));
  const resultado = r2(margemBruta - trafego - c.imposto - vendedores - outros);
  const linhas: PeriodLinha[] = [
    { key: 'faturamento', label: 'Faturamento (venda dos pedidos)', valor: fat, pct: fat > 0 ? 100 : null, tipo: 'receita' },
    { key: 'frete', label: 'Frete dos pedidos', valor: -frete, pct: pct(frete, fat), tipo: 'custo' },
    { key: 'taxas', label: 'Taxas de cartão / Pix / boleto', valor: -taxasPg, pct: pct(taxasPg, fat), tipo: 'custo' },
    { key: 'custo', label: 'Custo dos produtos (notas − abatimentos)', valor: -custoProdutos, pct: pct(custoProdutos, fat), tipo: 'custo' },
    { key: 'margem', label: 'Margem bruta', valor: margemBruta, pct: pct(margemBruta, fat), tipo: 'subtotal' },
    { key: 'trafego', label: 'Tráfego pago', valor: -trafego, pct: pct(trafego, fat), tipo: 'custo' },
    { key: 'imposto', label: 'Imposto apurado', valor: -c.imposto, pct: pct(c.imposto, fat), tipo: 'custo' },
    { key: 'vendedores', label: 'Vendedores (comissão + salário)', valor: -vendedores, pct: pct(vendedores, fat), tipo: 'custo' },
    { key: 'outros', label: 'Outros custos', valor: -outros, pct: pct(outros, fat), tipo: 'custo' },
    { key: 'resultado', label: 'Resultado do mês', valor: resultado, pct: pct(resultado, fat), tipo: 'resultado' },
  ];
  return {
    linhas,
    totais: { faturamento: fat, frete, taxas: taxasPg, custoProdutos, margemBruta, trafego, imposto: c.imposto, vendedores, outros, resultado },
    indicadores: {
      pedidos: base.pedidos,
      ticketMedio: base.pedidos > 0 ? r2(fat / base.pedidos) : null,
      trafegoPorPedido: base.pedidos > 0 && trafego > 0 ? r2(trafego / base.pedidos) : null,
      roas: trafego > 0 ? Math.round((fat / trafego) * 100) / 100 : null,
      margemBrutaPct: pct(margemBruta, fat),
      resultadoPct: pct(resultado, fat),
    },
  };
}
