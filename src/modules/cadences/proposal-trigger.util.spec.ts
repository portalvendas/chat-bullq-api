import {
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
