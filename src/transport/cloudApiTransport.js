'use strict';

const crypto = require('node:crypto');
const { WhatsAppTransport, normalizePhoneDigits } = require('./transportInterface');

function extractTextFromCloudMessage(msg) {
  if (!msg || typeof msg !== 'object') return '';
  if (msg.type === 'text' && typeof msg.text?.body === 'string') {
    return msg.text.body;
  }
  if (msg.type === 'button' && typeof msg.button?.text === 'string') {
    return msg.button.text;
  }
  if (msg.type === 'interactive') {
    if (typeof msg.interactive?.button_reply?.title === 'string') {
      return msg.interactive.button_reply.title;
    }
    if (typeof msg.interactive?.list_reply?.title === 'string') {
      return msg.interactive.list_reply.title;
    }
  }
  return '';
}

/**
 * Valida a assinatura `X-Hub-Signature-256: sha256=<hex>` enviada pela Meta nos webhooks.
 */
function verifyMetaWebhookSignature(rawBodyBuffer, signatureHeader, appSecret) {
  if (!appSecret) return true;
  const header = String(signatureHeader || '').trim();
  if (!header.startsWith('sha256=')) return false;

  const expectedHex = crypto
    .createHmac('sha256', String(appSecret))
    .update(rawBodyBuffer)
    .digest('hex');
  const expectedBuf = Buffer.from(`sha256=${expectedHex}`, 'utf8');
  const providedBuf = Buffer.from(header, 'utf8');

  if (expectedBuf.length !== providedBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

/**
 * Extrai mensagens de entrada do payload oficial da WhatsApp Cloud API (`object: "whatsapp_business_account"`).
 */
function parseCloudWebhookMessages(payload) {
  if (!payload || payload.object !== 'whatsapp_business_account') {
    return [];
  }

  const extracted = [];
  const entries = Array.isArray(payload.entry) ? payload.entry : [];

  for (const entry of entries) {
    const changes = Array.isArray(entry?.changes) ? entry.changes : [];
    for (const change of changes) {
      const value = change?.value;
      if (!value || !Array.isArray(value.messages)) continue;

      const phoneNumberId = value.metadata?.phone_number_id
        ? String(value.metadata.phone_number_id)
        : null;
      const contacts = Array.isArray(value.contacts) ? value.contacts : [];

      for (const msg of value.messages) {
        const text = extractTextFromCloudMessage(msg).trim();
        const phone = normalizePhoneDigits(msg?.from || '');
        if (!text || !phone) continue;

        const matchingContact = contacts.find(
          (c) => normalizePhoneDigits(c?.wa_id || '') === phone
        );
        const pushName = matchingContact?.profile?.name || null;

        extracted.push({
          messageId: msg.id || null,
          phoneNumberId,
          phone,
          pushName,
          text,
        });
      }
    }
  }

  return extracted;
}

/**
 * Transporte oficial da WhatsApp Cloud API (Meta Graph API) — Fase F6 (`IA-23`).
 * Implementa a mesma interface `WhatsAppTransport` do Baileys para que o agente,
 * as 8 tools e os guardrails funcionem sem alterar uma única linha.
 */
class CloudApiTransport extends WhatsAppTransport {
  /**
   * @param {{
   *   storeId: number|string,
   *   phoneNumberId?: string,
   *   accessToken?: string,
   *   graphApiVersion?: string,
   *   onIncomingMessage?: Function,
   *   minReplyIntervalMs?: number,
   *   fetchImpl?: typeof fetch
   * }} options
   */
  constructor(options) {
    super(options);
    this.phoneNumberId = options.phoneNumberId || '';
    this.accessToken = options.accessToken || '';
    this.graphApiVersion = options.graphApiVersion || 'v21.0';
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.connected = Boolean(this.phoneNumberId && this.accessToken);
    this.lastSeenAt = null;
  }

  async start() {
    this.connected = Boolean(this.phoneNumberId && this.accessToken);
    if (this.connected) {
      this.lastSeenAt = new Date().toISOString();
    }
  }

  async stop() {
    this.connected = false;
  }

  async sendText(phone, text) {
    if (!this.phoneNumberId || !this.accessToken) {
      throw new Error(
        'CloudApiTransport sem credenciais (META_PHONE_NUMBER_ID / META_ACCESS_TOKEN).'
      );
    }
    await this.enforceAntiBanDelay(phone);
    const to = normalizePhoneDigits(phone);
    const url = `https://graph.facebook.com/${this.graphApiVersion}/${this.phoneNumberId}/messages`;

    const res = await this.fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to,
        type: 'text',
        text: { body: String(text) },
      }),
    });

    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Cloud API respondeu HTTP ${res.status}: ${body}`);
    }
    this.lastSeenAt = new Date().toISOString();
  }

  /**
   * Processa payload de webhook da Meta, executa o agente (`onIncomingMessage`)
   * e envia a resposta de volta pela Cloud API.
   */
  async handleWebhookPayload(payload) {
    const incomingList = parseCloudWebhookMessages(payload);
    const replies = [];

    for (const item of incomingList) {
      this.lastSeenAt = new Date().toISOString();
      if (typeof this.onIncomingMessage !== 'function') continue;

      const reply = await this.onIncomingMessage({
        storeId: this.storeId,
        phone: item.phone,
        pushName: item.pushName,
        text: item.text,
      });

      if (reply && String(reply).trim()) {
        const cleanReply = String(reply).trim();
        if (this.connected) {
          await this.sendText(item.phone, cleanReply);
        }
        replies.push({ phone: item.phone, reply: cleanReply });
      }
    }

    return {
      processed: incomingList.length,
      replies,
    };
  }

  getStatus() {
    return {
      connected: this.connected,
      status: this.connected ? 'CLOUD_API_READY' : 'NOT_CONFIGURED',
      qrCodeDataUrl: null,
      phoneNumber: this.phoneNumberId || null,
      lastSeenAt: this.lastSeenAt,
    };
  }
}

module.exports = {
  CloudApiTransport,
  parseCloudWebhookMessages,
  verifyMetaWebhookSignature,
};
