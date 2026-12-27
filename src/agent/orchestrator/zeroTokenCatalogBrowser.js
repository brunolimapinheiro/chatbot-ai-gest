'use strict';

const { formatCatalogCategoryPageReply } = require('../keywordMatcher');
const {
  DEFAULT_PAGE_SIZE,
  filterCatalogProducts,
  paginateCatalogItems,
  resolveMatchingCategories,
  summarizeCategories,
} = require('../catalogSearch');

const SEE_MORE_REGEX =
  /^(?:ver\s+mais|mais|mais\s+opcoes|mostrar\s+mais|mostra\s+mais|restante|ver\s+o\s+restante|ver\s+restante|proxima|proximo|continua|continuar)$/;

const ORDER_INTENT_REGEX =
  /\b(quero|queria|pedir|manda|me\s+ve|adiciona|adicionar|coloca|tira|remove|fechar|confirmar|confirmo|pix|dinheiro|cartao|rua|avenida|bairro|entrega|retirada|reservar|reserva|mesa)\b/;

async function fetchCatalogWithPromotions(gestBackClient, storeId, storeToken) {
  return Promise.all([
    gestBackClient.getCatalog(storeId, { storeToken }),
    typeof gestBackClient.getPromotions === 'function'
      ? gestBackClient
          .getPromotions(storeId, { storeToken })
          .catch(() => ({ promotions: [] }))
      : Promise.resolve({ promotions: [] }),
  ]);
}

function findLastAssistantProvider(recentMessages) {
  for (let i = (recentMessages || []).length - 1; i >= 0; i -= 1) {
    if (recentMessages[i]?.role === 'assistant') {
      return String(
        recentMessages[i].providerUsed || recentMessages[i].provider || ''
      );
    }
  }
  return '';
}

/**
 * Navegação rápida de categorias e paginação ("ver mais") sem gastar tokens de IA
 * quando o cliente acabou de abrir o cardápio ou está paginando uma categoria grande.
 */
async function tryZeroTokenCatalogBrowse({
  sessionStore,
  gestBackClient,
  catalogBrowseState,
  session,
  storeId,
  storeToken,
  storeConfig,
  text,
  recentMessages,
  now,
}) {
  if (typeof gestBackClient.getCatalog !== 'function') {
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

  const cursor = catalogBrowseState.get(session.id) || null;
  const isSeeMoreRequest = SEE_MORE_REGEX.test(normalized);
  const lastAssistantProvider = findLastAssistantProvider(recentMessages);
  const justBrowsedCatalog =
    lastAssistantProvider === 'menu_catalog' ||
    lastAssistantProvider === 'menu_catalog_page';

  if (isSeeMoreRequest && cursor && cursor.hasMore) {
    try {
      const [catalog, promosRes] = await fetchCatalogWithPromotions(
        gestBackClient,
        storeId,
        storeToken
      );
      const { products } = filterCatalogProducts(catalog?.products || [], {
        category: cursor.category,
      });
      const { items, pagination } = paginateCatalogItems(products, {
        page: cursor.page + 1,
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
        catalogBrowseState.set(session.id, {
          category: cursor.category,
          page: pagination.page,
          hasMore: true,
        });
      } else {
        catalogBrowseState.delete(session.id);
      }

      sessionStore.appendMessage(session.id, 'user', text, null, now);
      sessionStore.appendMessage(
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
        draftCart: sessionStore.getDraftCart(session.id),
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
  if (/\d/.test(normalized) || ORDER_INTENT_REGEX.test(normalized)) {
    return null;
  }

  try {
    const [catalog, promosRes] = await fetchCatalogWithPromotions(
      gestBackClient,
      storeId,
      storeToken
    );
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
      catalogBrowseState.set(session.id, {
        category: targetCategory,
        page: 1,
        hasMore: true,
      });
    } else {
      catalogBrowseState.delete(session.id);
    }

    sessionStore.appendMessage(session.id, 'user', text, null, now);
    sessionStore.appendMessage(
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
      draftCart: sessionStore.getDraftCart(session.id),
      toolCalls: [],
    };
  } catch (_) {
    return null;
  }
}

module.exports = {
  tryZeroTokenCatalogBrowse,
};
