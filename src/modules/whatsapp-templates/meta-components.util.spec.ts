import { existsAtMeta, metaComponents, varsIn } from './meta-components.util';

describe('componentes para a Meta', () => {
  it('põe exemplo nas variáveis do corpo e tira botão vazio', () => {
    const out = metaComponents(
      [
        { type: 'BODY', text: 'Olá, {{1}}! Aqui é a {{2}}.' },
        { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: ' ' }] },
      ],
      '',
    );
    expect(out).toEqual([{ type: 'BODY', text: 'Olá, {{1}}! Aqui é a {{2}}.', example: { body_text: [['Ricardo', 'Gabriella']] } }]);
  });

  it('mantém exemplo informado e botões válidos', () => {
    const out = metaComponents(
      [
        { type: 'BODY', text: 'Oi {{1}}', example: { body_text: [['Ana']] } },
        { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Quero orçamento' }, { type: 'QUICK_REPLY', text: '' }] },
      ],
      '',
    );
    expect(out[0].example).toEqual({ body_text: [['Ana']] });
    expect(out[1]).toEqual({ type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Quero orçamento' }] });
  });

  it('cria o corpo a partir do texto quando falta', () => {
    expect(metaComponents([], 'Oi')).toEqual([{ type: 'BODY', text: 'Oi' }]);
    expect(varsIn('a {{3}} b')).toBe(3);
  });

  it('sabe se o modelo existe na Meta', () => {
    expect(existsAtMeta({ externalId: null, source: 'MANUAL' })).toBe(false);
    expect(existsAtMeta({ externalId: '123', source: 'MANUAL' })).toBe(true);
    expect(existsAtMeta({ externalId: null, source: 'META_SYNC' })).toBe(true);
  });
});
