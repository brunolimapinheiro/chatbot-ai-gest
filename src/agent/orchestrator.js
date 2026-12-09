'use strict';

const {
  hashPhoneForAudit,
  inspectIncomingMessage,
  SuspiciousActivityTracker,
} = require('./guardrails');
const { sanitizeAssistantOutput } = require('./safety');
const {
  STRICT_MENU_RETRY_TEXT,
  isHumanHandoffRequest,
  isSimpleGreeting,
  parseMenuSelection,
  getStrictGuidedStage,
  buildWelcomeMessage,
  formatCatalogMenuReply,
  formatPaymentMenuReply,
  formatHoursAndDeliveryReply,
  matchKeywordRule,
  checkBusinessHours,
} = require('./keywordMatcher');
const { buildSystemPrompt } = require('./prompts');
const { TOOLS_OPENAI_SPEC, executeAgentTool } = require('./tools');
const { DEFAULT_FALLBACK_REPLY } = require('./variable-configuration');


/**
 * Orquestrador principal do `chatbot-ia`:
 * - Serializa turnos por `storeId + phone` (`Map<key, Promise>`) sem risco de deadlock (`IA-18`).
 * - Executa `handleTurn` dentro de `try/catch` garantido (nunca lança exceção nem deixa cliente no vácuo).
 * - Restaura snapshot de `draftCart` se um provedor LLM cair no meio de uma tool antes do próximo provedor assumir.
 */
