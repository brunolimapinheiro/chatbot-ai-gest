'use strict';

const fs = require('node:fs');
const path = require('node:path');
const pino = require('pino');
const QRCode = require('qrcode');
const {
  WhatsAppTransport,
  normalizePhoneDigits,
  toWhatsappJid,
} = require('./transportInterface');

function extractTextFromBaileysMessage(messageObj) {
  if (!messageObj) return '';
  if (typeof messageObj.conversation === 'string') {
    return messageObj.conversation;
  }
  if (typeof messageObj.extendedTextMessage?.text === 'string') {
    return messageObj.extendedTextMessage.text;
  }
  if (typeof messageObj.buttonsResponseMessage?.selectedDisplayText === 'string') {
    return messageObj.buttonsResponseMessage.selectedDisplayText;
  }
  if (typeof messageObj.listResponseMessage?.title === 'string') {
    return messageObj.listResponseMessage.title;
  }
  return '';
}

class BaileysTransport extends WhatsAppTransport {
  /**
   * @param {{
   *   storeId: number|string,
   *   authRootDir: string,
   *   onIncomingMessage?: Function,
   *   minReplyIntervalMs?: number,
   *   logger?: import('pino').Logger
   * }} options
   */
  constructor(options) {
    super(options);
    this.authDir = path.resolve(
      options.authRootDir,
      `store-${this.storeId}`
    );
    this.logger = options.logger || pino({ level: 'silent' });
    this.sock = null;
    this.stopping = false;
    this.reconnectTimer = null;
    /** @type {Map<string, number>} Deduplicação de eventos messages.upsert repetidos pelo WhatsApp/LID */
    this.processedMessageIds = new Map();
    this.state = {
      connected: false,
      status: 'DISCONNECTED',
      qrCodeDataUrl: null,
      phoneNumber: null,
      lastSeenAt: null,
    };
  }

  async loadBaileysModule() {
    const mod = await import('@whiskeysockets/baileys');
    return {
      makeWASocket: mod.default?.default || mod.default || mod.makeWASocket,
      useMultiFileAuthState: mod.useMultiFileAuthState,
      DisconnectReason: mod.DisconnectReason,
      fetchLatestBaileysVersion: mod.fetchLatestBaileysVersion,
    };
  }

  async start() {
    this.stopping = false;
    fs.mkdirSync(this.authDir, { recursive: true });

    const {
      makeWASocket,
      useMultiFileAuthState,
      DisconnectReason,
      fetchLatestBaileysVersion,
    } = await this.loadBaileysModule();

    const { state: authState, saveCreds } = await useMultiFileAuthState(
      this.authDir
    );

    let version;
    try {
      const latest = await fetchLatestBaileysVersion();
      version = latest.version;
    } catch (_) {
      version = undefined;
    }

    this.state.status = 'CONNECTING';
    this.sock = makeWASocket({
      ...(version ? { version } : {}),
      auth: authState,
      printQRInTerminal: false,
      logger: this.logger,
      markOnlineOnConnect: false,
      syncFullHistory: false,
    });

    this.sock.ev.on('creds.update', saveCreds);

    this.sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        try {
          this.state.qrCodeDataUrl = await QRCode.toDataURL(qr);
          this.state.status = 'QR_READY';
          this.state.connected = false;
        } catch (err) {
          console.warn('[baileys] erro ao converter QR Code:', err.message);
        }
      }

