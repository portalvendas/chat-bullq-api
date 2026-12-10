import {
  countVars,
  firstName,
  isFormSource,
  pickOfficialChannel,
  readFirstContactConfig,
  renderBody,
  sanitizeFirstContactConfig,
  skipReason,
  templatePayload,
  templateParams,
} from './first-contact.util';

describe('1º contato automático — regras', () => {
  it('reconhece origem de formulário', () => {
    expect(isFormSource('LP_nova')).toBe(true);
    expect(isFormSource('landing_page')).toBe(true);
    expect(isFormSource('facebook_leadads')).toBe(true);
    expect(isFormSource('whatsapp')).toBe(false);
    expect(isFormSource(null)).toBe(false);
  });

  it('valida a config', () => {
    expect(sanitizeFirstContactConfig({}).delayMinutes).toBe(10);
    expect(() => sanitizeFirstContactConfig({ delayMinutes: 0 })).toThrow('1 a 120');
    expect(() => sanitizeFirstContactConfig({ enabled: true })).toThrow('WhatsApp Oficial');
    const c = sanitizeFirstContactConfig({ enabled: true, channelId: 'ch', templateId: 'tp', delayMinutes: '15' });
    expect(c).toEqual({ enabled: true, delayMinutes: 15, channelId: 'ch', templateId: 'tp', toStageId: null });
    expect(readFirstContactConfig({ autoFirstContact: { enabled: true } }).enabled).toBe(false);
  });

  it('monta as variáveis com fallback', () => {
    expect(firstName('RICARDO gabriel')).toBe('Ricardo');
    expect(firstName('5545999')).toBeNull();
    expect(templateParams('Ricardo Gabriel', 'Gabriella Appel')).toEqual(['Ricardo', 'Gabriella']);
    expect(templateParams('', null)).toEqual(['tudo bem', 'equipe']);
  });

  it('monta o corpo e o payload da Meta', () => {
    const body = 'Olá, {{1}}! Aqui é a {{2}}, da Armazém Decora.';
    expect(countVars(body)).toBe(2);
    expect(renderBody(body, ['Ricardo', 'Gabriella'])).toBe('Olá, Ricardo! Aqui é a Gabriella, da Armazém Decora.');
    expect(templatePayload('primeiro_contato', 'pt_BR', ['Ricardo', 'Gabriella'], 2)).toEqual({
      name: 'primeiro_contato',
      language: { code: 'pt_BR' },
      components: [{ type: 'body', parameters: [{ type: 'text', text: 'Ricardo' }, { type: 'text', text: 'Gabriella' }] }],
    });
    expect(templatePayload('x', 'pt_BR', [], 0)).toEqual({ name: 'x', language: { code: 'pt_BR' } });
  });

  it('escolhe o WhatsApp Oficial', () => {
    const chs = [
      { id: 'a', name: 'WAPP Oficial - 1925', phone: null },
      { id: 'b', name: 'WAPP Oficial - 9206', phone: null },
    ];
    expect(pickOfficialChannel('5546999879206', chs, 'a')).toBe('b');
    expect(pickOfficialChannel('5546999281925', chs, 'b')).toBe('a');
    expect(pickOfficialChannel(null, chs, 'a')).toBe('a');
    expect(pickOfficialChannel('5546999990000', chs, 'zzz')).toBeNull();
  });

  it('decide quando não enviar', () => {
    const ok = { hasPhone: true, leadWrote: false, humanContacted: false, sellerMoved: false };
    expect(skipReason(ok)).toBeNull();
    expect(skipReason({ ...ok, leadWrote: true })).toBe('lead_escreveu');
    expect(skipReason({ ...ok, humanContacted: true })).toBe('vendedor_chamou');
    expect(skipReason({ ...ok, hasPhone: false, leadWrote: true })).toBe('sem_telefone');
  });
});
