import {
  readVigencias,
  taxasVigentes,
  upsertVigencia,
  sanitizeVigencia, computeResultado, custoTaxas, emptyCustos, formaKey, sanitizeCustos, sanitizeTaxas, taxaDe } from './period-result.util';

describe('fechamento do período', () => {
  it('calcula o resultado do mês', () => {
    const c = sanitizeCustos({
      trafego: { meta: 5000, google: 2500, outros: 500 },
      imposto: 6000,
      vendedores: [{ vendedor: 'Ana', comissao: 3000, salario: 2500 }, { vendedor: 'Bia', comissao: 1500, salario: 2000 }],
      outros: [{ descricao: 'Aluguel', valor: 2000 }],
    });
    const r = computeResultado({ faturamento: 100000, pedidos: 50, custoNotas: 47000, abatimentos: 2000, frete: 4000 }, c);
    expect(r.totais).toMatchObject({ frete: 4000, custoProdutos: 45000, margemBruta: 51000, trafego: 8000, vendedores: 9000, outros: 2000, resultado: 26000 });
    expect(r.indicadores).toMatchObject({ ticketMedio: 2000, trafegoPorPedido: 160, roas: 12.5, resultadoPct: 26 });
    expect(r.linhas.find((l) => l.key === 'frete')).toMatchObject({ valor: -4000, pct: 4 });
    expect(r.linhas.find((l) => l.key === 'custo')?.valor).toBe(-45000);
  });
  it('taxas de pagamento por forma e parcelas', () => {
    expect([formaKey('pix', null), formaKey('cartao', null), formaKey('parcelamento', 6), formaKey('parcelamento', 18), formaKey('dinheiro', 1), formaKey(null, null)])
      .toEqual(['pix', 'credito_1', 'credito_6', 'credito_12', 'dinheiro', 'desconhecido']);
    const taxas = sanitizeTaxas({ pix: 0.5, boleto: '1,5', credito: [3, 4, 4.5, 5, 5.5, 6] });
    expect(taxaDe('credito_6', taxas)).toBe(6);
    expect(taxaDe('credito_10', taxas)).toBe(0);
    expect(custoTaxas({ pix: 1000, credito_6: 2000, dinheiro: 500 }, taxas)).toBe(125);
    const c = { ...emptyCustos(), taxas };
    const r = computeResultado({ faturamento: 10000, pedidos: 2, custoNotas: 0, abatimentos: 0, porForma: { credito_6: 2000 } }, c);
    expect(r.totais.taxas).toBe(120);
    expect(() => sanitizeTaxas({ pix: 50 })).toThrow('Pix');
  });
  it('valida e limpa os campos', () => {
    expect(sanitizeCustos({ imposto: '1.234,56' }).imposto).toBe(1234.56);
    expect(sanitizeCustos({ imposto: '1234.56' }).imposto).toBe(1234.56);
    expect(() => sanitizeCustos({ imposto: -1 })).toThrow('Imposto');
    expect(sanitizeCustos({ outros: [{ descricao: '', valor: 0 }, { descricao: 'Frete', valor: 10 }] }).outros).toEqual([{ descricao: 'Frete', valor: 10 }]);
  });
  it('sem faturamento não divide por zero', () => {
    const r = computeResultado({ faturamento: 0, pedidos: 0, custoNotas: 0, abatimentos: 0 }, emptyCustos());
    expect(r.indicadores).toMatchObject({ ticketMedio: null, roas: null, resultadoPct: null });
  });
});

describe('vigência das taxas (Configurar)', () => {
  const t = (desde: string, pix: number) => ({ desde, pix, boleto: 0, credito: Array.from({ length: 12 }, () => 0) });
  it('usa a vigência mais recente que começou até o mês', () => {
    const v = readVigencias([t('2027-02', 0.9), t('2026-10', 0.5)]);
    expect(v.map((x) => x.desde)).toEqual(['2026-10', '2027-02']);
    expect(taxasVigentes(v, '2026-09')).toBeNull();
    expect(taxasVigentes(v, '2026-11')?.pix).toBe(0.5);
    expect(taxasVigentes(v, '2027-02')?.pix).toBe(0.9);
    expect(taxasVigentes(v, '2027-05')?.pix).toBe(0.9);
  });
  it('substitui a vigência do mesmo mês e valida o mês', () => {
    const v = upsertVigencia(readVigencias([t('2026-10', 0.5)]), sanitizeVigencia(t('2026-10', 0.7)));
    expect(v).toHaveLength(1);
    expect(v[0].pix).toBe(0.7);
    expect(() => sanitizeVigencia({ desde: '2026-13' })).toThrow('AAAA-MM');
    expect(readVigencias([{ desde: 'x' }, t('2026-10', 99)])).toEqual([]);
  });
});