class ChatbotOrchestrator {
  /**
   * @param {{
   *   sessionStore: import('../conversations/sessionStore').SessionStore,
   *   gestBackClient: import('../clients/gestBackClient').GestBackClient,
   *   llmRouter: import('../llm/llmRouter').LlmRouter,
   *   turnTimeoutMs?: number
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
    } catch (_) {
      return {
        storeId,
        storeName: 'Loja',
        enabled: true,
        tone: 'amigavel',
        handoffMessage:
          'Vou transferir você para um atendente humano. Aguarde um instante! 😊',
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
   * Processa uma mensagem recebida (WhatsApp real ou Sandbox).
   * NUNCA lança exceção (`IA-18`).
   */
  async handleTurn({
    storeId,
    phone,
    customerName = null,
    text = '',
    isSandbox = false,
    forceReset = false,
    storeToken = null,
    now = new Date(),
  }) {
    const lockKey = `${storeId}:${isSandbox ? 'sbx:' : ''}${phone}`;
    return this.enqueueByPhone(lockKey, () =>
      this._executeTurnSafe({
        storeId: Number(storeId),
        phone: String(phone || '').trim(),
        customerName,
        text: String(text || '').trim(),
        isSandbox: Boolean(isSandbox),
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
      isSandbox,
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
            isSandbox,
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
    isSandbox,
    forceReset,
    storeToken,
    now,
  }) {
    const session = this.sessionStore.getOrCreateActiveSession({
      storeId,
      phone,
      customerName,
      isSandbox,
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

    // Se o bot estiver pausado pela loja (exceto no Sandbox onde o dono está treinando)
    if (!isSandbox && storeConfig.enabled === false) {
      return {
        reply: null,
        providerUsed: 'disabled',
        fallbackTriggered: false,
        draftCart: this.sessionStore.getDraftCart(session.id),
        toolCalls: [],
      };
    }

    // Se a conversa já foi transferida para atendente humano (no WhatsApp real), não interrompe o humano
    if (!isSandbox && session.handoffActive) {
      this.sessionStore.appendMessage(session.id, 'user', text, null, now);
      return {
        reply: null,
        providerUsed: 'human_handoff',
        fallbackTriggered: false,
        draftCart: this.sessionStore.getDraftCart(session.id),
        toolCalls: [],
      };
    }

    // 1. Checagem de horário comercial (0 tokens)
    const hoursStatus = checkBusinessHours(storeConfig.businessHours, now);
    if (!hoursStatus.open) {
      this.sessionStore.appendMessage(session.id, 'user', text, null, now);
      this.sessionStore.appendMessage(
        session.id,
        'assistant',
        hoursStatus.message,
        'business_hours',
        now
      );
      return {
        reply: hoursStatus.message,
        providerUsed: 'business_hours',
        fallbackTriggered: false,
        draftCart: this.sessionStore.getDraftCart(session.id),
        toolCalls: [],
      };
    }

    // 2. Pedido explícito de falar com atendente humano (0 tokens)
    if (isHumanHandoffRequest(text)) {
      this.sessionStore.setHandoff(session.id, true, now);
      const handoffMsg =
        storeConfig.handoffMessage ||
        'Vou transferir você para um atendente humano. Aguarde um instante! 😊';
      this.sessionStore.appendMessage(session.id, 'user', text, null, now);
      this.sessionStore.appendMessage(
        session.id,
        'assistant',
        handoffMsg,
        'handoff',
        now
      );
      return {
        reply: handoffMsg,
        providerUsed: 'handoff',
        fallbackTriggered: false,
        draftCart: this.sessionStore.getDraftCart(session.id),
        toolCalls: [],
      };
    }

    // 3. Inspeção de entrada (sondagem interna IA-07 + prompt injection IA-08)
    const inputCheck = inspectIncomingMessage(text);
    if (inputCheck.events.length > 0) {
      const p = this.emitSecurityEvents(
        storeId,
        phoneHash,
        inputCheck.events,
        null,
        storeToken
      );
      if (this.strictGuidedFlow) {
        p.catch(() => {});
      } else {
        await p;
      }
    }

    if (inputCheck.isInternalProbe) {
      this.sessionStore.appendMessage(session.id, 'user', text, null, now);
      this.sessionStore.appendMessage(
        session.id,
        'assistant',
        inputCheck.fixedRefusal,
        'guardrail',
        now
      );
      return {
        reply: inputCheck.fixedRefusal,
        providerUsed: 'guardrail',
        fallbackTriggered: false,
        draftCart: this.sessionStore.getDraftCart(session.id),
        toolCalls: [],
      };
    }

    // 4. Regras de palavras-chave (desativadas no fluxo guiado estrito; mantidas apenas quando enableKeywordRules !== false para compatibilidade de testes)
    if (this.enableKeywordRules) {
      const keywordHit = matchKeywordRule(text, storeConfig.keywordRules, {
        storeName: storeConfig.storeName,
      });
      if (keywordHit) {
        this.sessionStore.appendMessage(session.id, 'user', text, null, now);
        this.sessionStore.appendMessage(
          session.id,
          'assistant',
          keywordHit.response,
          'keyword_rule',
          now
        );
        return {
          reply: keywordHit.response,
          providerUsed: 'keyword_rule',
          fallbackTriggered: false,
          draftCart: this.sessionStore.getDraftCart(session.id),
          toolCalls: [],
        };
      }
    }

    // 4.5 Fluxo Estrito em 3 Etapas por Sessão (store_id + phone 100% isolados):
    // - Etapa 1 (STAGE1_WELCOME): 1ª mensagem de qualquer número -> sempre boas-vindas + menu 1..5 (0 tokens).
    // - Etapa 2 (STAGE2_CHOOSE_OPTION): exige escolha 1..5 -> responde 2ª mensagem padrão (0 tokens).
    // - Etapa 3 (STAGE3_AI): após a 2ª mensagem padrão, libera a IA normalmente para aquele número.
    if (this.strictGuidedFlow) {
      const existingHistory = this.sessionStore.getRecentMessages(session.id);
      const stage = getStrictGuidedStage(existingHistory);

      if (stage === 'STAGE1_WELCOME') {
        const welcomeReply = buildWelcomeMessage(storeConfig, {
          includeMenu: true,
        });
        this.sessionStore.appendMessage(session.id, 'user', text, null, now);
        this.sessionStore.appendMessage(
          session.id,
          'assistant',
          welcomeReply,
          'greeting',
          now
        );
        return {
          reply: welcomeReply,
          providerUsed: 'greeting',
          fallbackTriggered: false,
          draftCart: this.sessionStore.getDraftCart(session.id),
          toolCalls: [],
        };
      }

      if (stage === 'STAGE2_CHOOSE_OPTION') {
        const lastEntry =
          existingHistory.length > 0
            ? existingHistory[existingHistory.length - 1]
            : null;

        // Proteção contra duplicata/rajada de saudação inicial (<12s no WhatsApp real):
        // ex.: cliente manda "Oi" e 2s depois "Boa tarde", sem duplicar mensagem nem chamar IA.
        if (
          !isSandbox &&
          lastEntry?.role === 'assistant' &&
          lastEntry?.providerUsed === 'greeting' &&
          isSimpleGreeting(text)
        ) {
          const lastMs = Date.parse(lastEntry?.createdAt || '');
          const nowMs = now instanceof Date ? now.getTime() : Date.now();
          if (Number.isFinite(lastMs) && nowMs - lastMs < 12_000) {
            return {
              reply: null,
              providerUsed: 'greeting_dedup',
              fallbackTriggered: false,
              draftCart: this.sessionStore.getDraftCart(session.id),
              toolCalls: [],
            };
          }
        }

        const choice = parseMenuSelection(text);
        const storeName = storeConfig.storeName || 'nossa loja';

        if (choice === '1') {
          let catalogReply = null;
          try {
            const [catalog, promosRes] = await Promise.all([
              this.gestBackClient.getCatalog(storeId, { storeToken }),
              typeof this.gestBackClient.getPromotions === 'function'
                ? this.gestBackClient
                    .getPromotions(storeId, { storeToken })
                    .catch(() => ({ promotions: [] }))
                : Promise.resolve({ promotions: [] }),
            ]);
            catalogReply = formatCatalogMenuReply(
              catalog,
              promosRes?.promotions || [],
              storeConfig.storeName || catalog?.storeName || 'nossa loja'
            );
          } catch (_) {}

          const finalCatalogReply =
            catalogReply ||
            `📋 *Cardápio — ${storeName}*\nPode me dizer o que você procura ou deseja pedir hoje que já verifico para você! 😊`;

          this.sessionStore.appendMessage(session.id, 'user', text, null, now);
          this.sessionStore.appendMessage(
            session.id,
            'assistant',
            finalCatalogReply,
            'menu_catalog',
            now
          );
          return {
            reply: finalCatalogReply,
            providerUsed: 'menu_catalog',
            fallbackTriggered: false,
            draftCart: this.sessionStore.getDraftCart(session.id),
            toolCalls: [],
          };
        }

        if (choice === '2') {
          const orderPrompt = `🛒 *Fazer Pedido — ${storeName}*\nPerfeito! Me diga quais itens e quantidades você deseja pedir (e se prefere entrega ou retirada) 😊`;
          this.sessionStore.appendMessage(session.id, 'user', text, null, now);
          this.sessionStore.appendMessage(
            session.id,
            'assistant',
            orderPrompt,
            'menu_order_prompt',
            now
          );
          return {
            reply: orderPrompt,
            providerUsed: 'menu_order_prompt',
            fallbackTriggered: false,
            draftCart: this.sessionStore.getDraftCart(session.id),
            toolCalls: [],
          };
        }

        if (choice === '3') {
          const paymentReply = formatPaymentMenuReply(storeConfig);
          this.sessionStore.appendMessage(session.id, 'user', text, null, now);
          this.sessionStore.appendMessage(
            session.id,
            'assistant',
            paymentReply,
            'menu_payment',
            now
          );
          return {
            reply: paymentReply,
            providerUsed: 'menu_payment',
            fallbackTriggered: false,
            draftCart: this.sessionStore.getDraftCart(session.id),
            toolCalls: [],
          };
        }

        if (choice === '4') {
          let fees = [];
          if (typeof this.gestBackClient.getDeliveryFees === 'function') {
            try {
              const feeRes = await this.gestBackClient.getDeliveryFees(storeId, {
                storeToken,
              });
              fees = feeRes?.fees || feeRes?.deliveryFees || [];
            } catch (_) {}
          }
          const hoursReply = formatHoursAndDeliveryReply(storeConfig, fees);
          this.sessionStore.appendMessage(session.id, 'user', text, null, now);
          this.sessionStore.appendMessage(
            session.id,
            'assistant',
            hoursReply,
            'menu_hours',
            now
          );
          return {
            reply: hoursReply,
            providerUsed: 'menu_hours',
            fallbackTriggered: false,
            draftCart: this.sessionStore.getDraftCart(session.id),
            toolCalls: [],
          };
        }

        if (choice === '5') {
          this.sessionStore.setHandoff(session.id, true, now);
          const handoffMsg =
            storeConfig.handoffMessage ||
            'Vou transferir você para um atendente humano. Aguarde um instante! 😊';
          this.sessionStore.appendMessage(session.id, 'user', text, null, now);
          this.sessionStore.appendMessage(
            session.id,
            'assistant',
            handoffMsg,
            'handoff',
            now
          );
          return {
            reply: handoffMsg,
            providerUsed: 'handoff',
            fallbackTriggered: false,
            draftCart: this.sessionStore.getDraftCart(session.id),
            toolCalls: [],
          };
        }

        // Modo estrito: se não escolheu 1..5 na Etapa 2, orienta escolher de 1 a 5 sem gastar IA (0 tokens)!
        this.sessionStore.appendMessage(session.id, 'user', text, null, now);
        this.sessionStore.appendMessage(
          session.id,
          'assistant',
          STRICT_MENU_RETRY_TEXT,
          'menu_retry',
          now
        );
        return {
          reply: STRICT_MENU_RETRY_TEXT,
          providerUsed: 'menu_retry',
          fallbackTriggered: false,
          draftCart: this.sessionStore.getDraftCart(session.id),
          toolCalls: [],
        };
      }
      // Se stage === 'STAGE3_AI', segue normalmente para a IA abaixo!
    }

    // 4.5. Limite diário de turnos de IA por loja (IA-25 -> handoff em excedente)
    const effectiveDailyLimit =
      Number(storeConfig.dailyTurnsLimit) > 0
        ? Number(storeConfig.dailyTurnsLimit)
        : this.dailyTurnsLimit;
    const usedToday = this.sessionStore.getDailyLlmTurns(storeId, now);
    if (effectiveDailyLimit > 0 && usedToday >= effectiveDailyLimit) {
      if (!isSandbox) {
        this.sessionStore.setHandoff(session.id, true, now);
      }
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

    // 5. Persiste a mensagem do cliente no SQLite ANTES de chamar o LlmRouter
    //    (assim qualquer provedor na cascata de failover lê a conversa completa!)
    this.sessionStore.appendMessage(session.id, 'user', text, null, now);
    const cartSnapshotBeforeTurn = structuredClone(
      this.sessionStore.getDraftCart(session.id)
    );

    // Pré-carrega resumo enxuto do cardápio (via cache em memória de 0ms) no modo guiado
    // para evitar 1 rodada inteira extra de LLM (`mostrarCardapio`) antes de `adicionarItem`.
    let catalogSnapshot = null;
    if (
      this.strictGuidedFlow &&
      typeof this.gestBackClient.getCatalog === 'function'
    ) {
      try {
        const [cat, promos] = await Promise.all([
          this.gestBackClient.getCatalog(storeId, { storeToken }),
          typeof this.gestBackClient.getPromotions === 'function'
            ? this.gestBackClient
                .getPromotions(storeId, { storeToken })
                .catch(() => ({ promotions: [] }))
            : Promise.resolve({ promotions: [] }),
        ]);
        if (cat && Array.isArray(cat.products) && cat.products.length <= 60) {
          catalogSnapshot = {
            products: cat.products,
            promotions: promos?.promotions || [],
          };
        }
      } catch (_) {}
    }

    const pendingToolEvents = [];

    const llmOutcome = await this.llmRouter.runAgentTurn({
      buildBaseMessages: () => {
        const currentCart = this.sessionStore.getDraftCart(session.id);
        const systemPrompt = buildSystemPrompt({
          storeConfig,
          draftCart: currentCart,
          catalogSnapshot,
        });
        const history = this.sessionStore
          .getRecentMessages(session.id)
          .map((m) => ({
            role: m.role,
            content: m.content,
          }));
        return [{ role: 'system', content: systemPrompt }, ...history];
      },
      toolsSpec: TOOLS_OPENAI_SPEC,
      onProviderRetryReset: () => {
        // Se o Provedor 1 falhou no meio do turno antes de confirmar pedido,
        // restaura o rascunho do carrinho para o Provedor 2 não duplicar itens.
        const latestCart = this.sessionStore.getDraftCart(session.id);
        if (!latestCart.submittedOrderId) {
          this.sessionStore.saveDraftCart(session.id, cartSnapshotBeforeTurn);
        }
      },
      executeTool: async (call, providerName) =>
        executeAgentTool({
          toolName: call.name,
          args: call.arguments,
          providerName,
          storeId,
          session,
          sessionStore: this.sessionStore,
          gestBackClient: this.gestBackClient,
          storeToken,
          requireExplicitConfirmation: this.strictGuidedFlow,
          autoHandoffOnOrder: this.strictGuidedFlow,
          onSecurityEvent: async (ev) => {
            pendingToolEvents.push(ev);
          },
        }),
    });

    if (pendingToolEvents.length > 0) {
      const p = this.emitSecurityEvents(
        storeId,
        phoneHash,
        pendingToolEvents,
        llmOutcome.providerUsed,
        storeToken
      );
      if (this.strictGuidedFlow) {
        p.catch(() => {});
      } else {
        await p;
      }
    }

    // Se todos os provedores da cascata falharam -> fallback humano amigável (IA-18)
    if (!llmOutcome.ok || !llmOutcome.reply) {
      if (!isSandbox) {
        this.sessionStore.setHandoff(session.id, true, now);
      }
      const fallbackMsg =
        storeConfig.handoffMessage || DEFAULT_FALLBACK_REPLY;
      this.sessionStore.appendMessage(
        session.id,
        'assistant',
        fallbackMsg,
        'fallback',
        now
      );
      return {
        reply: fallbackMsg,
        providerUsed: 'fallback',
        fallbackTriggered: true,
        draftCart: this.sessionStore.getDraftCart(session.id),
        toolCalls: [],
      };
    }

    this.sessionStore.incrementDailyLlmTurns(storeId, now);

    // 6. Filtro de saída (PII, código/SQL — IA-10)
    const finalCart = this.sessionStore.getDraftCart(session.id);
    const sanitized = sanitizeAssistantOutput(llmOutcome.reply, {
      customerOwnPhone: phone,
      customerOwnAddress: finalCart?.deliveryAddress || '',
    });
    if (sanitized.events.length > 0) {
      await this.emitSecurityEvents(
        storeId,
        phoneHash,
        sanitized.events,
        llmOutcome.providerUsed,
        storeToken
      );
    }

    this.sessionStore.appendMessage(
      session.id,
      'assistant',
      sanitized.text,
      llmOutcome.providerUsed,
      now
    );

    return {
      reply: sanitized.text,
      providerUsed: llmOutcome.providerUsed,
      fallbackTriggered: Boolean(llmOutcome.fallbackTriggered),
      draftCart: this.sessionStore.getDraftCart(session.id),
      toolCalls: llmOutcome.toolCallsExecuted,
    };
  }
}

module.exports = {
  ChatbotOrchestrator,
  DEFAULT_FALLBACK_REPLY,
};
