'use strict';

const {
  STRICT_MENU_RETRY_TEXT,
  STRICT_MENU_RETRY_WITH_RESERVATIONS_TEXT,
  isSimpleGreeting,
  parseMenuSelection,
  getStrictGuidedStage,
  buildWelcomeMessage,
  formatCatalogMenuReply,
  formatReservationPromptReply,
  formatPaymentMenuReply,
  formatHoursAndDeliveryReply,
} = require('../keywordMatcher');
const { DEFAULT_PAGE_SIZE, summarizeCategories } = require('../catalogSearch');
const { DEFAULT_HANDOFF_TEXT } = require('./preTurnChecks');
const { tryZeroTokenCatalogBrowse } = require('./zeroTokenCatalogBrowser');

function replyAndSave(sessionStore, session, text, reply, providerUsed, now) {
  sessionStore.appendMessage(session.id, 'user', text, null, now);
  sessionStore.appendMessage(session.id, 'assistant', reply, providerUsed, now);
  return {
    reply,
    providerUsed,
    fallbackTriggered: false,
    draftCart: sessionStore.getDraftCart(session.id),
    toolCalls: [],
  };
}

/**
 * Fluxo Estrito em 3 Etapas por Sessão (`store_id + phone` isolados):
 * - `STAGE1_WELCOME`: 1ª mensagem -> boas-vindas + menu `1..5` (ou `1..6`) com 0 tokens.
 * - `STAGE2_CHOOSE_OPTION`: valida escolha numérica -> resposta padrão de 0 tokens.
 * - `STAGE3_AI`: tenta navegação rápida de cardápio (`ver mais`/categoria) com 0 tokens;
 *   caso contrário retorna `null` para a IA assumir.
 */
async function handleStrictGuidedMenu({
  sessionStore,
  gestBackClient,
  catalogBrowseState,
  session,
  storeId,
  storeToken,
  storeConfig,
  text,
  now,
}) {
  const existingHistory = sessionStore.getRecentMessages(session.id);
  const stage = getStrictGuidedStage(existingHistory);

  if (stage === 'STAGE1_WELCOME') {
    const welcomeReply = buildWelcomeMessage(storeConfig, {
      includeMenu: true,
    });
    return replyAndSave(sessionStore, session, text, welcomeReply, 'greeting', now);
  }

  if (stage === 'STAGE2_CHOOSE_OPTION') {
    const lastEntry =
      existingHistory.length > 0
        ? existingHistory[existingHistory.length - 1]
        : null;

    // Proteção contra duplicata/rajada de saudação inicial (< 12s no WhatsApp)
    if (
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
          draftCart: sessionStore.getDraftCart(session.id),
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
          gestBackClient.getCatalog(storeId, { storeToken }),
          typeof gestBackClient.getPromotions === 'function'
            ? gestBackClient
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
          catalogBrowseState.set(session.id, {
            category: cats[0].name,
            page: 1,
            hasMore: true,
          });
        } else {
          catalogBrowseState.delete(session.id);
        }
      } catch (_) {}

      const finalCatalogReply =
        catalogReply ||
        `📋 *Cardápio — ${storeName}*\nPode me dizer o que você procura ou deseja pedir hoje que já verifico para você! 😊`;

      return replyAndSave(
        sessionStore,
        session,
        text,
        finalCatalogReply,
        'menu_catalog',
        now
      );
    }

    if (choice === '2') {
      const orderPrompt = `🛒 *Fazer Pedido — ${storeName}*\nPerfeito! Me diga quais itens e quantidades você deseja pedir (e se prefere entrega ou retirada) 😊`;
      return replyAndSave(
        sessionStore,
        session,
        text,
        orderPrompt,
        'menu_order_prompt',
        now
      );
    }

    if (reservationsEnabled && choice === '3') {
      const reservationPrompt = formatReservationPromptReply(storeConfig);
      return replyAndSave(
        sessionStore,
        session,
        text,
        reservationPrompt,
        'menu_reservation_prompt',
        now
      );
    }

    const paymentOption = reservationsEnabled ? '4' : '3';
    const hoursOption = reservationsEnabled ? '5' : '4';
    const handoffOption = reservationsEnabled ? '6' : '5';

    if (choice === paymentOption) {
      const paymentReply = formatPaymentMenuReply(storeConfig);
      return replyAndSave(
        sessionStore,
        session,
        text,
        paymentReply,
        'menu_payment',
        now
      );
    }

    if (choice === hoursOption) {
      let fees = [];
      if (typeof gestBackClient.getDeliveryFees === 'function') {
        try {
          const feeRes = await gestBackClient.getDeliveryFees(storeId, {
            storeToken,
          });
          fees = feeRes?.fees || feeRes?.deliveryFees || [];
        } catch (_) {}
      }
      const hoursReply = formatHoursAndDeliveryReply(storeConfig, fees);
      return replyAndSave(
        sessionStore,
        session,
        text,
        hoursReply,
        'menu_hours',
        now
      );
    }

    if (choice === handoffOption) {
      sessionStore.setHandoff(session.id, true, now);
      const handoffMsg = storeConfig.handoffMessage || DEFAULT_HANDOFF_TEXT;
      return replyAndSave(
        sessionStore,
        session,
        text,
        handoffMsg,
        'handoff',
        now
      );
    }

    const retryText = reservationsEnabled
      ? STRICT_MENU_RETRY_WITH_RESERVATIONS_TEXT
      : STRICT_MENU_RETRY_TEXT;
    return replyAndSave(
      sessionStore,
      session,
      text,
      retryText,
      'menu_retry',
      now
    );
  }

  if (stage === 'STAGE3_AI') {
    const browseReply = await tryZeroTokenCatalogBrowse({
      sessionStore,
      gestBackClient,
      catalogBrowseState,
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

  return null;
}

module.exports = {
  handleStrictGuidedMenu,
};
