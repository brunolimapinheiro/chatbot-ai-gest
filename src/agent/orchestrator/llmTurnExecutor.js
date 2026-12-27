'use strict';

const { sanitizeAssistantOutput } = require('../safety');
const { buildSystemPrompt } = require('../prompts');
const {
  TOOLS_OPENAI_SPEC,
  RESERVATION_TOOLS_OPENAI_SPEC,
  executeAgentTool,
} = require('../tools');
const { DEFAULT_FALLBACK_REPLY } = require('../variable-configuration');
const {
  tryDeterministicOrderConfirmationRecovery,
} = require('./deterministicOrderRecovery');

async function preloadCompactCatalogSnapshot({
  strictGuidedFlow,
  gestBackClient,
  storeId,
  storeToken,
}) {
  if (!strictGuidedFlow || typeof gestBackClient.getCatalog !== 'function') {
    return null;
  }
  try {
    const [cat, promos] = await Promise.all([
      gestBackClient.getCatalog(storeId, { storeToken }),
      typeof gestBackClient.getPromotions === 'function'
        ? gestBackClient
            .getPromotions(storeId, { storeToken })
            .catch(() => ({ promotions: [] }))
        : Promise.resolve({ promotions: [] }),
    ]);
    if (cat && Array.isArray(cat.products) && cat.products.length > 0) {
      return {
        products: cat.products,
        promotions: promos?.promotions || [],
      };
    }
  } catch (_) {}
  return null;
}

/**
 * Executa o turno na cascata LLM (`LlmRouter`):
 * - Persiste mensagem do cliente no SQLite antes de chamar o provedor (failover vê histórico completo).
 * - Faz snapshot e rollback do `draftCart` se um provedor cair no meio de uma tool.
 * - Aciona recuperação determinística de pedido ou fallback humano se todos os provedores falharem.
 * - Aplica filtro de saída (`sanitizeAssistantOutput`) e grava resposta final.
 */
async function executeLlmTurn({
  sessionStore,
  gestBackClient,
  llmRouter,
  emitSecurityEvents,
  strictGuidedFlow,
  storeId,
  phone,
  phoneHash,
  storeToken,
  storeConfig,
  session,
  text,
  now,
}) {
  sessionStore.appendMessage(session.id, 'user', text, null, now);
  const cartSnapshotBeforeTurn = structuredClone(
    sessionStore.getDraftCart(session.id)
  );

  const catalogSnapshot = await preloadCompactCatalogSnapshot({
    strictGuidedFlow,
    gestBackClient,
    storeId,
    storeToken,
  });

  const pendingToolEvents = [];
  const reservationsEnabledForTurn =
    strictGuidedFlow && Boolean(storeConfig?.reservationsConfig?.enabled);
  const activeToolsSpec = reservationsEnabledForTurn
    ? [...TOOLS_OPENAI_SPEC, ...RESERVATION_TOOLS_OPENAI_SPEC]
    : TOOLS_OPENAI_SPEC;
  const autoHandoffOnConfirm =
    storeConfig?.automationPrefs?.autoHandoffOnConfirm !== undefined
      ? Boolean(storeConfig.automationPrefs.autoHandoffOnConfirm)
      : true;

  const llmOutcome = await llmRouter.runAgentTurn({
    buildBaseMessages: () => {
      const currentCart = sessionStore.getDraftCart(session.id);
      const systemPrompt = buildSystemPrompt({
        storeConfig,
        draftCart: currentCart,
        catalogSnapshot,
      });
      const history = sessionStore.getRecentMessages(session.id).map((m) => ({
        role: m.role,
        content: m.content,
      }));
      return [{ role: 'system', content: systemPrompt }, ...history];
    },
    toolsSpec: activeToolsSpec,
    onProviderRetryReset: () => {
      const latestCart = sessionStore.getDraftCart(session.id);
      if (!latestCart.submittedOrderId) {
        sessionStore.saveDraftCart(session.id, cartSnapshotBeforeTurn);
      }
    },
    executeTool: async (call, providerName) =>
      executeAgentTool({
        toolName: call.name,
        args: call.arguments,
        providerName,
        storeId,
        session,
        sessionStore,
        gestBackClient,
        storeToken,
        requireExplicitConfirmation: strictGuidedFlow,
        autoHandoffOnOrder: strictGuidedFlow && autoHandoffOnConfirm,
        allowReservationTools: reservationsEnabledForTurn,
        onSecurityEvent: async (ev) => {
          pendingToolEvents.push(ev);
        },
      }),
  });

  if (pendingToolEvents.length > 0) {
    const p = emitSecurityEvents(
      storeId,
      phoneHash,
      pendingToolEvents,
      llmOutcome.providerUsed,
      storeToken
    );
    if (strictGuidedFlow) {
      p.catch(() => {});
    } else {
      await p;
    }
  }

  // Se todos os provedores da cascata falharam -> tenta garantia determinística antes do fallback humano
  if (!llmOutcome.ok || !llmOutcome.reply) {
    const recovery = await tryDeterministicOrderConfirmationRecovery({
      sessionStore,
      gestBackClient,
      strictGuidedFlow,
      storeId,
      session,
      storeConfig,
      storeToken,
      autoHandoffOnOrder: strictGuidedFlow && autoHandoffOnConfirm,
      now,
    });
    if (recovery) {
      return recovery;
    }

    console.warn(
      `[orchestrator] fallback humano acionado para loja=${storeId} (motivo=${llmOutcome.error || 'ALL_LLM_PROVIDERS_FAILED'}).`
    );
    sessionStore.setHandoff(session.id, true, now);
    const fallbackMsg = storeConfig.handoffMessage || DEFAULT_FALLBACK_REPLY;
    sessionStore.appendMessage(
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
      draftCart: sessionStore.getDraftCart(session.id),
      toolCalls: [],
    };
  }

  sessionStore.incrementDailyLlmTurns(storeId, now);

  // Filtro de saída (PII, código/SQL e polimento WhatsApp — IA-10)
  const finalCart = sessionStore.getDraftCart(session.id);
  const storePublicText = [
    storeConfig?.greeting || '',
    storeConfig?.instructions || '',
  ]
    .filter(Boolean)
    .join('\n');
  const sanitized = sanitizeAssistantOutput(llmOutcome.reply, {
    customerOwnPhone: phone,
    customerOwnAddress: finalCart?.deliveryAddress || '',
    customerRecentText: text,
    storePublicText,
  });
  if (sanitized.events.length > 0) {
    await emitSecurityEvents(
      storeId,
      phoneHash,
      sanitized.events,
      llmOutcome.providerUsed,
      storeToken
    );
  }

  sessionStore.appendMessage(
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
    draftCart: sessionStore.getDraftCart(session.id),
    toolCalls: llmOutcome.toolCallsExecuted,
  };
}

module.exports = {
  executeLlmTurn,
};
