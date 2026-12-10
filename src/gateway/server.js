'use strict';

const crypto = require('node:crypto');
const express = require('express');
const { verifyMetaWebhookSignature } = require('../transport/cloudApiTransport');

function timingSafeSecretEquals(expected, provided) {
  const a = Buffer.from(String(expected || ''), 'utf8');
  const b = Buffer.from(String(provided || ''), 'utf8');
  if (a.length === 0 || a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

function buildStatusNotificationText({ orderId, status, customerName }) {
  const greeting = customerName ? `Olá, ${customerName}! ` : 'Olá! ';
  const normalized = String(status || '').toUpperCase();

  switch (normalized) {
    case 'PENDENTE':
      return `${greeting}Recebemos o seu pedido #${orderId} e ele já está aguardando confirmação da loja.`;
    case 'ABERTO':
    case 'EM_PREPARO':
      return `${greeting}Boa notícia! O seu pedido #${orderId} já está *em preparo* 🍔🔥`;
    case 'EM_ROTA':
      return `${greeting}O seu pedido #${orderId} *saiu para entrega*! 🛵💨 Fique de olho!`;
    case 'CONCLUIDO':
      return `${greeting}O seu pedido #${orderId} foi *concluído*! Bom apetite e obrigado pela preferência 😊`;
    case 'CANCELADO':
      return `${greeting}O seu pedido #${orderId} foi *cancelado*. Se precisar de ajuda, fale conosco por aqui.`;
    default:
      return `${greeting}Atualização do seu pedido #${orderId}: *${normalized}*.`;
  }
}

/**
 * Cria o servidor Express do gateway interno (`gest-back -> chatbot-ia`).
 * Protegido pelo header `X-Chatbot-Secret` (comparação timing-safe).
 *
 * @param {{
 *   gatewaySecret: string,
 *   llmProviders?: Array<{ name: string }>,
 *   sessionStore: import('../conversations/sessionStore').SessionStore,
 *   transportManager: {
 *     getStatus: (storeId: number) => object,
 *     startStore?: (storeId: number) => Promise<object>,
 *     stopStore?: (storeId: number, opts?: object) => Promise<void>,
 *     sendText: (storeId: number, phone: string, text: string) => Promise<void>,
 *     countConnected: () => number
 *   },
 *   orchestrator?: {
 *     handleTurn: (params: object) => Promise<object>
 *   } | null
 * }} deps
 */
function createGatewayApp(deps) {
  const app = express();
  app.disable('x-powered-by');
  app.use(
    express.json({
      limit: '128kb',
      verify: (req, _res, buf) => {
        req.rawBody = buf;
      },
    })
  );

  // ===== Webhooks Oficiais da WhatsApp Cloud API (Meta — F6 / IA-23) =====
  app.get('/webhook/whatsapp', (req, res) => {
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];

    if (
      mode === 'subscribe' &&
      deps.metaVerifyToken &&
      timingSafeSecretEquals(deps.metaVerifyToken, String(token || ''))
    ) {
      return res.status(200).send(String(challenge || ''));
    }
    return res.status(403).json({ error: 'FORBIDDEN' });
  });

  app.post('/webhook/whatsapp/:storeId', async (req, res) => {
    const storeId = Number.parseInt(req.params.storeId, 10);
    if (!Number.isFinite(storeId) || storeId <= 0) {
      return res.status(400).json({ error: 'VALIDATION' });
    }

    const sig = req.get('X-Hub-Signature-256') || '';
    if (
      deps.metaAppSecret &&
      !verifyMetaWebhookSignature(
        req.rawBody || Buffer.alloc(0),
        sig,
        deps.metaAppSecret
      )
    ) {
      return res
        .status(401)
        .json({ error: 'INVALID_SIGNATURE', message: 'Assinatura Meta inválida.' });
    }

    if (typeof deps.transportManager.handleCloudWebhook === 'function') {
      const outcome = await deps.transportManager.handleCloudWebhook(
        storeId,
        req.body
      );
      return res.status(200).json({ ok: true, ...outcome });
    }
    return res.status(200).json({ ok: true, processed: 0 });
  });

  app.use('/internal', (req, res, next) => {
    const provided = req.get('X-Chatbot-Secret') || '';
    if (!timingSafeSecretEquals(deps.gatewaySecret, provided)) {
      return res.status(401).json({
        error: 'UNAUTHORIZED',
        message: 'X-Chatbot-Secret inválido ou ausente.',
      });
    }
    return next();
  });

  // 1) Healthcheck interno (§5.2)
  app.get('/internal/health', (_req, res) => {
    const providers = Array.isArray(deps.llmProviders)
      ? deps.llmProviders.map((p) => p.name)
      : [];
    return res.status(200).json({
      ok: true,
      providers,
      activeSessions: deps.transportManager.countConnected(),
    });
  });

  // 2) Status / QR Code da sessão WhatsApp de uma loja (§5.2)
  app.get('/internal/session/:storeId', (req, res) => {
    const storeId = Number.parseInt(req.params.storeId, 10);
    if (!Number.isFinite(storeId) || storeId <= 0) {
      return res
        .status(400)
        .json({ error: 'VALIDATION', message: 'storeId inválido.' });
    }
    const status = deps.transportManager.getStatus(storeId);
    return res.status(200).json({
      connected: Boolean(status.connected),
      status: status.status || 'DISCONNECTED',
      qrCodeDataUrl: status.qrCodeDataUrl || null,
      phoneNumber: status.phoneNumber || null,
      lastSeenAt: status.lastSeenAt || null,
    });
  });

  // Iniciar / parear sessão WhatsApp sob demanda
  app.post('/internal/session/:storeId/start', async (req, res) => {
    const storeId = Number.parseInt(req.params.storeId, 10);
    if (!Number.isFinite(storeId) || storeId <= 0) {
      return res
        .status(400)
        .json({ error: 'VALIDATION', message: 'storeId inválido.' });
    }
    try {
      if (req.body?.storeToken && deps.gestBackClient) {
        deps.gestBackClient.setStoreToken(storeId, req.body.storeToken);
      }
      if (typeof deps.transportManager.startStore === 'function') {
        const status = await deps.transportManager.startStore(storeId);
        return res.status(200).json(status);
      }
      return res.status(200).json(deps.transportManager.getStatus(storeId));
    } catch (err) {
      return res
        .status(500)
        .json({ error: 'SESSION_START_FAILED', message: err.message });
    }
  });

  // Desconectar sessão WhatsApp sob demanda
  app.post('/internal/session/:storeId/stop', async (req, res) => {
    const storeId = Number.parseInt(req.params.storeId, 10);
    if (!Number.isFinite(storeId) || storeId <= 0) {
      return res
        .status(400)
        .json({ error: 'VALIDATION', message: 'storeId inválido.' });
    }
    if (typeof deps.transportManager.stopStore === 'function') {
      await deps.transportManager.stopStore(storeId, {
        clearAuth: Boolean(req.body?.clearAuth),
      });
    }
    return res.status(200).json(deps.transportManager.getStatus(storeId));
  });

  // Invalidação instantânea de cache em memória da loja (config/catálogo/taxas)
  app.post('/internal/cache/invalidate/:storeId', (req, res) => {
    const storeId = Number.parseInt(req.params.storeId, 10);
    if (!Number.isFinite(storeId) || storeId <= 0) {
      return res
        .status(400)
        .json({ error: 'VALIDATION', message: 'storeId inválido.' });
    }
    if (typeof deps.gestBackClient?.invalidateStoreCache === 'function') {
      deps.gestBackClient.invalidateStoreCache(storeId);
    }
    return res.status(200).json({ invalidated: true, storeId });
  });

  // Reset geral das sessões abertas da loja (acionado ao desligar a IA no painel)
  app.post('/internal/sessions/reset/:storeId', (req, res) => {
    const storeId = Number.parseInt(req.params.storeId, 10);
    if (!Number.isFinite(storeId) || storeId <= 0) {
      return res
        .status(400)
        .json({ error: 'VALIDATION', message: 'storeId inválido.' });
    }
    let closedCount = 0;
    if (typeof deps.sessionStore?.resetAllStoreSessions === 'function') {
      closedCount = deps.sessionStore.resetAllStoreSessions(storeId);
    }
    if (typeof deps.gestBackClient?.invalidateStoreCache === 'function') {
      deps.gestBackClient.invalidateStoreCache(storeId);
    }
    return res.status(200).json({ reset: true, storeId, closedCount });
  });

  // Expurgo imediato do endereço do cliente após impressão física do pedido
  app.post('/internal/order-purge-address', (req, res) => {
    const { storeId, orderId = null, customerPhone = null } = req.body || {};
    const numericStoreId = Number.parseInt(String(storeId ?? ''), 10);
    if (!Number.isFinite(numericStoreId) || numericStoreId <= 0) {
      return res
        .status(400)
        .json({ error: 'VALIDATION', message: 'storeId inválido.' });
    }
    let purged = false;
    if (typeof deps.sessionStore?.purgeOrderAddress === 'function') {
      purged = deps.sessionStore.purgeOrderAddress({
        storeId: numericStoreId,
        orderId,
        phone: customerPhone,
      });
    }
    return res.status(200).json({ purged });
  });

  // 3) Notificação de mudança de status do pedido (§5.2)
  app.post('/internal/order-status', async (req, res) => {
    const { storeId, customerPhone, orderId, status, customerName } =
      req.body || {};
    const numericStoreId = Number.parseInt(String(storeId ?? ''), 10);
    if (!Number.isFinite(numericStoreId) || !customerPhone || !orderId || !status) {
      return res.status(400).json({
        error: 'VALIDATION',
        message:
          'Campos obrigatórios: storeId, customerPhone, orderId e status.',
      });
    }

    const normalizedStatus = String(status).trim().toUpperCase();
    if (
      (normalizedStatus === 'CONCLUIDO' || normalizedStatus === 'CANCELADO') &&
      typeof deps.sessionStore?.closeOpenSessionByPhone === 'function'
    ) {
      try {
        deps.sessionStore.closeOpenSessionByPhone(
          numericStoreId,
          String(customerPhone)
        );
      } catch (_) {}
    }

    const messageText = buildStatusNotificationText({
      orderId,
      status,
      customerName,
    });

    try {
      await deps.transportManager.sendText(
        numericStoreId,
        String(customerPhone),
        messageText
      );
      return res.status(200).json({ sent: true, message: messageText });
    } catch (err) {
      return res.status(200).json({
        sent: false,
        reason: err.message || 'SESSION_NOT_CONNECTED',
        message: messageText,
      });
    }
  });

  // 4) Sandbox para o dono da loja testar antes de publicar (§5.2)
  app.post('/internal/sandbox/:storeId', async (req, res) => {
    const storeId = Number.parseInt(req.params.storeId, 10);
    const { sessionId = 'default', message = '', reset = false, storeToken = null } =
      req.body || {};

    if (!Number.isFinite(storeId) || storeId <= 0) {
      return res
        .status(400)
        .json({ error: 'VALIDATION', message: 'storeId inválido.' });
    }
    if (!String(message).trim() && !reset) {
      return res
        .status(400)
        .json({ error: 'VALIDATION', message: 'Mensagem vazia.' });
    }

    if (storeToken && deps.gestBackClient) {
      deps.gestBackClient.setStoreToken(storeId, storeToken);
    }

    const sandboxPhone = `sandbox:${String(sessionId).trim() || 'default'}`;

    if (deps.orchestrator && typeof deps.orchestrator.handleTurn === 'function') {
      const turnResult = await deps.orchestrator.handleTurn({
        storeId,
        phone: sandboxPhone,
        customerName: 'Cliente Sandbox',
        text: String(message),
        isSandbox: true,
        forceReset: Boolean(reset),
        storeToken,
      });
      return res.status(200).json(turnResult);
    }

    // Modo Echo da Fase 1 (enquanto o orchestrator da Fase 2 ainda não foi injetado)
    const session = deps.sessionStore.getOrCreateActiveSession({
      storeId,
      phone: sandboxPhone,
      customerName: 'Cliente Sandbox',
      isSandbox: true,
      forceReset: Boolean(reset),
    });

    if (reset && !String(message).trim()) {
      return res.status(200).json({
        reply: 'Sessão de teste reiniciada.',
        providerUsed: 'echo-f1',
        fallbackTriggered: false,
        draftCart: deps.sessionStore.getDraftCart(session.id),
        toolCalls: [],
      });
    }

    deps.sessionStore.appendMessage(session.id, 'user', String(message));
    const echoReply = `[Echo F1 - Loja ${storeId}] Recebido: "${String(message).trim()}"`;
    deps.sessionStore.appendMessage(
      session.id,
      'assistant',
      echoReply,
      'echo-f1'
    );

    return res.status(200).json({
      reply: echoReply,
      providerUsed: 'echo-f1',
      fallbackTriggered: false,
      draftCart: deps.sessionStore.getDraftCart(session.id),
      toolCalls: [],
    });
  });

  // 5) Rotas LGPD — Consentimento, Exportação, Eliminação por Titular e Expurgo TTL (IA-24)
  app.get('/internal/lgpd/:storeId/:phone/consent', (req, res) => {
    const storeId = Number.parseInt(req.params.storeId, 10);
    const phone = String(req.params.phone || '').trim();
    if (!Number.isFinite(storeId) || storeId <= 0 || !phone) {
      return res.status(400).json({ error: 'VALIDATION' });
    }
    const consent = deps.sessionStore.getConsent({ storeId, phone });
    return res.status(200).json(consent);
  });

  app.post('/internal/lgpd/:storeId/:phone/consent', (req, res) => {
    const storeId = Number.parseInt(req.params.storeId, 10);
    const phone = String(req.params.phone || '').trim();
    if (!Number.isFinite(storeId) || storeId <= 0 || !phone) {
      return res.status(400).json({ error: 'VALIDATION' });
    }
    const granted = req.body?.granted !== false;
    const consent = deps.sessionStore.recordConsent({
      storeId,
      phone,
      granted,
      source: req.body?.source || (granted ? 'whatsapp_opt_in' : 'whatsapp_opt_out'),
      termsVersion: req.body?.termsVersion || 'v1',
    });
    return res.status(200).json({ ok: true, consent });
  });

  app.get('/internal/lgpd/:storeId/:phone', (req, res) => {
    const storeId = Number.parseInt(req.params.storeId, 10);
    const phone = String(req.params.phone || '').trim();
    if (!Number.isFinite(storeId) || storeId <= 0 || !phone) {
      return res.status(400).json({ error: 'VALIDATION' });
    }
    const exported = deps.sessionStore.exportTitularData({ storeId, phone });
    return res.status(200).json(exported);
  });

  app.delete('/internal/lgpd/:storeId/:phone', (req, res) => {
    const storeId = Number.parseInt(req.params.storeId, 10);
    const phone = String(req.params.phone || '').trim();
    if (!Number.isFinite(storeId) || storeId <= 0 || !phone) {
      return res.status(400).json({ error: 'VALIDATION' });
    }
    const deleted = deps.sessionStore.deleteTitularData({ storeId, phone });
    return res.status(200).json({ ok: true, ...deleted });
  });

  app.post('/internal/lgpd/purge', (req, res) => {
    const maxAgeDays = Number.parseInt(
      String(req.body?.maxAgeDays ?? deps.lgpdRetentionDays ?? 30),
      10
    );
    const purgedSessions = deps.sessionStore.purgeOlderThanDays(
      Number.isFinite(maxAgeDays) && maxAgeDays > 0 ? maxAgeDays : 30
    );
    return res.status(200).json({ ok: true, purgedSessions });
  });

  return app;
}

module.exports = {
  createGatewayApp,
  buildStatusNotificationText,
  timingSafeSecretEquals,
};