      if (connection === 'open') {
        this.state.connected = true;
        this.state.status = 'CONNECTED';
        this.state.qrCodeDataUrl = null;
        this.state.phoneNumber = normalizePhoneDigits(this.sock?.user?.id || '');
        this.state.lastSeenAt = new Date().toISOString();
        console.log(
          `[baileys] loja ${this.storeId} conectada (${this.state.phoneNumber || 'sem número'})`
        );
      } else if (connection === 'close') {
        this.state.connected = false;
        const statusCode =
          lastDisconnect?.error?.output?.statusCode ??
          lastDisconnect?.error?.statusCode;
        const loggedOut = statusCode === DisconnectReason?.loggedOut;

        if (loggedOut) {
          this.state.status = 'LOGGED_OUT';
          this.state.phoneNumber = null;
          console.warn(
            `[baileys] sessão da loja ${this.storeId} desconectada no celular (LOGGED_OUT).`
          );
          return;
        }

        this.state.status = 'RECONNECTING';
        if (!this.stopping) {
          clearTimeout(this.reconnectTimer);
          this.reconnectTimer = setTimeout(() => {
            this.start().catch((err) =>
              console.error(
                `[baileys] falha ao reconectar loja ${this.storeId}:`,
                err.message
              )
            );
          }, 4000);
        }
      }
    });

    this.sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify' || !Array.isArray(messages)) return;
      // Dispara cada mensagem em paralelo na ordem exata de chegada:
      // clientes diferentes não travam uns aos outros, enquanto o mesmo telefone
      // continua serializado no orchestrator (`storeId:phone`) e na fila FIFO do LLM.
      const tasks = messages.map((msg) => this._processIncomingMessage(msg));
      await Promise.allSettled(tasks);
    });
  }

  async _processIncomingMessage(msg) {
    if (!msg?.message || msg.key?.fromMe) return;
    const remoteJid = String(msg.key?.remoteJid || '');
    // Ignora grupos, newsletters e status@broadcast (disciplina anti-ban)
    if (
      !remoteJid.endsWith('@s.whatsapp.net') &&
      !remoteJid.endsWith('@lid')
    ) {
      return;
    }

    // Deduplicação por msg.key.id (evita processamento duplo em handshake PreKey/@lid do WhatsApp)
    const msgId = msg.key?.id ? String(msg.key.id) : '';
    if (msgId) {
      const nowMs = Date.now();
      const seenAt = this.processedMessageIds.get(msgId);
      if (seenAt && nowMs - seenAt < 5 * 60 * 1000) {
        return;
      }
      this.processedMessageIds.set(msgId, nowMs);
      if (this.processedMessageIds.size > 2000) {
        for (const [k, ts] of this.processedMessageIds.entries()) {
          if (nowMs - ts >= 5 * 60 * 1000 || this.processedMessageIds.size > 1500) {
            this.processedMessageIds.delete(k);
          }
        }
      }
    }

    const text = extractTextFromBaileysMessage(msg.message).trim();
    if (!text) return;

    const phone = normalizePhoneDigits(remoteJid);
    if (!phone) return;

    this.state.lastSeenAt = new Date().toISOString();

    if (typeof this.onIncomingMessage !== 'function') return;

    await this.sendPresenceSafe(remoteJid, 'composing');
    try {
      const reply = await this.onIncomingMessage({
        storeId: this.storeId,
        phone,
        pushName: msg.pushName || null,
        text,
      });
      if (reply && String(reply).trim()) {
        await this.sendText(phone, String(reply).trim(), remoteJid);
      } else {
        await this.sendPresenceSafe(remoteJid, 'paused');
      }
    } catch (err) {
      await this.sendPresenceSafe(remoteJid, 'paused');
      console.error(
        `[baileys] erro inesperado ao processar mensagem na loja ${this.storeId}:`,
        err.message
      );
    }
  }

  async sendPresenceSafe(jid, presence) {
    if (!this.sock || !this.state.connected || !jid) return;
    if (typeof this.sock.sendPresenceUpdate !== 'function') return;
    try {
      await this.sock.sendPresenceUpdate(presence, jid);
    } catch (_) {
      // Ignora falha de presença para nunca afetar a entrega da mensagem
    }
  }

  async sendText(phone, text, explicitJid = null) {
    if (!this.sock || !this.state.connected) {
      throw new Error(
        `Sessão WhatsApp da loja ${this.storeId} não está conectada.`
      );
    }
    const jid = explicitJid || toWhatsappJid(phone);
    await this.sendPresenceSafe(jid, 'composing');
    await this.enforceAntiBanDelay(phone);
    await this.sock.sendMessage(jid, { text: String(text) });
    await this.sendPresenceSafe(jid, 'paused');
    this.state.lastSeenAt = new Date().toISOString();
  }

  async stop({ clearAuth = false } = {}) {
    this.stopping = true;
    clearTimeout(this.reconnectTimer);
    if (this.sock) {
      try {
        this.sock.end(undefined);
      } catch (_) {}
      this.sock = null;
    }
    this.state.connected = false;
    this.state.qrCodeDataUrl = null;
    this.state.status = 'DISCONNECTED';

    if (clearAuth && fs.existsSync(this.authDir)) {
      fs.rmSync(this.authDir, { recursive: true, force: true });
    }
  }

  getStatus() {
    return { ...this.state };
  }
}

module.exports = {
  BaileysTransport,
  extractTextFromBaileysMessage,
};
