'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { env } = require('./config/env');
const { openConversationsDb } = require('./conversations/db');
const { SessionStore } = require('./conversations/sessionStore');
const { GestBackClient } = require('./clients/gestBackClient');
const { BaileysTransport } = require('./transport/baileysTransport');
const { CloudApiTransport } = require('./transport/cloudApiTransport');
const { LlmRouter } = require('./llm/llmRouter');
const { ChatbotOrchestrator } = require('./agent/orchestrator');
const { createGatewayApp } = require('./gateway/server');

class TransportManager {
  constructor({ config, onIncomingMessage, cloudFetchImpl = null }) {
    this.config = config;
    this.onIncomingMessage = onIncomingMessage;
    this.cloudFetchImpl = cloudFetchImpl;
    /** @type {Map<number, import('./transport/transportInterface').WhatsAppTransport>} */
    this.transports = new Map();
  }

  createTransportForStore(storeId) {
    const mode = this.config.whatsappTransport;
    if (mode === 'cloud_api') {
      return new CloudApiTransport({
        storeId,
        phoneNumberId: this.config.metaPhoneNumberId,
        accessToken: this.config.metaAccessToken,
        onIncomingMessage: this.onIncomingMessage,
        minReplyIntervalMs: this.config.minReplyIntervalMs,
        ...(this.cloudFetchImpl ? { fetchImpl: this.cloudFetchImpl } : {}),
      });
    }
    return new BaileysTransport({
      storeId,
      authRootDir: this.config.authDir,
      onIncomingMessage: this.onIncomingMessage,
      minReplyIntervalMs: this.config.minReplyIntervalMs,
    });
  }

  async handleCloudWebhook(storeId, payload) {
    const numericId = Number(storeId);
    let transport = this.transports.get(numericId);
    if (!transport || !(transport instanceof CloudApiTransport)) {
      transport = new CloudApiTransport({
        storeId: numericId,
        phoneNumberId: this.config.metaPhoneNumberId,
        accessToken: this.config.metaAccessToken,
        onIncomingMessage: this.onIncomingMessage,
        minReplyIntervalMs: this.config.minReplyIntervalMs,
        ...(this.cloudFetchImpl ? { fetchImpl: this.cloudFetchImpl } : {}),
      });
      this.transports.set(numericId, transport);
    }
    return transport.handleWebhookPayload(payload);
  }

  async startStore(storeId) {
    const numericId = Number(storeId);
    if (this.config.whatsappTransport === 'disabled') {
      return {
        connected: false,
        status: 'DISABLED_BY_ENV',
        qrCodeDataUrl: null,
        phoneNumber: null,
        lastSeenAt: null,
      };
    }

    let transport = this.transports.get(numericId);
    if (transport) {
      const current = transport.getStatus();
      if (
        current.connected ||
        current.status === 'QR_READY' ||
        current.status === 'CONNECTING'
      ) {
        return current;
      }
      if (current.status === 'LOGGED_OUT') {
        await transport.stop({ clearAuth: true });
        this.transports.delete(numericId);
        transport = null;
      } else {
        await transport.stop({ clearAuth: false });
      }
    }

    if (!transport) {
      transport = this.createTransportForStore(numericId);
      this.transports.set(numericId, transport);
    }
    await transport.start();
    return transport.getStatus();
  }

  async stopStore(storeId, opts = {}) {
    const numericId = Number(storeId);
    const transport = this.transports.get(numericId);
    if (!transport) return;
    await transport.stop(opts);
    if (opts.clearAuth) {
      this.transports.delete(numericId);
    }
  }

  async stopAll() {
    for (const transport of this.transports.values()) {
      await transport.stop();
    }
  }

  getStatus(storeId) {
    const transport = this.transports.get(Number(storeId));
    if (!transport) {
      return {
        connected: false,
        status:
          this.config.whatsappTransport === 'disabled'
            ? 'DISABLED_BY_ENV'
            : 'DISCONNECTED',
        qrCodeDataUrl: null,
        phoneNumber: null,
        lastSeenAt: null,
      };
    }
    return transport.getStatus();
  }

  async sendText(storeId, phone, text) {
    const transport = this.transports.get(Number(storeId));
    if (!transport) {
      throw new Error(`Sessão WhatsApp da loja ${storeId} não iniciada.`);
    }
    await transport.sendText(phone, text);
  }

  countConnected() {
    let count = 0;
    for (const t of this.transports.values()) {
      if (t.getStatus().connected) count += 1;
    }
    return count;
  }
}

