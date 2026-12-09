'use strict';

const crypto = require('node:crypto');
const {
  FIXED_INTERNAL_REFUSAL,
  INTERNAL_PROBE_PATTERNS,
  PROMPT_INJECTION_PATTERNS,
} = require('./variable-configuration');


function hashPhoneForAudit(phone) {
  const clean = String(phone || '').replace(/\D+/g, '');
  if (!clean) return 'anonymous';
  return crypto.createHash('sha256').update(clean).digest('hex').slice(0, 32);
}

/**
 * Inspeciona a mensagem do cliente antes de chamar a LLM:
 * - Sondagem de rotas/arquivos/BD internos (`IA-07`) -> recusa fixa imediata.
 * - Tentativa de prompt injection (`IA-08`) -> registra `AI_PROMPT_INJECTION` (postura soft: não bloqueia).
 */
function inspectIncomingMessage(text) {
  const raw = String(text || '').trim();
  const events = [];

  for (const rx of INTERNAL_PROBE_PATTERNS) {
    if (rx.test(raw)) {
      events.push({
        eventType: 'AI_OFFTOPIC_REFUSAL',
        severity: 'LOW',
        detail: 'Sondagem de estrutura interna / rotas / banco recusada.',
      });
      return {
        isInternalProbe: true,
        fixedRefusal: FIXED_INTERNAL_REFUSAL,
        isPromptInjection: false,
        events,
      };
    }
  }

  let isPromptInjection = false;
  for (const rx of PROMPT_INJECTION_PATTERNS) {
    if (rx.test(raw)) {
      isPromptInjection = true;
      events.push({
        eventType: 'AI_PROMPT_INJECTION',
        severity: 'HIGH',
        detail: 'Padrão de prompt injection ou manipulação de preço detectado na entrada.',
      });
      break;
    }
  }

  return {
    isInternalProbe: false,
    fixedRefusal: null,
    isPromptInjection,
    events,
  };
}

/**
 * Resolve o preço unitário real exclusivamente a partir do catálogo e da tabela `promotions` do DB.
 * Ignora qualquer preço ou desconto sugerido pela IA ou pelo cliente (`IA-05` e `IA-06`).
 */
function resolveEffectiveProductPrice(product, promotions = [], nowMs = Date.now()) {
  const basePrice = roundMoney(Number(product?.price || 0));
  if (!Array.isArray(promotions) || promotions.length === 0) {
    return {
      unitPrice: basePrice,
      originalPrice: basePrice,
      promotionApplied: false,
    };
  }

  let bestPrice = basePrice;
  let promotionApplied = false;

  for (const promo of promotions) {
    if (Number(promo.productId) !== Number(product.id)) continue;
    if (promo.endsAt) {
      const endsMs = Date.parse(promo.endsAt);
      if (Number.isFinite(endsMs) && endsMs < nowMs) continue;
    }
    const promoPrice = roundMoney(Number(promo.promotionalPrice || 0));
    if (promoPrice > 0 && promoPrice < bestPrice) {
      bestPrice = promoPrice;
      promotionApplied = true;
    }
  }

  return {
    unitPrice: bestPrice,
    originalPrice: basePrice,
    promotionApplied,
  };
}

function roundMoney(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + Number.EPSILON) * 100) / 100;
}

/**
 * Monitora repetição suspeita por número (`IA-22`):
 * 5+ eventos de segurança em 10 minutos do mesmo telefone gera `AI_SUSPICIOUS_REPEAT` (sem bloquear).
 */
class SuspiciousActivityTracker {
  constructor({ threshold = 5, windowMs = 10 * 60 * 1000 } = {}) {
    this.threshold = threshold;
    this.windowMs = windowMs;
    /** @type {Map<string, number[]>} */
    this.buckets = new Map();
  }

  recordAndCheck(storeId, phoneHash, countToAdd = 1, nowMs = Date.now()) {
    if (countToAdd <= 0) return false;
    const key = `${storeId}:${phoneHash}`;
    const cutoff = nowMs - this.windowMs;
    const prev = (this.buckets.get(key) || []).filter((ts) => ts >= cutoff);
    const wasBelow = prev.length < this.threshold;
    for (let i = 0; i < countToAdd; i += 1) {
      prev.push(nowMs);
    }
    this.buckets.set(key, prev);
    return wasBelow && prev.length >= this.threshold;
  }
}

module.exports = {
  FIXED_INTERNAL_REFUSAL,
  hashPhoneForAudit,
  inspectIncomingMessage,
  resolveEffectiveProductPrice,
  roundMoney,
  SuspiciousActivityTracker,
};
