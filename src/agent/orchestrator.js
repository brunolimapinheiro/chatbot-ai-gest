'use strict';

const {
  hashPhoneForAudit,
  SuspiciousActivityTracker,
} = require('./guardrails');
const { DEFAULT_FALLBACK_REPLY } = require('./variable-configuration');
const {
  runPreTurnChecks,
  DEFAULT_HANDOFF_TEXT,
} = require('./orchestrator/preTurnChecks');
const { handleStrictGuidedMenu } = require('./orchestrator/guidedMenuFlow');
const { executeLlmTurn } = require('./orchestrator/llmTurnExecutor');

/**
 * Orquestrador principal do `chatbot-ia`:
 * - Serializa turnos por `storeId + phone` (`Map<key, Promise>`) sem risco de deadlock (`IA-18`).
 * - Executa `handleTurn` dentro de `try/catch` garantido (nunca lança exceção nem deixa cliente no vácuo).
 * - Coordena linearmente: `preTurnChecks` -> `guidedMenuFlow` -> cota diária -> `llmTurnExecutor`.
 */
class ChatbotOrchestrator {
  /**
   * @param {{
   *   sessionStore: import('../conversations/sessionStore').SessionStore,
   *   gestBackClient: import('../clients/gestBackClient').GestBackClient,
   *   llmRouter: import('../llm/llmRouter').LlmRouter,
   *   turnTimeoutMs?: number,
   *   dailyTurnsLimit?: number,
   *   strictGuidedFlow?: boolean,
   *   enableKeywordRules?: boolean
   * }} deps
   */
  constructor(deps) {
    this.sessionStore = deps.sessionStore;
    this.gestBackClient = deps.gestBackClient;
    this.llmRouter = deps.llmRouter;
    this.turnTimeoutMs = deps.turnTimeoutMs ?? 25000;
    this.dailyTurnsLimit = deps.dailyTurnsLimit ?? 1500;
    this.strictGuidedFlow = Boolean(deps.strictGuidedFlow);
    this.enableKeywordRules = deps.enableKeywordRules !== false;
    /** @type {Map<string, { category: string | null, page: number, hasMore: boolean }>} */
    this.catalogBrowseState = new Map();
    /** @type {Map<string, Promise<any>>} */
    this.phoneLocks = new Map();
    this.suspiciousTracker = new SuspiciousActivityTracker();
  }

  enqueueByPhone(lockKey, taskFn) {
    const previous = this.phoneLocks.get(lockKey) || Promise.resolve();
    const next = previous
      .catch(() => {})
      .then(() => taskFn())
      .finally(() => {
        if (this.phoneLocks.get(lockKey) === next) {
          this.phoneLocks.delete(lockKey);
        }
      });
    this.phoneLocks.set(lockKey, next);
    return next;
  }

  async loadStoreConfigSafe(storeId, storeToken = null) {
    try {
      const cfg = await this.gestBackClient.getStoreConfig(storeId, {
        storeToken,
      });
      return cfg && typeof cfg === 'object' ? cfg : { storeId, enabled: true };
    } catch (err) {
      const status = Number(err?.status);
      // 401 (token inválido/ausente), 402 (módulo whatsapp não contratado),
      // 403 (loja bloqueada/suspensa ou licença vencida) -> silencia o bot (0 tokens).
      if (status === 401 || status === 402 || status === 403) {
        console.warn(
          `[orchestrator] atendimento suspenso para loja=${storeId} (HTTP ${status}${err?.code ? ` ${err.code}` : ''}).`
        );
        return {
          storeId,
          storeName: 'Loja',
          enabled: false,
          blockedReason: err?.code || `HTTP_${status}`,
        };
      }

      return {
        storeId,
        storeName: 'Loja',
        enabled: true,
        tone: 'amigavel',
        handoffMessage: DEFAULT_HANDOFF_TEXT,
        keywordRules: [],
      };
    }
  }

  async emitSecurityEvents(storeId, phoneHash, events, provider, storeToken) {
    if (!Array.isArray(events) || events.length === 0) return;

    for (const ev of events) {
      await this.gestBackClient.recordSecurityEvent(
        storeId,
        {
          eventType: ev.eventType,
          severity: ev.severity === 'MEDIUM' ? 'MED' : ev.severity || 'MED',
          phoneHash,
          provider: ev.provider || provider || null,
          detail: ev.detail || '',
        },
        { storeToken }
      );
    }

    const triggeredRepeat = this.suspiciousTracker.recordAndCheck(
      storeId,
      phoneHash,
      events.length
    );
    if (triggeredRepeat) {
      await this.gestBackClient.recordSecurityEvent(
        storeId,
        {
          eventType: 'AI_SUSPICIOUS_REPEAT',
          severity: 'HIGH',
          phoneHash,
          provider: provider || null,
          detail: '5+ eventos de segurança IA em 10 minutos do mesmo número.',
        },
        { storeToken }
      );
    }
  }

