/**
 * Componentes do modelo no formato que a Meta aceita na submissão
 * (POST /{waba}/message_templates). Corrige o que fazia a Meta recusar:
 *  - variável {{n}} no corpo/cabeçalho SEM exemplo → a Meta exige `example`;
 *  - botão sem texto (linha vazia no editor) → removido;
 *  - BODY ausente → criado a partir do bodyText.
 *
 * Ex.: [{ type: 'BODY', text: 'Olá, {{1}}! Aqui é a {{2}}.' }, { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: '' }] }]
 *   → [{ type: 'BODY', text: 'Olá, {{1}}! Aqui é a {{2}}.', example: { body_text: [['Ricardo', 'Gabriella']] } }]
 */

/** Valores de exemplo por posição ({{1}}, {{2}}, …) — realistas para a revisão da Meta. */
export const EXEMPLOS = ['Ricardo', 'Gabriella', '15/12', 'R$ 1.200,00', 'organizador de gaveta', '#11872', 'Armazém Decora', 'amanhã'];

export function varsIn(text: unknown): number {
  return Math.max(0, ...[...String(text ?? '').matchAll(/\{\{(\d+)\}\}/g)].map((m) => Number(m[1])));
}

const exemplos = (n: number) => Array.from({ length: n }, (_, i) => EXEMPLOS[i] ?? `exemplo ${i + 1}`);

export function metaComponents(raw: unknown, bodyText: string): any[] {
  const list = (Array.isArray(raw) ? raw : []).filter((c) => c && typeof c === 'object') as any[];
  const out: any[] = [];
  let hasBody = false;
  for (const c of list) {
    const type = String(c.type ?? '').toUpperCase();
    if (type === 'BODY') {
      hasBody = true;
      const text = String(c.text ?? bodyText ?? '').trim();
      const n = varsIn(text);
      const comp: any = { type: 'BODY', text };
      if (n > 0) comp.example = c.example?.body_text?.[0]?.length >= n ? c.example : { body_text: [exemplos(n)] };
      out.push(comp);
    } else if (type === 'HEADER') {
      const format = String(c.format ?? 'TEXT').toUpperCase();
      if (format !== 'TEXT') {
        out.push(c);
        continue;
      }
      const text = String(c.text ?? '').trim();
      if (!text) continue;
      const comp: any = { type: 'HEADER', format: 'TEXT', text };
      if (varsIn(text) > 0) comp.example = c.example?.header_text?.length ? c.example : { header_text: [EXEMPLOS[0]] };
      out.push(comp);
    } else if (type === 'FOOTER') {
      const text = String(c.text ?? '').trim();
      if (text) out.push({ type: 'FOOTER', text });
    } else if (type === 'BUTTONS') {
      const buttons = (Array.isArray(c.buttons) ? c.buttons : []).filter((b: any) => String(b?.text ?? '').trim());
      if (buttons.length) out.push({ type: 'BUTTONS', buttons: buttons.map((b: any) => ({ ...b, text: String(b.text).trim() })) });
    } else {
      out.push(c);
    }
  }
  if (!hasBody) {
    const text = String(bodyText ?? '').trim();
    const n = varsIn(text);
    out.unshift({ type: 'BODY', text, ...(n > 0 ? { example: { body_text: [exemplos(n)] } } : {}) });
  }
  return out;
}

/**
 * O modelo existe na Meta? Só os enviados por nós (externalId), sincronizados
 * ou de seed. Manual sem externalId existe só no Kortia — a Meta recusa o envio.
 */
export function existsAtMeta(t: { externalId: string | null; source: string }): boolean {
  return !!t.externalId || t.source === 'META_SYNC' || t.source === 'SEED';
}
