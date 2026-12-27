'use strict';

const { formatMoneyBr } = require('../prompts');
const {
  executeAgentTool,
  summarizeCart,
  hasExplicitOrderConfirmation,
  hasValidStreetInAddress,
} = require('../tools');

function buildConfirmedOrderReply(orderId, activeCart, storeConfig) {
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

  return [
    `✅ *Pedido #${orderId} confirmado — ${storeConfig?.storeName || 'Nossa Loja'}!*`,
    '',
    ...itemLines,
    ...(feeLine ? [feeLine] : []),
    `💰 *Total:* ${formatMoneyBr(summary.totalAmount)}`,
    `💳 *Pagamento:* ${activeCart.paymentMethod || 'A combinar'} _(pendente)_`,
    `📍 *Entrega:* ${activeCart.deliveryAddress || 'Informado no pedido'}`,
    '',
    'O atendimento automático foi encerrado para este pedido e um atendente humano já vai chamar aqui para confirmar o pagamento. 😊',
  ].join('\n');
}

/**
 * Garantia determinística de confirmação de pedido quando todos os provedores LLM falham:
 * - Caso 1: `criarPedido` já gravou na fila antes de o provedor cair na resposta textual -> devolve comprovante.
 * - Caso 2: cliente confirmou ("Sim"), mas faltou endereço ou pagamento -> pede o dado sem travar em handoff.
 * - Caso 3: carrinho + endereço + pagamento completos + confirmação -> cria o pedido direto no `gest-back`.
 */
async function tryDeterministicOrderConfirmationRecovery({
  sessionStore,
  gestBackClient,
  strictGuidedFlow,
  storeId,
  session,
  storeConfig,
  storeToken,
  autoHandoffOnOrder,
  now,
}) {
  const cart = sessionStore.getDraftCart(session.id);
  if (!cart || !Array.isArray(cart.items) || cart.items.length === 0) {
    return null;
  }

  // Caso 1: pedido já criado antes de o provedor cair na prosa final
  if (cart.submittedOrderId) {
    const reply = buildConfirmedOrderReply(
      cart.submittedOrderId,
      cart,
      storeConfig
    );
    sessionStore.appendMessage(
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
    !strictGuidedFlow ||
    !hasExplicitOrderConfirmation(sessionStore, session.id)
  ) {
    return null;
  }

  // Caso 2: faltou endereço (com nome da rua) ou pagamento -> pede o dado sem ativar handoff
  const missing = [];
  if (!hasValidStreetInAddress(cart.deliveryAddress, cart.neighborhood)) {
    missing.push('o *endereço completo de entrega* (nome da rua, número e bairro)');
  }
  if (!cart.paymentMethod) {
    missing.push('a *forma de pagamento* (PIX, Dinheiro ou Cartão)');
  }
  if (missing.length > 0) {
    const askMsg = `Quase lá! Antes de confirmar seu pedido, me informe ${missing.join(' e ')}, por favor. 😊`;
    sessionStore.appendMessage(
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

  // Caso 3: tudo completo e confirmado -> cria o pedido direto no gest-back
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
    sessionStore,
    gestBackClient,
    storeToken,
    requireExplicitConfirmation: true,
    autoHandoffOnOrder,
  });

  if (!created?.ok || !created.orderId) {
    return null;
  }

  const updatedCart = sessionStore.getDraftCart(session.id);
  const reply = buildConfirmedOrderReply(
    created.orderId,
    updatedCart,
    storeConfig
  );
  sessionStore.appendMessage(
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

module.exports = {
  tryDeterministicOrderConfirmationRecovery,
};
