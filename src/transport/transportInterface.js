'use strict';

function normalizePhoneDigits(rawPhoneOrJid) {
  const withoutDomain = String(rawPhoneOrJid || '').split('@')[0].split(':')[0];
  return withoutDomain.replace(/\D+/g, '');
}

function toWhatsappJid(rawPhone) {
  const digits = normalizePhoneDigits(rawPhone);
  if (!digits) {
    throw new Error('Número de telefone inválido para envio WhatsApp.');
  }
  return `${digits}@s.whatsapp.net`;
}

/**
 * Contrato base para transportes de WhatsApp (`BaileysTransport` e `CloudApiTransport`).
 * Permite trocar Baileys pela API Oficial da Meta (F6) sem mudar uma linha do agente.
 */
class WhatsAppTransport {
  /**
   * @param {{
   *   storeId: number|string,
   *   onIncomingMessage?: (msg: { storeId: number, phone: string, pushName: string|null, text: string }) => Promise<string|null>,
   *   minReplyIntervalMs?: number
   * }} options
   */
  constructor(options) {
    this.storeId = Number(options.storeId);
    this.onIncomingMessage = options.onIncomingMessage || null;
    this.minReplyIntervalMs = options.minReplyIntervalMs ?? 1200;
    this.lastSentByPhone = new Map();
  }

  async enforceAntiBanDelay(phone) {
    const key = normalizePhoneDigits(phone);
    const lastSent = this.lastSentByPhone.get(key) || 0;
    const elapsed = Date.now() - lastSent;
    if (elapsed < this.minReplyIntervalMs) {
      await new Promise((resolve) =>
        setTimeout(resolve, this.minReplyIntervalMs - elapsed)
      );
    }
    this.lastSentByPhone.set(key, Date.now());
  }

  async start() {
    throw new Error('Método start() deve ser implementado pela subclasse.');
  }

  async stop() {
    throw new Error('Método stop() deve ser implementado pela subclasse.');
  }

  // eslint-disable-next-line no-unused-vars
  async sendText(phone, text) {
    throw new Error('Método sendText() deve ser implementado pela subclasse.');
  }

  getStatus() {
    return {
      connected: false,
      status: 'DISCONNECTED',
      qrCodeDataUrl: null,
      phoneNumber: null,
      lastSeenAt: null,
    };
  }
}

module.exports = {
  WhatsAppTransport,
  normalizePhoneDigits,
  toWhatsappJid,
};
