import { faturamento, somaQuantidades } from './invoicing-status.util';

describe('faturamento parcial', () => {
  it('compara itens do pedido × notas', () => {
    expect(faturamento({ itensPedido: 5, itensNotas: 3, manual: null })).toMatchObject({ status: 'parcial', origem: 'itens' });
    expect(faturamento({ itensPedido: 5, itensNotas: 5, manual: null }).status).toBe('completo');
    expect(faturamento({ itensPedido: 5, itensNotas: 7, manual: null }).status).toBe('completo');
  });
  it('decisão manual prevalece', () => {
    expect(faturamento({ itensPedido: 5, itensNotas: 3, manual: true })).toMatchObject({ status: 'completo', origem: 'manual' });
    expect(faturamento({ itensPedido: 5, itensNotas: 5, manual: false })).toMatchObject({ status: 'parcial', origem: 'manual' });
  });
  it('sem itens do pedido (ainda não lidos / pedido sem itens) = completo provisório', () => {
    expect(faturamento({ itensPedido: null, itensNotas: 2, manual: null })).toMatchObject({ status: 'completo', origem: 'sem_itens' });
    expect(faturamento({ itensPedido: 0, itensNotas: 2, manual: null }).origem).toBe('sem_itens');
  });
  it('soma quantidades do JSON das notas', () => {
    expect(somaQuantidades([{ quantidade: 2 }, { quantidade: 1.5 }, {}])).toBe(3.5);
    expect(somaQuantidades(null)).toBe(0);
  });
});
