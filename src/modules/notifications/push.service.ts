import { Injectable, Logger } from '@nestjs/common';
import * as webpush from 'web-push';
import { PrismaService } from '../../database/prisma.service';

/**
 * WEB PUSH (navegador/celular, mesmo com a aba do Kortia fechada).
 *
 * Chaves VAPID vêm do ambiente — nunca do código:
 *   VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT (ex.: mailto:contato@empresa.com)
 * Gere uma vez com: npx web-push generate-vapid-keys
 * Sem as chaves, o push fica desligado (o sino continua funcionando).
 *
 * Inscrição: o front registra o service worker (/sw.js), assina com a chave
 * pública (GET /notifications/push/public-key) e envia a inscrição
 * (POST /notifications/push/subscribe). Inscrições expiradas (404/410) são
 * apagadas no primeiro envio que falhar.
 */
@Injectable()
export class PushService {
  private readonly logger = new Logger(PushService.name);
  private enabled: boolean;
  readonly publicKey: string | null;

  constructor(private readonly prisma: PrismaService) {
    const pub = process.env.VAPID_PUBLIC_KEY?.trim();
    const priv = process.env.VAPID_PRIVATE_KEY?.trim();
    const subject = process.env.VAPID_SUBJECT?.trim() || 'mailto:suporte@kortiacrm.com.br';
    this.enabled = !!(pub && priv);
    this.publicKey = pub || null;
    if (this.enabled) {
      try {
        webpush.setVapidDetails(subject, pub!, priv!);
      } catch (e: any) {
        this.logger.error(`VAPID inválido — push desligado: ${e?.message ?? e}`);
        this.enabled = false;
      }
    } else {
      this.logger.warn('Web push desligado: defina VAPID_PUBLIC_KEY e VAPID_PRIVATE_KEY');
    }
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  /** Salva (ou atualiza) a inscrição do navegador do usuário. Idempotente pelo endpoint. */
  async subscribe(userId: string, sub: { endpoint?: string; keys?: { p256dh?: string; auth?: string } }, userAgent?: string) {
    const endpoint = String(sub?.endpoint ?? '');
    const p256dh = String(sub?.keys?.p256dh ?? '');
    const auth = String(sub?.keys?.auth ?? '');
    if (!/^https:\/\//.test(endpoint) || !p256dh || !auth) {
      throw new Error('Inscrição de push inválida');
    }
    await this.prisma.pushSubscription.upsert({
      where: { endpoint },
      create: { userId, endpoint, p256dhKey: p256dh, authKey: auth, userAgent: userAgent?.slice(0, 300) ?? null },
      update: { userId, p256dhKey: p256dh, authKey: auth, userAgent: userAgent?.slice(0, 300) ?? null },
    });
    return { ok: true };
  }

  async unsubscribe(userId: string, endpoint: string) {
    await this.prisma.pushSubscription.deleteMany({ where: { userId, endpoint } });
    return { ok: true };
  }

  /**
   * Envia para todos os navegadores do usuário. Nunca lança: falha de push
   * não pode derrubar a entrega da notificação no sino.
   * Ex.: sendToUser(id, { title: 'Rechamada agora', body: 'Maria Souza · 14:30', url: '/inbox?c=…', tag: 'callback:abc' })
   */
  async sendToUser(userId: string, payload: { title: string; body: string; url?: string; tag?: string }): Promise<number> {
    if (!this.enabled) return 0;
    const subs = await this.prisma.pushSubscription.findMany({ where: { userId } });
    let sent = 0;
    for (const s of subs) {
      try {
        await webpush.sendNotification(
          { endpoint: s.endpoint, keys: { p256dh: s.p256dhKey, auth: s.authKey } },
          JSON.stringify(payload),
          { TTL: 3600, urgency: 'high' },
        );
        sent++;
      } catch (e: any) {
        const code = e?.statusCode;
        if (code === 404 || code === 410) {
          await this.prisma.pushSubscription.delete({ where: { id: s.id } }).catch(() => undefined);
        } else {
          this.logger.warn(`push falhou user=${userId} status=${code ?? '?'}: ${e?.body ?? e?.message ?? e}`);
        }
      }
    }
    return sent;
  }
}
