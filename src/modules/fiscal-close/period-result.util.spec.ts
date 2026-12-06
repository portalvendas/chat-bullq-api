import { computeResultado, emptyCustos, sanitizeCustos } from './period-result.util';

describe('fechamento do período', () => {
  it('calcula o resultado do mês', () => {
    const c = sanitizeCustos({
      trafego: { meta: 5000, google: 2500, outros: 500 },
      imposto: 6000,
      vendedores: [{ vendedor: 'Ana', comissao: 3000, salario: 2500 }, { vendedor: 'Bia', comissao: 1500, salario: 2000 }],
      outros: [{ descricao: 'Aluguel', valor: 2000 }],
    });
    const r = computeResultado({ faturamento: 100000, pedidos: 50, custoNotas: 47000, abatimentos: 2000 }, c);
    expect(r.totais).toMatchObject({ custoProdutos: 45000, margemBruta: 55000, trafego: 8000, vendedores: 9000, outros: 2000, resultado: 30000 });
    expect(r.indicadores).toMatchObject({ ticketMedio: 2000, trafegoPorPedido: 160, roas: 12.5, resultadoPct: 30 });
    expect(r.linhas.find((l) => l.key === 'custo')?.valor).toBe(-45000);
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
