'use strict';

const { inspectIncomingMessage } = require('../guardrails');
const {
  isHumanHandoffRequest,
  matchKeywordRule,
  checkBusinessHours,
} = require('../keywordMatcher');

const DEFAULT_HANDOFF_TEXT =
  'Vou transferir você para um atendente humano. Aguarde um instante! 😊';

/**
 * Executa as checagens rápidas pré-IA (0 tokens):
 * - Bot pausado pela loja
 * - Atendimento humano já ativo na sessão
 * - Horário comercial (`businessHours`)
 * - Pedido explícito de falar com atendente humano
 * - Inspeção de entrada (sondagem interna IA-07 e prompt injection IA-08)
 * - Regras de palavras-chave (quando habilitadas)
 *
 * Retorna o objeto de resposta pronto se o turno já foi encerrado, ou `null` para seguir adiante.
 */
async function runPreTurnChecks({
  sessionStore,
  emitSecurityEvents,
  strictGuidedFlow,
  enableKeywordRules,
  storeId,
  phoneHash,
  storeToken,
  storeConfig,
  session,
  text,
  now,
}) {
  // Se o bot estiver pausado pela loja, não responde
  if (storeConfig.enabled === false) {
    return {
      reply: null,
      providerUsed: 'disabled',
      fallbackTriggered: false,
      draftCart: sessionStore.getDraftCart(session.id),
      toolCalls: [],
    };
  }

  // Se a conversa já foi transferida para atendente humano, não interrompe o humano
  if (session.handoffActive) {
    sessionStore.appendMessage(session.id, 'user', text, null, now);
    return {
      reply: null,
      providerUsed: 'human_handoff',
      fallbackTriggered: false,
      draftCart: sessionStore.getDraftCart(session.id),
      toolCalls: [],
    };
  }

  // 1. Checagem de horário comercial (0 tokens)
  const hoursStatus = checkBusinessHours(storeConfig.businessHours, now);
  if (!hoursStatus.open) {
    sessionStore.appendMessage(session.id, 'user', text, null, now);
    sessionStore.appendMessage(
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
      draftCart: sessionStore.getDraftCart(session.id),
      toolCalls: [],
    };
  }

  // 2. Pedido explícito de falar com atendente humano (0 tokens)
  if (isHumanHandoffRequest(text)) {
    sessionStore.setHandoff(session.id, true, now);
    const handoffMsg = storeConfig.handoffMessage || DEFAULT_HANDOFF_TEXT;
    sessionStore.appendMessage(session.id, 'user', text, null, now);
    sessionStore.appendMessage(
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
      draftCart: sessionStore.getDraftCart(session.id),
      toolCalls: [],
    };
  }

  // 3. Inspeção de entrada (sondagem interna IA-07 + prompt injection IA-08)
  const inputCheck = inspectIncomingMessage(text);
  if (inputCheck.events.length > 0) {
    const p = emitSecurityEvents(
      storeId,
      phoneHash,
      inputCheck.events,
      null,
      storeToken
    );
    if (strictGuidedFlow) {
      p.catch(() => {});
    } else {
      await p;
    }
  }

  if (inputCheck.isInternalProbe) {
    sessionStore.appendMessage(session.id, 'user', text, null, now);
    sessionStore.appendMessage(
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
      draftCart: sessionStore.getDraftCart(session.id),
      toolCalls: [],
    };
  }

  // 4. Regras de palavras-chave (desativadas no fluxo guiado estrito; mantidas quando enableKeywordRules !== false)
  if (enableKeywordRules) {
    const keywordHit = matchKeywordRule(text, storeConfig.keywordRules, {
      storeName: storeConfig.storeName,
    });
    if (keywordHit) {
      sessionStore.appendMessage(session.id, 'user', text, null, now);
      sessionStore.appendMessage(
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
        draftCart: sessionStore.getDraftCart(session.id),
        toolCalls: [],
      };
    }
  }

  return null;
}

module.exports = {
  runPreTurnChecks,
  DEFAULT_HANDOFF_TEXT,
};
