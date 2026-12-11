import {
  nameKey,
  alreadyBought,
  buyerIndex,
  phoneKey,
  describeProposalTrigger,
  proposalWindow,
  readProposalTrigger,
  sanitizeProposalTrigger,
  situacaoExcluida,
} from './proposal-trigger.util';

describe('gatilho por orçamento lançado', () => {
  it('aplica os padrões e valida', () => {
    expect(sanitizeProposalTrigger({})).toEqual({
      minDays: 2, maxDays: 30, noReplyDays: 2, excludePedido: true, minValue: null, pipelineId: null, stageId: null,
    });
    expect(sanitizeProposalTrigger({ minDays: '3', maxDays: 10, excludePedido: false, minValue: '500' })).toMatchObject({
      minDays: 3, maxDays: 10, excludePedido: false, minValue: 500,
    });
    expect(() => sanitizeProposalTrigger({ minDays: 10, maxDays: 5 })).toThrow('maior que o mínimo');
    expect(() => sanitizeProposalTrigger({ minValue: -1 })).toThrow('Valor mínimo');
    expect(readProposalTrigger({ minDays: 10, maxDays: 5 }).minDays).toBe(2);
  });

  it('calcula a janela de datas', () => {
    const now = new Date('2026-12-11T12:00:00Z');
    const w = proposalWindow(now, sanitizeProposalTrigger({ minDays: 2, maxDays: 30 }));
    expect(w.to.toISOString()).toBe('2026-12-09T12:00:00.000Z');
    expect(w.from.toISOString()).toBe('2026-11-11T12:00:00.000Z');
  });

  it('reconhece situação excluída e descreve', () => {
    expect(situacaoExcluida('Aprovado', ['aprovado'])).toBe(true);
    expect(situacaoExcluida(null, ['aprovado'])).toBe(false);
    expect(describeProposalTrigger(sanitizeProposalTrigger({ minValue: 500 }))).toBe(
      'orçamento de 2 a 30 dias · sem resposta há 2d · sem pedido · ≥ R$ 500',
    );
  });
});

describe('já tem pedido (identidade do comprador)', () => {
  const idx = buyerIndex([
    { contactId: 'outro', telefone: '554691300918', cpfCnpj: '123.456.789-09', email: 'Ana@Mail.com' },
  ]);
  it('casa por telefone com ou sem o 9º dígito', () => {
    expect(phoneKey('(46) 99130-0918')).toBe('91300918');
    expect(alreadyBought({ contactId: 'c1', telefones: ['5546991300918'], emails: [] }, idx)).toBe(true);
  });
  it('casa por CPF e por e-mail', () => {
    expect(alreadyBought({ contactId: 'c1', telefones: [], cpfCnpj: '12345678909', emails: [] }, idx)).toBe(true);
    expect(alreadyBought({ contactId: 'c1', telefones: [], emails: ['ana@mail.com'] }, idx)).toBe(true);
  });
  it('não confunde quem não comprou', () => {
    expect(alreadyBought({ contactId: 'c1', telefones: ['5511999990000', '123'], cpfCnpj: '', emails: ['x@y.com'] }, idx)).toBe(false);
  });
});

describe('já tem pedido pelo nome completo', () => {
  it('normaliza e exige nome completo', () => {
    expect(nameKey('Cristine  CUNHA')).toBe('cristine cunha');
    expect(nameKey('Sâmara Ferraz')).toBe('samara ferraz');
    expect(nameKey('Ana')).toBeNull();
  });
  it('casa pelo nome do pedido', () => {
    const idx = buyerIndex([{ contactId: 'x', nome: 'SAMARA FERRAZ' }]);
    expect(alreadyBought({ contactId: 'c1', telefones: [], emails: [], nomes: ['Samara Ferraz'] }, idx)).toBe(true);
    expect(alreadyBought({ contactId: 'c1', telefones: [], emails: [], nomes: ['Samara'] }, idx)).toBe(false);
  });
});
