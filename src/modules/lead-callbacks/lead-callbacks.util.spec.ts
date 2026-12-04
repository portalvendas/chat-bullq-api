import { callbackBucket, callbackUrl, parseScheduledAt, quando } from './lead-callbacks.util';

describe('rechamadas', () => {
  const now = new Date('2026-12-04T15:00:00-03:00');
  it('valida a data', () => {
    expect(parseScheduledAt('2026-12-04T16:00:00-03:00', now).toISOString()).toBe('2026-12-04T19:00:00.000Z');
    expect(() => parseScheduledAt('2026-12-04T14:00:00-03:00', now)).toThrow('futuro');
    expect(() => parseScheduledAt('xx', now)).toThrow();
    expect(() => parseScheduledAt('2028-12-04T14:00:00-03:00', now)).toThrow('1 ano');
  });
  it('classifica e formata', () => {
    expect(callbackBucket(new Date('2026-12-04T14:59:00-03:00'), now)).toBe('atrasada');
    expect(callbackBucket(new Date('2026-12-04T20:00:00-03:00'), now)).toBe('hoje');
    expect(callbackBucket(new Date('2026-12-05T09:00:00-03:00'), now)).toBe('proxima');
    expect(quando(new Date('2026-12-04T16:30:00-03:00'), now)).toBe('hoje 16:30');
    expect(quando(new Date('2026-12-05T09:00:00-03:00'), now)).toBe('amanhã 09:00');
    expect(quando(new Date('2026-12-10T09:00:00-03:00'), now)).toBe('10/12 09:00');
  });
  it('monta o link do lead', () => {
    expect(callbackUrl({ conversationId: 'c1', cardId: 'k', pipelineId: 'p' })).toBe('/inbox?conversationId=c1');
    expect(callbackUrl({ conversationId: null, cardId: 'k1', pipelineId: 'p1' })).toBe('/pipelines/p1?card=k1');
  });
});
