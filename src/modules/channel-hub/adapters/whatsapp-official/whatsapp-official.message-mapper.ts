import { Injectable } from '@nestjs/common';
import { ChannelType } from '@prisma/client';
import {
  NormalizedInboundMessage,
  NormalizedOutboundMessage,
  MessageContentType,
  StatusUpdate,
} from '../../ports/types';

@Injectable()
export class WhatsAppOfficialMessageMapper {
  normalizeInbound(
    message: Record<string, any>,
    contact: Record<string, any>,
  ): NormalizedInboundMessage | null {
    if (!message) return null;

    const result: NormalizedInboundMessage = {
      externalMessageId: message.id,
      externalContactId: message.from,
      contactName: contact?.profile?.name,
      contactPhone: message.from,
      channelType: ChannelType.WHATSAPP_OFFICIAL,
      timestamp: new Date(parseInt(message.timestamp, 10) * 1000),
      type: this.resolveContentType(message),
      content: this.extractContent(message),
      isForwarded: !!message.context?.forwarded,
      rawPayload: message,
    };

    if (message.context?.id) {
      result.replyTo = { externalMessageId: message.context.id };
    }

    // Click-to-WhatsApp: a 1ª mensagem após o clique no anúncio traz `referral`.
    const ref = message.referral;
    if (ref && (ref.ctwa_clid || ref.source_id)) {
      result.adReferral = {
        ctwaClid: ref.ctwa_clid ? String(ref.ctwa_clid) : undefined,
        sourceId: ref.source_id ? String(ref.source_id) : undefined,
        sourceType: ref.source_type ? String(ref.source_type) : undefined,
        sourceUrl: ref.source_url ? String(ref.source_url) : undefined,
        headline: ref.headline ? String(ref.headline) : undefined,
        body: ref.body ? String(ref.body) : undefined,
      };
    }

    return result;
  }

  /**
   * COEXISTENCE — mensagem que o lojista mandou pelo APP WhatsApp Business
   * (webhook smb_message_echoes). Vira uma mensagem OUTBOUND no inbox: o
   * contato é o destinatário (`to`), e `isEcho=true` faz o pipeline gravar
   * como saída (o operador vê no histórico o que foi digitado no app).
   */
  normalizeEcho(echo: Record<string, any>): NormalizedInboundMessage | null {
    if (!echo?.id || !echo?.to) return null;
    return {
      externalMessageId: echo.id,
      externalContactId: String(echo.to),
      contactPhone: String(echo.to),
      channelType: ChannelType.WHATSAPP_OFFICIAL,
      timestamp: new Date(parseInt(echo.timestamp, 10) * 1000),
      type: this.resolveContentType(echo),
      content: this.extractContent(echo),
      isEcho: true,
      rawPayload: echo,
    };
  }

  /**
   * COEXISTENCE — mensagem do histórico (webhook history). `threadUserPhone` é
   * o outro lado da conversa (id da thread). Se `from` == telefone do negócio,
   * é saída (isEcho); senão é entrada do cliente. `media_placeholder` (mídia
   * sem asset) é ignorado — o conteúdo real vem num webhook separado.
   */
  normalizeHistoryMessage(
    msg: Record<string, any>,
    threadUserPhone: string,
    businessPhone: string,
  ): NormalizedInboundMessage | null {
    if (!msg?.id || !msg?.from || msg.type === 'media_placeholder') return null;
    const isEcho = String(msg.from) === String(businessPhone);
    return {
      externalMessageId: msg.id,
      externalContactId: String(threadUserPhone),
      contactPhone: String(threadUserPhone),
      channelType: ChannelType.WHATSAPP_OFFICIAL,
      timestamp: new Date(parseInt(msg.timestamp, 10) * 1000),
      type: this.resolveContentType(msg),
      content: this.extractContent(msg),
      isEcho,
      rawPayload: msg,
    };
  }

  normalizeStatus(status: Record<string, any>): StatusUpdate | null {
    if (!status?.id) return null;

    const statusMap: Record<string, StatusUpdate['status']> = {
      sent: 'sent',
      delivered: 'delivered',
      read: 'read',
      failed: 'failed',
    };

    const mapped = statusMap[status.status];
    if (!mapped) return null;

    return {
      externalMessageId: status.id,
      status: mapped,
      timestamp: new Date(parseInt(status.timestamp, 10) * 1000),
      errorMessage: status.errors?.[0]?.message,
      // Custo real da Meta: categoria + se é cobrável. Antes era descartado.
      pricing: status.pricing
        ? {
            category: status.pricing.category,
            billable: status.pricing.billable,
            pricingModel: status.pricing.pricing_model,
          }
        : undefined,
      conversation: status.conversation
        ? {
            id: status.conversation.id,
            originType: status.conversation.origin?.type,
          }
        : undefined,
    };
  }

  denormalize(
    message: NormalizedOutboundMessage,
    contactExternalId: string,
  ): Record<string, any> {
    const base: Record<string, any> = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: contactExternalId,
    };
    // Meta Cloud API: replyTo vira `context.message_id` no payload top-level.
    // O WhatsApp do cliente renderiza nossa msg com a "bolha-resposta" sobre
    // a mensagem original, exatamente como uma reply nativa.
    // Nota: 'reaction' e 'template' não aceitam context — evitamos abaixo.
    if (message.replyTo?.externalMessageId) {
      base.context = { message_id: message.replyTo.externalMessageId };
    }

