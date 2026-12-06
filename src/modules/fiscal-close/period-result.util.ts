/**
 * FECHAMENTO DO PERÍODO — cálculo do resultado do mês (função pura, testável).
 *
 *   Faturamento (venda dos pedidos do mês)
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
 * Ex.: faturamento 100.000, custo 45.000, tráfego 8.000, imposto 6.000,
 *      vendedores 9.000, outros 2.000 → resultado 30.000 (30%).
 */

export interface PeriodBase {
  faturamento: number;
  pedidos: number;
  custoNotas: number;
  abatimentos: number;
}

export interface PeriodCustos {
  trafego: { meta: number; google: number; outros: number };
  imposto: number;
  vendedores: Array<{ vendedor: string; comissao: number; salario: number }>;
  outros: Array<{ descricao: string; valor: number }>;
  observacao: string | null;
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
  };
}

export function emptyCustos(): PeriodCustos {
  return { trafego: { meta: 0, google: 0, outros: 0 }, imposto: 0, vendedores: [], outros: [], observacao: null };
}

export function computeResultado(base: PeriodBase, c: PeriodCustos) {
  const fat = r2(base.faturamento);
  const custoProdutos = r2(Math.max(0, base.custoNotas - base.abatimentos));
  const margemBruta = r2(fat - custoProdutos);
  const trafego = r2(c.trafego.meta + c.trafego.google + c.trafego.outros);
  const vendedores = r2(c.vendedores.reduce((s, v) => s + v.comissao + v.salario, 0));
  const outros = r2(c.outros.reduce((s, o) => s + o.valor, 0));
  const resultado = r2(margemBruta - trafego - c.imposto - vendedores - outros);
  const linhas: PeriodLinha[] = [
    { key: 'faturamento', label: 'Faturamento (venda dos pedidos)', valor: fat, pct: fat > 0 ? 100 : null, tipo: 'receita' },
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
    totais: { faturamento: fat, custoProdutos, margemBruta, trafego, imposto: c.imposto, vendedores, outros, resultado },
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
