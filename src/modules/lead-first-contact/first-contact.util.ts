/**
 * 1º CONTATO AUTOMÁTICO de leads de formulário (LP / Lead Ads) — regras puras.
 *
 * Lead que só preenche o formulário (não clica no WhatsApp da LP) nasce sem
 * conversa e, sem isto, depende do vendedor chamar à mão. Depois de uma
 * carência (padrão 10 min, para quem ia clicar no WhatsApp clicar), o Kortia
 * abre a conversa no WhatsApp OFICIAL e envia um modelo aprovado pela Meta:
 *   {{1}} = primeiro nome do cliente · {{2}} = primeiro nome da vendedora
 *
 * Config em organization.settings.autoFirstContact:
 *   { enabled, delayMinutes, channelId, templateId, toStageId }
 * Estado por card em cards.metadata.firstContact:
 *   { status: 'processando'|'enviado'|'pulado'|'erro', motivo?, at, ... }
 */

export interface FirstContactConfig {
  enabled: boolean;
  /** Minutos depois do formulário antes de enviar (1–120). */
  delayMinutes: number;
  /** Canal WhatsApp Oficial padrão. */
  channelId: string | null;
  /** Modelo aprovado (whatsapp_templates.id). */
  templateId: string | null;
  /** Etapa para onde o card vai depois do envio (mesmo funil do card); null = não move. */
  toStageId: string | null;
}

export const DEFAULT_FIRST_CONTACT: FirstContactConfig = {
  enabled: false,
  delayMinutes: 10,
  channelId: null,
  templateId: null,
  toStageId: null,
};

/** Só leads criados nas últimas N horas (ligar o recurso não dispara para a carteira antiga). */
export const MAX_AGE_HOURS = 48;
/** Envios por minuto por empresa (espaça a fila da abertura do expediente). */
export const PER_RUN = 5;

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** Normaliza/valida a config vinda da tela. Lança Error com mensagem para o usuário. */
export function sanitizeFirstContactConfig(raw: any): FirstContactConfig {
  const delay = raw?.delayMinutes == null || raw?.delayMinutes === '' ? 10 : Number(raw.delayMinutes);
  if (!Number.isInteger(delay) || delay < 1 || delay > 120) throw new Error('A carência deve ser de 1 a 120 minutos');
  const cfg: FirstContactConfig = {
    enabled: raw?.enabled === true,
    delayMinutes: delay,
    channelId: str(raw?.channelId),
    templateId: str(raw?.templateId),
    toStageId: str(raw?.toStageId),
  };
  if (cfg.enabled && (!cfg.channelId || !cfg.templateId)) {
    throw new Error('Para ligar, escolha o WhatsApp Oficial e o modelo de mensagem');
  }
  return cfg;
}

/** Lê a config salva (tolerante: valores inválidos voltam ao padrão, desligada). */
export function readFirstContactConfig(settings: unknown): FirstContactConfig {
  try {
    return sanitizeFirstContactConfig((settings as any)?.autoFirstContact ?? {});
  } catch {
    return { ...DEFAULT_FIRST_CONTACT };
  }
}

/**
 * Origem de formulário? LP ("LP_nova", "landing_page"…) e Lead Ads do Facebook.
 * Ex.: isFormSource('LP_nova') → true; isFormSource('whatsapp') → false.
 */
export function isFormSource(source: unknown): boolean {
  const s = String(source ?? '').toLowerCase();
  return s.startsWith('lp') || s.includes('landing') || s.includes('leadads') || s.includes('lead_ads');
}

/** Primeiro nome "apresentável": "RICARDO gabriel" → "Ricardo"; vazio/número → null. */
export function firstName(name: unknown): string | null {
  const w = String(name ?? '').trim().split(/\s+/)[0] ?? '';
  if (!w || /\d/.test(w) || w.length < 2) return null;
  return w.charAt(0).toLocaleUpperCase('pt-BR') + w.slice(1).toLocaleLowerCase('pt-BR');
}

/** Valores das variáveis do modelo: {{1}} cliente, {{2}} vendedora (com fallback — a Meta recusa parâmetro vazio). */
export function templateParams(clienteNome: unknown, vendedoraNome: unknown): string[] {
  return [firstName(clienteNome) ?? 'tudo bem', firstName(vendedoraNome) ?? 'equipe'];
}

/** Quantas variáveis {{n}} o corpo usa. Ex.: "Olá {{1}}, sou {{2}}" → 2. */
export function countVars(bodyText: string): number {
  return Math.max(0, ...[...String(bodyText ?? '').matchAll(/\{\{(\d+)\}\}/g)].map((m) => Number(m[1])));
}

/** Texto final para guardar/mostrar no chat. */
export function renderBody(bodyText: string, params: string[]): string {
  return String(bodyText ?? '').replace(/\{\{(\d+)\}\}/g, (_m, n) => params[Number(n) - 1] ?? '');
}

/**
 * Corpo `template` da Cloud API.
 * Ex.: templatePayload('primeiro_contato_lp', 'pt_BR', ['Ricardo', 'Gabriella'], 2) →
 *   { name, language: { code: 'pt_BR' }, components: [{ type: 'body', parameters: [{type:'text',text:'Ricardo'}, …] }] }
 */
export function templatePayload(metaName: string, language: string, params: string[], nVars: number) {
  return {
    name: metaName,
    language: { code: language || 'pt_BR' },
    ...(nVars > 0
      ? { components: [{ type: 'body', parameters: params.slice(0, nVars).map((p) => ({ type: 'text', text: p })) }] }
      : {}),
  };
}

/** Nome do modelo no padrão da Meta (snake_case sem acento). */
export function toMetaName(name: string): string {
  return name
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '');
}

/**
 * Escolhe o WhatsApp Oficial: o número que a LP mostrou ao lead (numero_whatsapp)
 * quando ele casa com um canal oficial (telefone no config ou os 4 últimos dígitos
 * no nome, ex.: "WAPP Oficial - 1925"); senão o canal padrão da config.
 */
export function pickOfficialChannel(
  numeroLp: unknown,
  channels: Array<{ id: string; name: string; phone: string | null }>,
  defaultId: string | null,
): string | null {
  const digits = String(numeroLp ?? '').replace(/\D/g, '');
  if (digits.length >= 8) {
    const last8 = digits.slice(-8);
    const byPhone = channels.find((c) => (c.phone ?? '').replace(/\D/g, '').endsWith(last8));
    if (byPhone) return byPhone.id;
    const last4 = digits.slice(-4);
    const byName = channels.filter((c) => new RegExp(`(^|\\D)${last4}(\\D|$)`).test(c.name));
    if (byName.length === 1) return byName[0].id;
  }
  return defaultId && channels.some((c) => c.id === defaultId) ? defaultId : null;
}

export type SkipReason = 'lead_escreveu' | 'vendedor_chamou' | 'vendedor_mexeu' | 'sem_telefone';

/** Por que NÃO enviar (null = enviar). A ordem importa só para o motivo registrado. */
export function skipReason(s: { hasPhone: boolean; leadWrote: boolean; humanContacted: boolean; sellerMoved: boolean }): SkipReason | null {
  if (!s.hasPhone) return 'sem_telefone';
  if (s.leadWrote) return 'lead_escreveu';
  if (s.humanContacted) return 'vendedor_chamou';
  if (s.sellerMoved) return 'vendedor_mexeu';
  return null;
}