    // Preferir `id` (upload durável no /media da Meta, resolvido pelo adapter
    // antes do denormalize) em vez de `link` — por link a Meta re-busca a nossa
    // URL e, se ela sumir (retenção 45d / indisponível), o destinatário vê
    // "mídia não disponível". Fallback pro link quando não há id.
    const mediaId = (message.content as Record<string, any>).mediaId as
      | string
      | undefined;
    const mediaRef = (extra?: Record<string, any>) =>
      mediaId
        ? { id: mediaId, ...(extra ?? {}) }
        : { link: message.content.mediaUrl, ...(extra ?? {}) };

    switch (message.type) {
      case MessageContentType.TEXT:
        return { ...base, type: 'text', text: { body: message.content.text } };

      case MessageContentType.IMAGE:
        return {
          ...base,
          type: 'image',
          image: mediaRef({ caption: message.content.caption }),
        };

      case MessageContentType.AUDIO:
        return { ...base, type: 'audio', audio: mediaRef() };

      case MessageContentType.VIDEO:
        return {
          ...base,
          type: 'video',
          video: mediaRef({ caption: message.content.caption }),
        };

      case MessageContentType.DOCUMENT:
        return {
          ...base,
          type: 'document',
          document: mediaRef({
            filename: message.content.fileName,
            caption: message.content.caption,
          }),
        };

      case MessageContentType.STICKER:
        return { ...base, type: 'sticker', sticker: mediaRef() };

      case MessageContentType.LOCATION:
        return {
          ...base,
          type: 'location',
          location: {
            latitude: message.content.latitude,
            longitude: message.content.longitude,
          },
        };

      case MessageContentType.REACTION: {
        // Cloud API reaction NÃO aceita context — strip antes de enviar.
        const { context, ...withoutCtx } = base;
        void context;
        return {
          ...withoutCtx,
          type: 'reaction',
          reaction: {
            message_id: message.content.reaction?.targetMessageId,
            emoji: message.content.reaction?.emoji,
          },
        };
      }

      case MessageContentType.TEMPLATE: {
        // Templates HSM também não aceitam context.
        const { context, ...withoutCtx } = base;
        void context;
        return {
          ...withoutCtx,
          type: 'template',
          template: message.content as any,
        };
      }

      default:
        return { ...base, type: 'text', text: { body: message.content.text || '' } };
    }
  }

  private resolveContentType(msg: Record<string, any>): MessageContentType {
    const type = msg.type;
    const map: Record<string, MessageContentType> = {
      text: MessageContentType.TEXT,
      image: MessageContentType.IMAGE,
      audio: MessageContentType.AUDIO,
      video: MessageContentType.VIDEO,
      document: MessageContentType.DOCUMENT,
      sticker: MessageContentType.STICKER,
      location: MessageContentType.LOCATION,
      reaction: MessageContentType.REACTION,
      // Resposta de BOTÃO (de modelo = 'button'; de mensagem interativa =
      // 'interactive' button_reply/list_reply) vira TEXTO com o título do botão,
      // pra aparecer no chat ("Condição Especial") e contar como resposta do
      // cliente. Outros interativos seguem como INTERACTIVE.
      interactive:
        msg.interactive?.type === 'button_reply' || msg.interactive?.type === 'list_reply'
          ? MessageContentType.TEXT
          : MessageContentType.INTERACTIVE,
      button: MessageContentType.TEXT,
      template: MessageContentType.TEMPLATE,
    };
    return map[type] || MessageContentType.TEXT;
  }

  private extractContent(msg: Record<string, any>): NormalizedInboundMessage['content'] {
    switch (msg.type) {
      case 'text':
        return { text: msg.text?.body };
      case 'image':
        return {
          mediaId: msg.image?.id,
          mimeType: msg.image?.mime_type,
          caption: msg.image?.caption,
        };
      case 'audio':
        return {
          mediaId: msg.audio?.id,
          mimeType: msg.audio?.mime_type,
        };
      case 'video':
        return {
          mediaId: msg.video?.id,
          mimeType: msg.video?.mime_type,
          caption: msg.video?.caption,
        };
      case 'document':
        return {
          mediaId: msg.document?.id,
          mimeType: msg.document?.mime_type,
          fileName: msg.document?.filename,
          caption: msg.document?.caption,
        };
      case 'sticker':
        return {
          mediaId: msg.sticker?.id,
          mimeType: msg.sticker?.mime_type,
        };
      case 'location':
        return {
          latitude: msg.location?.latitude,
          longitude: msg.location?.longitude,
          text: msg.location?.name || msg.location?.address,
        };
      case 'reaction':
        return {
          reaction: {
            emoji: msg.reaction?.emoji,
            targetMessageId: msg.reaction?.message_id,
          },
        };
      case 'button':
        // Toque num botão de resposta rápida de MODELO:
        // { type: 'button', button: { text: 'Já Comprei', payload: 'Já Comprei' } }
        return {
          interactive: { type: 'template_button', buttonId: msg.button?.payload },
          text: msg.button?.text || msg.button?.payload || '[botão]',
        };
      case 'interactive':
        if (msg.interactive?.type === 'button_reply') {
          return {
            interactive: { type: 'button', buttonId: msg.interactive.button_reply?.id },
            text: msg.interactive.button_reply?.title,
          };
        }
        if (msg.interactive?.type === 'list_reply') {
          return {
            interactive: { type: 'list', listRowId: msg.interactive.list_reply?.id },
            text: msg.interactive.list_reply?.title,
          };
        }
        return { text: '[Interactive message]' };
      default:
        return { text: `[${msg.type || 'unknown'}]` };
    }
  }
}
