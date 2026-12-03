import { conferirItens, similaridade, tokens } from './item-match.util';
import { numeroParecido, sugerir } from './suggest.util';

describe('conferência item a item', () => {
  it('normaliza descrições', () => {
    expect(tokens('Balcão 80cm c/ portas')).toEqual(['BALCAO', '80', 'PORTAS']);
    expect(similaridade({ descricao: 'Balcão 80cm Off White' }, { descricao: 'BALCAO 80 CM OFF WHITE C/ PORTAS' })).toBe(1);
    expect(similaridade({ descricao: 'Nicho 40cm' }, { descricao: 'BALCAO 80 CM' })).toBe(0);
    expect(similaridade({ descricao: 'x', sku: 'AB1' }, { descricao: 'y', codigo: 'ab1' })).toBe(1);
  });
  it('mostra o que falta', () => {
    const r = conferirItens(
      [{ descricao: 'Balcão 80cm Off White', quantidade: 2 }, { descricao: 'Nicho 40cm', quantidade: 3 }],
      [{ descricao: 'BALCAO 80 CM OFF WHITE C/ PORTAS', quantidade: 2, nota: '1234' }],
    );
    expect(r.confiavel).toBe(true);
    expect(r.itens.map((i) => [i.faturado, i.falta, i.notas])).toEqual([[2, 0, ['1234']], [0, 3, []]]);
  });
  it('item da nota não reconhecido = não confiável', () => {
    const r = conferirItens([{ descricao: 'Nicho 40cm', quantidade: 1 }], [{ descricao: 'PAINEL RIPADO', quantidade: 1, nota: '9' }]);
    expect(r.confiavel).toBe(false);
    expect(r.naoIdentificados).toEqual([{ descricao: 'PAINEL RIPADO', quantidade: 1, nota: '9' }]);
  });
});

describe('sugestão de pedido', () => {
  it('número parecido', () => {
    expect(numeroParecido('11941', '11914')).toBe(true);
    expect(numeroParecido('11914', '11916')).toBe(true);
    expect(numeroParecido('11914', '11924')).toBe(true);
    expect(numeroParecido('11914', '11899')).toBe(false);
  });
  it('prioriza o parcial cujos itens faltantes batem com a nota', () => {
    const base = { data: new Date('2026-11-01'), valor: 1000, empresa: null, itensPedido: null };
    const s = sugerir(
      { ref: { numero: '11941', nome: 'HELENA' }, emissao: new Date('2026-11-10'), itens: [{ descricao: 'NICHO 40 CM', quantidade: 3 }] },
      [
        { ...base, id: 'a', numero: '11914', cliente: 'Helena Souza', parcial: true, faltando: [{ descricao: 'Nicho 40cm', quantidade: 3 }] },
        { ...base, id: 'b', numero: '11800', cliente: 'Helena Lima', parcial: false, faltando: null },
        { ...base, id: 'c', numero: '11500', cliente: 'Maria', parcial: false, faltando: null },
      ],
    );
    expect(s.map((x) => x.pedidoId)).toEqual(['a', 'b']);
    expect(s[0].motivos).toContain('itens da nota = o que falta no pedido');
  });
});