  /**
   * Processa uma mensagem recebida no WhatsApp.
   * NUNCA lança exceção (`IA-18`).
   */
  async handleTurn({
    storeId,
    phone,
    customerName = null,
    text = '',
    forceReset = false,
    storeToken = null,
    now = new Date(),
  }) {
    const lockKey = `${storeId}:${phone}`;
    return this.enqueueByPhone(lockKey, () =>
      this._executeTurnSafe({
        storeId: Number(storeId),
        phone: String(phone || '').trim(),
        customerName,
        text: String(text || '').trim(),
        forceReset: Boolean(forceReset),
        storeToken,
        now,
      })
    );
  }

  async _executeTurnSafe(params) {
    const {
      storeId,
      phone,
      customerName,
      text,
      forceReset,
      storeToken,
      now,
    } = params;
    const phoneHash = hashPhoneForAudit(phone);

    try {
      let timeoutHandle = null;
      const timeoutPromise = new Promise((_, reject) => {
        timeoutHandle = setTimeout(
          () => reject(new Error('TURN_TIMEOUT_EXCEEDED')),
          this.turnTimeoutMs
        );
      });

      try {
        return await Promise.race([
          this._runTurnCore({
            storeId,
            phone,
            phoneHash,
            customerName,
            text,
            forceReset,
            storeToken,
            now,
          }),
          timeoutPromise,
        ]);
      } finally {
        clearTimeout(timeoutHandle);
      }
    } catch (err) {
      console.error(
        `[orchestrator] fallback acionado para loja=${storeId}:`,
        err.message
      );
      return {
        reply: DEFAULT_FALLBACK_REPLY,
        providerUsed: 'fallback',
        fallbackTriggered: true,
        draftCart: null,
        toolCalls: [],
      };
    }
  }

  async _runTurnCore({
    storeId,
    phone,
    phoneHash,
    customerName,
    text,
    forceReset,
    storeToken,
    now,
  }) {
    const session = this.sessionStore.getOrCreateActiveSession({
      storeId,
      phone,
      customerName,
      forceReset,
      now,
    });

    if (forceReset && !text) {
      return {
        reply: 'Conversa reiniciada! Como posso ajudar com seu pedido?',
        providerUsed: 'system',
        fallbackTriggered: false,
        draftCart: this.sessionStore.getDraftCart(session.id),
        toolCalls: [],
      };
    }

    const storeConfig = await this.loadStoreConfigSafe(storeId, storeToken);
    const emitEvents = this.emitSecurityEvents.bind(this);

    // 1. Checagens pré-IA (0 tokens): pausa, handoff, horário, guardrails e keyword rules
    const preCheckReply = await runPreTurnChecks({
      sessionStore: this.sessionStore,
      emitSecurityEvents: emitEvents,
      strictGuidedFlow: this.strictGuidedFlow,
      enableKeywordRules: this.enableKeywordRules,
      storeId,
      phoneHash,
      storeToken,
      storeConfig,
      session,
      text,
      now,
    });
    if (preCheckReply) return preCheckReply;

    // 2. Fluxo guiado em 3 etapas + navegação rápida de cardápio (0 tokens)
    if (this.strictGuidedFlow) {
      const guidedReply = await handleStrictGuidedMenu({
        sessionStore: this.sessionStore,
        gestBackClient: this.gestBackClient,
        catalogBrowseState: this.catalogBrowseState,
        session,
        storeId,
        storeToken,
        storeConfig,
        text,
        now,
      });
      if (guidedReply) return guidedReply;
    }

    // 3. Limite diário de turnos de IA por loja (IA-25 -> handoff em excedente)
    const effectiveDailyLimit =
      Number(storeConfig.dailyTurnsLimit) > 0
        ? Number(storeConfig.dailyTurnsLimit)
        : this.dailyTurnsLimit;
    const usedToday = this.sessionStore.getDailyLlmTurns(storeId, now);
    if (effectiveDailyLimit > 0 && usedToday >= effectiveDailyLimit) {
      this.sessionStore.setHandoff(session.id, true, now);
      const quotaMsg =
        storeConfig.handoffMessage ||
        'Nosso atendimento automático atingiu o limite diário de mensagens. Um atendente humano já vai concluir o seu pedido!';
      this.sessionStore.appendMessage(session.id, 'user', text, null, now);
      this.sessionStore.appendMessage(
        session.id,
        'assistant',
        quotaMsg,
        'quota_handoff',
        now
      );
      return {
        reply: quotaMsg,
        providerUsed: 'quota_handoff',
        fallbackTriggered: true,
        draftCart: this.sessionStore.getDraftCart(session.id),
        toolCalls: [],
      };
    }

    // 4. Execução na IA (LlmRouter + tools + recuperação determinística + safety)
    return executeLlmTurn({
      sessionStore: this.sessionStore,
      gestBackClient: this.gestBackClient,
      llmRouter: this.llmRouter,
      emitSecurityEvents: emitEvents,
      strictGuidedFlow: this.strictGuidedFlow,
      storeId,
      phone,
      phoneHash,
      storeToken,
      storeConfig,
      session,
      text,
      now,
    });
  }
}

module.exports = {
  ChatbotOrchestrator,
  DEFAULT_FALLBACK_REPLY,
};