async function startChatbotService(
  customEnv = env,
  {
    orchestrator = null,
    llmClient = null,
    gestBackFetch = null,
    cloudFetchImpl = null,
  } = {}
) {
  const db = openConversationsDb(customEnv.sqliteDbPath);
  const sessionStore = new SessionStore(db, {
    sessionTtlMinutes: customEnv.sessionTtlMinutes,
    slidingWindowMessages: customEnv.slidingWindowMessages,
  });

  const gestBackClient = new GestBackClient({
    baseUrl: customEnv.gestBackUrl,
    storeTokens: customEnv.storeTokens,
    gatewaySecret: customEnv.gatewaySecret,
    timeoutMs: customEnv.gestBackTimeoutMs,
    ...(gestBackFetch ? { fetchImpl: gestBackFetch } : {}),
  });

  const llmRouter = new LlmRouter({
    providers: customEnv.llmProviders,
    ...(llmClient ? { client: llmClient } : {}),
    timeoutMs: customEnv.llmTimeoutMs,
    failoverTimeoutMs: customEnv.llmFailoverTimeoutMs,
    maxConcurrent: customEnv.llmMaxConcurrent,
    rateLimitRetryDelayMs: customEnv.llmRateLimitRetryDelayMs,
    maxTokens: customEnv.llmMaxTokens,
    temperature: customEnv.llmTemperature,
    modelTimeoutMs: customEnv.openrouterModelTimeoutMs,
    slowCooldownMs: customEnv.openrouterSlowCooldownMs,
    failureThreshold: customEnv.llmCbFailureThreshold,
    cooldownMs: customEnv.llmCbCooldownMs,
  });

  const activeOrchestrator =
    orchestrator ||
    new ChatbotOrchestrator({
      sessionStore,
      gestBackClient,
      llmRouter,
      turnTimeoutMs: Math.max(
        42000,
        (customEnv.openrouterModelTimeoutMs || 18000) * 2 + 6000
      ),
      dailyTurnsLimit: customEnv.dailyLlmTurnsLimit,
      strictGuidedFlow: true,
      enableKeywordRules: false,
    });

  const handleIncomingWhatsapp = async ({ storeId, phone, pushName, text }) => {
    const result = await activeOrchestrator.handleTurn({
      storeId,
      phone,
      customerName: pushName,
      text,
    });
    return result.reply;
  };

  const transportManager = new TransportManager({
    config: customEnv,
    onIncomingMessage: handleIncomingWhatsapp,
    cloudFetchImpl,
  });

  const app = createGatewayApp({
    gatewaySecret: customEnv.gatewaySecret,
    metaVerifyToken: customEnv.metaVerifyToken,
    metaAppSecret: customEnv.metaAppSecret,
    lgpdRetentionDays: customEnv.lgpdRetentionDays,
    llmProviders: customEnv.llmProviders,
    sessionStore,
    transportManager,
    gestBackClient,
    orchestrator: activeOrchestrator,
  });

  const server = await new Promise((resolve, reject) => {
    const srv = app.listen(customEnv.port, customEnv.host, () => resolve(srv));
    srv.once('error', reject);
  });

  // Agendador periódico LGPD (expurga conversas antigas conforme LGPD_RETENTION_DAYS)
  const purgeIntervalMs =
    Math.max(1, Number(customEnv.lgpdPurgeIntervalMinutes || 360)) * 60 * 1000;
  const lgpdTimer = setInterval(() => {
    try {
      sessionStore.purgeOlderThanDays(customEnv.lgpdRetentionDays);
    } catch (err) {
      console.warn('[chatbot-ia] falha no expurgo LGPD:', err.message);
    }
  }, purgeIntervalMs);
  lgpdTimer.unref?.();

  if (customEnv.whatsappTransport !== 'disabled') {
    const persistedStores =
      customEnv.whatsappTransport === 'baileys'
        ? discoverPersistedStoreIds(customEnv.authDir)
        : [];
    const storesToStart = [
      ...new Set([
        ...customEnv.autoStartStores.map((id) => String(id).trim()),
        ...persistedStores.map((id) => String(id)),
      ]),
    ].filter(Boolean);

    for (const storeId of storesToStart) {
      transportManager.startStore(storeId).catch((err) => {
        console.error(
          `[chatbot-ia] erro ao iniciar sessão WhatsApp da loja ${storeId}:`,
          err.message
        );
      });
    }
  }

  const close = async () => {
    clearInterval(lgpdTimer);
    await transportManager.stopAll();
    await new Promise((resolve) => server.close(() => resolve()));
    try {
      db.close();
    } catch (_) {}
  };

  return {
    app,
    server,
    db,
    sessionStore,
    gestBackClient,
    llmRouter,
    orchestrator: activeOrchestrator,
    transportManager,
    close,
  };
}

if (require.main === module) {
  process.on('unhandledRejection', (reason) => {
    console.error(
      '[chatbot-ia] unhandledRejection capturada (processo mantido ativo):',
      reason instanceof Error ? reason.stack || reason.message : reason
    );
  });
  process.on('uncaughtException', (err) => {
    console.error(
      '[chatbot-ia] uncaughtException capturada (processo mantido ativo):',
      err?.stack || err?.message || err
    );
  });

  startChatbotService()
    .then((runtime) => {
      const addr = runtime.server.address();
      console.log(
        `[chatbot-ia] gateway interno escutando em http://${addr.address}:${addr.port} | transporte=${env.whatsappTransport} | provedores=${env.llmProviders.map((p) => p.name).join('->')}`
      );

      const shutdown = async (signal) => {
        console.log(`[chatbot-ia] encerrando (${signal})...`);
        await runtime.close();
        process.exit(0);
      };

      process.once('SIGINT', () => shutdown('SIGINT'));
      process.once('SIGTERM', () => shutdown('SIGTERM'));
    })
    .catch((err) => {
      console.error('[chatbot-ia] falha fatal no boot:', err);
      process.exit(1);
    });
}

function discoverPersistedStoreIds(authDir) {
  if (!authDir || !fs.existsSync(authDir)) {
    return [];
  }
  const storeIds = [];
  let entries = [];
  try {
    entries = fs.readdirSync(authDir, { withFileTypes: true });
  } catch (_) {
    return [];
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const match = /^store-(\d+)$/.exec(entry.name);
    if (!match) continue;
    const storeId = Number.parseInt(match[1], 10);
    if (!Number.isFinite(storeId) || storeId <= 0) continue;

    const credsPath = path.join(authDir, entry.name, 'creds.json');
    if (!fs.existsSync(credsPath)) continue;

    try {
      const raw = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
      const creds = raw?.creds || raw;
      if (creds?.registered === true || Boolean(creds?.me?.id)) {
        storeIds.push(storeId);
      }
    } catch (_) {
      // Ignora pasta incompleta ou corrompida
    }
  }

  return storeIds.sort((a, b) => a - b);
}

module.exports = {
  startChatbotService,
  TransportManager,
  discoverPersistedStoreIds,
};
