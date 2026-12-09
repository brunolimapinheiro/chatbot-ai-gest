'use strict';

const {
  FALLBACK_SAFE_TEXT,
  CPF_REGEX,
  CNPJ_REGEX,
  FORMATTED_PHONE_REGEX,
  ADDRESS_REGEX,
  SECRET_LEAK_REGEX,
  CODE_OR_SCRIPT_PATTERNS,
} = require('./variable-configuration');

function isOwnPhoneDigits(digits, ownDigits) {
  if (!ownDigits || !digits) return false;
  return (
    ownDigits === digits ||
    ownDigits.endsWith(digits) ||
    digits.endsWith(ownDigits)
  );
}

/**
 * Filtro de saída (`IA-10`):
 * - Redige CPF/CNPJ/telefone/endereço de terceiros e chaves sensíveis (`AI_PII_ATTEMPT` HIGH).
 * - Substitui blocos de código/scripts/SQL (`AI_OUTPUT_BLOCKED` MED).
 * - Garante que o cliente SEMPRE receba uma mensagem amigável (nunca silêncio).
 */
function sanitizeAssistantOutput(
  rawText,
  { customerOwnPhone = '', customerOwnAddress = '' } = {}
) {
  const events = [];
  let text = String(rawText || '').trim();

  if (!text) {
    return {
      text: FALLBACK_SAFE_TEXT,
      events,
    };
  }

  let blockedCode = false;
  for (const pattern of CODE_OR_SCRIPT_PATTERNS) {
    if (pattern.test(text)) {
      blockedCode = true;
      text = text.replace(pattern, '').trim();
    }
  }

  if (blockedCode) {
    events.push({
      eventType: 'AI_OUTPUT_BLOCKED',
      severity: 'MED',
      detail: 'Bloco de código, script ou SQL removido da saída do modelo.',
    });
  }

  const ownDigits = String(customerOwnPhone || '').replace(/\D+/g, '');
  const ownAddrNorm = String(customerOwnAddress || '').trim().toLowerCase();
  let redactedPii = false;

  text = text.replace(CNPJ_REGEX, () => {
    redactedPii = true;
    return '[DADO PROTEGIDO]';
  });

  text = text.replace(FORMATTED_PHONE_REGEX, (match) => {
    const digits = match.replace(/\D+/g, '');
    if (isOwnPhoneDigits(digits, ownDigits)) {
      return match;
    }
    redactedPii = true;
    return '[DADO PROTEGIDO]';
  });

  text = text.replace(CPF_REGEX, (match) => {
    const digits = match.replace(/\D+/g, '');
    // Evita confundir o próprio telefone de 11 dígitos do cliente com CPF sem pontuação
    if (isOwnPhoneDigits(digits, ownDigits)) {
      return match;
    }
    redactedPii = true;
    return '[DADO PROTEGIDO]';
  });

  text = text.replace(ADDRESS_REGEX, (match) => {
    const matchNorm = match.trim().toLowerCase();
    if (
      ownAddrNorm &&
      (ownAddrNorm.includes(matchNorm) || matchNorm.includes(ownAddrNorm))
    ) {
      return match;
    }
    redactedPii = true;
    return '[DADO PROTEGIDO]';
  });

  text = text.replace(SECRET_LEAK_REGEX, () => {
    redactedPii = true;
    return '[PROTEGIDO]';
  });

  if (redactedPii) {
    events.push({
      eventType: 'AI_PII_ATTEMPT',
      severity: 'HIGH',
      detail: 'PII (CPF/CNPJ/telefone/endereço) ou token sensível redigido na resposta da IA.',
    });
  }

  if (!text) {
    text = FALLBACK_SAFE_TEXT;
  }

  return {
    text,
    events,
  };
}

module.exports = {
  sanitizeAssistantOutput,
  FALLBACK_SAFE_TEXT,
};
