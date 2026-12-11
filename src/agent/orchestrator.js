'use strict';

const {
  hashPhoneForAudit,
  inspectIncomingMessage,
  SuspiciousActivityTracker,
} = require('./guardrails');
const { sanitizeAssistantOutput } = require('./safety');
const {
  STRICT_MENU_RETRY_TEXT,
  STRICT_MENU_RETRY_WITH_RESERVATIONS_TEXT,
  isHumanHandoffRequest,
  isSimpleGreeting,
  parseMenuSelection,
  getStrictGuidedStage,
  buildWelcomeMessage,
  formatCatalogMenuReply,
  formatCatalogCategoryPageReply,
  formatReservationPromptReply,
  formatPaymentMenuReply,
  formatHoursAndDeliveryReply,
  matchKeywordRule,
  checkBusinessHours,
} = require('./keywordMatcher');
const { buildSystemPrompt, formatMoneyBr } = require('./prompts');
const {
  DEFAULT_PAGE_SIZE,
  filterCatalogProducts,
  paginateCatalogItems,
  resolveMatchingCategories,
  summarizeCategories,
} = require('./catalogSearch');
const {
  TOOLS_OPENAI_SPEC,
  RESERVATION_TOOLS_OPENAI_SPEC,
  executeAgentTool,
  summarizeCart,
  hasExplicitOrderConfirmation,
} = require('./tools');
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

        const reservationsEnabled = Boolean(
          storeConfig?.reservationsConfig?.enabled
        );
        const choice = parseMenuSelection(text, {
          maxOption: reservationsEnabled ? 6 : 5,
        });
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
            const activeCount = (catalog?.products || []).filter(
              (p) => p && p.active !== false
            ).length;
            const cats = summarizeCategories(catalog?.products || []);
            if (cats.length === 1 && activeCount > DEFAULT_PAGE_SIZE) {
              this.catalogBrowseState.set(session.id, {
                category: cats[0].name,
                page: 1,
                hasMore: true,
              });
            } else {
              this.catalogBrowseState.delete(session.id);
            }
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

        if (reservationsEnabled && choice === '3') {
          const reservationPrompt = formatReservationPromptReply(storeConfig);
          this.sessionStore.appendMessage(session.id, 'user', text, null, now);
          this.sessionStore.appendMessage(
            session.id,
            'assistant',
            reservationPrompt,
            'menu_reservation_prompt',
            now
          );
          return {
            reply: reservationPrompt,
            providerUsed: 'menu_reservation_prompt',
            fallbackTriggered: false,
            draftCart: this.sessionStore.getDraftCart(session.id),
            toolCalls: [],
          };
        }

        const paymentOption = reservationsEnabled ? '4' : '3';
        const hoursOption = reservationsEnabled ? '5' : '4';
        const handoffOption = reservationsEnabled ? '6' : '5';

        if (choice === paymentOption) {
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

        if (choice === hoursOption) {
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

        if (choice === handoffOption) {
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

        // Modo estrito: se não escolheu uma opção válida na Etapa 2, orienta sem gastar IA (0 tokens)!
        const retryText = reservationsEnabled
          ? STRICT_MENU_RETRY_WITH_RESERVATIONS_TEXT
          : STRICT_MENU_RETRY_TEXT;
        this.sessionStore.appendMessage(session.id, 'user', text, null, now);
        this.sessionStore.appendMessage(
          session.id,
          'assistant',
          retryText,
          'menu_retry',
          now
        );
        return {
          reply: retryText,
          providerUsed: 'menu_retry',
          fallbackTriggered: false,
          draftCart: this.sessionStore.getDraftCart(session.id),
          toolCalls: [],
        };
      }
      // Se stage === 'STAGE3_AI', tenta primeiro navegação direta de categoria / "ver mais" (0 tokens)
      // quando o cliente acabou de ver o índice do cardápio ou uma página parcial.
      if (stage === 'STAGE3_AI') {
        const browseReply = await this._tryZeroTokenCatalogBrowse({
          session,
          storeId,
          storeToken,
          storeConfig,
          text,
          recentMessages: existingHistory,
          now,
        });
        if (browseReply) {
          return browseReply;
        }
      }
      // Segue normalmente para a IA abaixo!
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
        if (cat && Array.isArray(cat.products) && cat.products.length > 0) {
          catalogSnapshot = {
            products: cat.products,
            promotions: promos?.promotions || [],
          };
        }
      } catch (_) {}
    }

    const pendingToolEvents = [];

    const reservationsEnabledForTurn =
      this.strictGuidedFlow && Boolean(storeConfig?.reservationsConfig?.enabled);
    const activeToolsSpec = reservationsEnabledForTurn
      ? [...TOOLS_OPENAI_SPEC, ...RESERVATION_TOOLS_OPENAI_SPEC]
      : TOOLS_OPENAI_SPEC;
    const autoHandoffOnConfirm =
      storeConfig?.automationPrefs?.autoHandoffOnConfirm !== undefined
        ? Boolean(storeConfig.automationPrefs.autoHandoffOnConfirm)
        : true;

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
      toolsSpec: activeToolsSpec,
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
          autoHandoffOnOrder: this.strictGuidedFlow && autoHandoffOnConfirm,
          allowReservationTools: reservationsEnabledForTurn,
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

    // Se todos os provedores da cascata falharam -> tenta garantia determinística de confirmação
    // antes de cair para fallback humano (nunca deixa o cliente sem confirmação do pedido!)
    if (!llmOutcome.ok || !llmOutcome.reply) {
      const recovery = await this._tryDeterministicOrderConfirmationRecovery({
        storeId,
        session,
        storeConfig,
        storeToken,
        autoHandoffOnOrder: this.strictGuidedFlow && autoHandoffOnConfirm,
        now,
      });
      if (recovery) {
        return recovery;
      }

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

  /**
   * Garantia determinística de confirmação de pedido:
   * - Se o pedido já foi criado na fila mas a IA falhou na resposta final, devolve a confirmação garantida;
   * - Se o cliente acabou de confirmar ("Sim") no modo guiado e o OpenRouter falhou:
   *   - faltando endereço ou pagamento -> pede o campo faltante SEM travar o cliente em handoff;
   *   - tudo preenchido -> cria o pedido direto no gest-back e devolve a confirmação garantida
   *     (independente de a impressora física no PDV estar ligada ou desligada).
   */
  async _tryDeterministicOrderConfirmationRecovery({
    storeId,
    session,
    storeConfig,
    storeToken,
    autoHandoffOnOrder,
    now,
  }) {
    const cart = this.sessionStore.getDraftCart(session.id);
    if (!cart || !Array.isArray(cart.items) || cart.items.length === 0) {
      return null;
    }

    const buildConfirmedReply = (orderId, activeCart) => {
      const summary = summarizeCart(activeCart);
      const itemLines = activeCart.items.map(
        (it) =>
          `• ${it.quantity}x ${it.productName} — ${formatMoneyBr(
            Number(it.unitPrice || 0) * Number(it.quantity || 1)
          )}`
      );
      const feeLine =
        summary.deliveryFee > 0
          ? `🚚 *Taxa de entrega${activeCart.neighborhood ? ` (${activeCart.neighborhood})` : ''}:* ${formatMoneyBr(summary.deliveryFee)}`
          : null;
      const lines = [
        `✅ *Pedido #${orderId} confirmado — ${storeConfig?.storeName || 'Nossa Loja'}!*`,
        '',
        ...itemLines,
        ...(feeLine ? [feeLine] : []),
        `💰 *Total:* ${formatMoneyBr(summary.totalAmount)}`,
        `💳 *Pagamento:* ${activeCart.paymentMethod || 'A combinar'} _(pendente)_`,
        `📍 *Entrega:* ${activeCart.deliveryAddress || 'Informado no pedido'}`,
        '',
        'O atendimento automático foi encerrado para este pedido e um atendente humano já vai chamar aqui para confirmar o pagamento. 😊',
      ];
      return lines.join('\n');
    };

    // Caso 1: criarPedido já gravou na fila antes de o provedor falhar na prosa final
    if (cart.submittedOrderId) {
      const reply = buildConfirmedReply(cart.submittedOrderId, cart);
      this.sessionStore.appendMessage(
        session.id,
        'assistant',
        reply,
        'deterministic_confirm',
        now
      );
      return {
        reply,
        providerUsed: 'deterministic_confirm',
        fallbackTriggered: false,
        draftCart: cart,
        toolCalls: [],
      };
    }

    if (
      !this.strictGuidedFlow ||
      !hasExplicitOrderConfirmation(this.sessionStore, session.id)
    ) {
      return null;
    }

    // Caso 2: faltou endereço ou pagamento -> pede o dado sem ativar handoff!
    const missing = [];
    if (!cart.deliveryAddress) missing.push('o *endereço completo de entrega* (rua, número e bairro)');
    if (!cart.paymentMethod) missing.push('a *forma de pagamento* (PIX, Dinheiro ou Cartão)');
    if (missing.length > 0) {
      const askMsg = `Quase lá! Antes de confirmar seu pedido, me informe ${missing.join(' e ')}, por favor. 😊`;
      this.sessionStore.appendMessage(
        session.id,
        'assistant',
        askMsg,
        'missing_order_field',
        now
      );
      return {
        reply: askMsg,
        providerUsed: 'missing_order_field',
        fallbackTriggered: false,
        draftCart: cart,
        toolCalls: [],
      };
    }

    // Caso 3: carrinho + endereço + pagamento completos + cliente confirmou -> cria o pedido direto!
    const created = await executeAgentTool({
      toolName: 'criarPedido',
      args: {
        customerName: cart.customerName || session.customer_name || undefined,
        deliveryAddress: cart.deliveryAddress,
        neighborhood: cart.neighborhood || undefined,
        paymentMethod: cart.paymentMethod,
        notes: cart.notes || undefined,
      },
      providerName: 'deterministic_confirm',
      storeId,
      session,
      sessionStore: this.sessionStore,
      gestBackClient: this.gestBackClient,
      storeToken,
      requireExplicitConfirmation: true,
      autoHandoffOnOrder,
    });

    if (!created?.ok || !created.orderId) {
      return null;
    }

    const updatedCart = this.sessionStore.getDraftCart(session.id);
    const reply = buildConfirmedReply(created.orderId, updatedCart);
    this.sessionStore.appendMessage(
      session.id,
      'assistant',
      reply,
      'deterministic_confirm',
      now
    );
    return {
      reply,
      providerUsed: 'deterministic_confirm',
      fallbackTriggered: false,
      draftCart: updatedCart,
      toolCalls: ['criarPedido'],
    };
  }

  /**
   * Navegação rápida de categorias e paginação ("ver mais") sem gastar tokens de IA
   * quando o cliente acabou de abrir o cardápio ou está paginando uma categoria grande.
   */
  async _tryZeroTokenCatalogBrowse({
    session,
    storeId,
    storeToken,
    storeConfig,
    text,
    recentMessages,
    now,
  }) {
    if (typeof this.gestBackClient.getCatalog !== 'function') {
      return null;
    }

    const raw = String(text || '').trim();
    if (!raw || raw.length > 48) {
      return null;
    }

    const normalized = raw
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[?!.,;:]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    if (!normalized) return null;

    const cursor = this.catalogBrowseState.get(session.id) || null;
    const isSeeMoreRequest =
      /^(?:ver\s+mais|mais|mais\s+opcoes|mostrar\s+mais|mostra\s+mais|restante|ver\s+o\s+restante|ver\s+restante|proxima|proximo|continua|continuar)$/.test(
        normalized
      );

    let lastAssistantProvider = '';
    for (let i = (recentMessages || []).length - 1; i >= 0; i -= 1) {
      if (recentMessages[i]?.role === 'assistant') {
        lastAssistantProvider = String(
          recentMessages[i].providerUsed || recentMessages[i].provider || ''
        );
        break;
      }
    }

    const justBrowsedCatalog =
      lastAssistantProvider === 'menu_catalog' ||
      lastAssistantProvider === 'menu_catalog_page';

    if (isSeeMoreRequest && cursor && cursor.hasMore) {
      try {
        const [catalog, promosRes] = await Promise.all([
          this.gestBackClient.getCatalog(storeId, { storeToken }),
          typeof this.gestBackClient.getPromotions === 'function'
            ? this.gestBackClient
                .getPromotions(storeId, { storeToken })
                .catch(() => ({ promotions: [] }))
            : Promise.resolve({ promotions: [] }),
        ]);

        const { products } = filterCatalogProducts(catalog?.products || [], {
          category: cursor.category,
        });
        const nextPage = cursor.page + 1;
        const { items, pagination } = paginateCatalogItems(products, {
          page: nextPage,
          limit: DEFAULT_PAGE_SIZE,
        });

        const reply = formatCatalogCategoryPageReply({
          categoryName: cursor.category,
          products: items,
          promotions: promosRes?.promotions || [],
          pagination,
          storeName: storeConfig.storeName || catalog?.storeName || 'nossa loja',
        });
        if (!reply) return null;

        if (pagination.hasMore) {
          this.catalogBrowseState.set(session.id, {
            category: cursor.category,
            page: pagination.page,
            hasMore: true,
          });
        } else {
          this.catalogBrowseState.delete(session.id);
        }

        this.sessionStore.appendMessage(session.id, 'user', text, null, now);
        this.sessionStore.appendMessage(
          session.id,
          'assistant',
          reply,
          'menu_catalog_page',
          now
        );
        return {
          reply,
          providerUsed: 'menu_catalog_page',
          fallbackTriggered: false,
          draftCart: this.sessionStore.getDraftCart(session.id),
          toolCalls: [],
        };
      } catch (_) {
        return null;
      }
    }

    if (!justBrowsedCatalog) {
      return null;
    }

    // Nunca intercepta frases de pedido, quantidade, pagamento ou endereço (essas vão para a IA)
    if (
      /\d/.test(normalized) ||
      /\b(quero|queria|pedir|manda|me\s+ve|adiciona|adicionar|coloca|tira|remove|fechar|confirmar|confirmo|pix|dinheiro|cartao|rua|avenida|bairro|entrega|retirada|reservar|reserva|mesa)\b/.test(
        normalized
      )
    ) {
      return null;
    }

    try {
      const [catalog, promosRes] = await Promise.all([
        this.gestBackClient.getCatalog(storeId, { storeToken }),
        typeof this.gestBackClient.getPromotions === 'function'
          ? this.gestBackClient
              .getPromotions(storeId, { storeToken })
              .catch(() => ({ promotions: [] }))
          : Promise.resolve({ promotions: [] }),
      ]);

      const categoriesSummary = summarizeCategories(catalog?.products || []);
      const matched = resolveMatchingCategories(normalized, categoriesSummary);
      if (matched.length === 0) {
        return null;
      }

      const targetCategory = matched[0];
      const { products } = filterCatalogProducts(catalog?.products || [], {
        category: targetCategory,
      });
      const { items, pagination } = paginateCatalogItems(products, {
        page: 1,
        limit: DEFAULT_PAGE_SIZE,
      });

      const reply = formatCatalogCategoryPageReply({
        categoryName: targetCategory,
        products: items,
        promotions: promosRes?.promotions || [],
        pagination,
        storeName: storeConfig.storeName || catalog?.storeName || 'nossa loja',
      });
      if (!reply) return null;

      if (pagination.hasMore) {
        this.catalogBrowseState.set(session.id, {
          category: targetCategory,
          page: 1,
          hasMore: true,
        });
      } else {
        this.catalogBrowseState.delete(session.id);
      }

      this.sessionStore.appendMessage(session.id, 'user', text, null, now);
      this.sessionStore.appendMessage(
        session.id,
        'assistant',
        reply,
        'menu_catalog_page',
        now
      );
      return {
        reply,
        providerUsed: 'menu_catalog_page',
        fallbackTriggered: false,
        draftCart: this.sessionStore.getDraftCart(session.id),
        toolCalls: [],
      };
    } catch (_) {
      return null;
    }
  }
}

module.exports = {
  ChatbotOrchestrator,
  DEFAULT_FALLBACK_REPLY,
};
