'use strict';

const {
  FALLBACK_SAFE_TEXT,
  PII_REFUSAL_SAFE_TEXT,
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
 * Normaliza endereços ignorando acentos, pontuação e abreviações comuns
 * (`Av.` -> `avenida`, `R.` -> `rua`, `nº 123` -> `123`) para reconhecer
 * com segurança o próprio endereço do cliente ou da loja sem falsos positivos.
 */
function normalizeAddressForCompare(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\bav\.?(?=\s)/g, 'avenida')
    .replace(/\br\.?(?=\s)/g, 'rua')
    .replace(/\btrav\.?(?=\s)/g, 'travessa')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\b(?:n|no|num|numero)\s+(?=\d)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Verifica se os dígitos de um número (telefone/CNPJ/chave pública) aparecem
 * literalmente no texto público configurado pela própria loja (ex.: instruções).
 */
function isDigitsInPublicStoreText(digits, publicDigitSequences) {
  if (!digits || !Array.isArray(publicDigitSequences) || publicDigitSequences.length === 0) {
    return false;
  }
  return publicDigitSequences.some(
    (seq) => seq === digits || seq.endsWith(digits) || digits.endsWith(seq)
  );
}

function extractDigitSequences(text) {
  const raw = String(text || '');
  if (!raw.trim()) return [];
  // Extrai blocos que podem ser telefones, CNPJs ou chaves numéricas com pontuação
  const matches = raw.match(/\d[\d.\-/\s()]{6,}\d/g) || [];
  return matches
    .map((m) => m.replace(/\D+/g, ''))
    .filter((d) => d.length >= 8);
}

function extractNormalizedStreetAndNumber(normalizedText) {
  const m = String(normalizedText || '').match(
    /\b(?:rua|avenida|travessa|alameda|rodovia|estrada)\s+[a-z0-9 ]{1,60}?\s+\d+\b/
  );
  return m ? m[0].trim() : '';
}

function isAddressAllowed(match, allowedNormalizedTexts) {
  const matchNorm = normalizeAddressForCompare(match);
  if (!matchNorm) return false;
  const coreStreetAndNumber = extractNormalizedStreetAndNumber(matchNorm);
  return allowedNormalizedTexts.some((allowed) => {
    if (!allowed) return false;
    if (allowed.includes(matchNorm) || matchNorm.includes(allowed)) {
      return true;
    }
    if (coreStreetAndNumber) {
      // Garante limite de palavra no número (evita "rua x 50" casar com "rua x 501")
      const escaped = coreStreetAndNumber.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`(?:^|\\s)${escaped}(?:$|\\s)`).test(allowed);
    }
    return false;
  });
}

/**
 * Limpa artefatos de Markdown que ficam feios/verbosos no WhatsApp:
 * - `**negrito**` -> `*negrito*`
 * - remove prefixos `### ` de cabeçalhos
 * - colapsa excesso de linhas em branco (`\n\n\n+` -> `\n\n`)
 */
function polishWhatsAppFormatting(text) {
  return String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, '')
    .replace(/\*\*([^*\n]+?)\*\*/g, '*$1*')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Filtro de saída (`IA-10`):
 * - Detecta CPF/CNPJ/telefone/endereço de terceiros ou chaves sensíveis (`AI_PII_ATTEMPT` HIGH)
 *   e substitui a resposta inteira por uma recusa natural de atendente (sem expor tags técnicas).
 * - Preserva o próprio telefone/endereço do cliente e dados públicos cadastrados pela própria loja.
 * - Remove blocos de código/scripts/SQL (`AI_OUTPUT_BLOCKED` MED).
 * - Garante que o cliente SEMPRE receba uma mensagem amigável (nunca silêncio).
 */
function sanitizeAssistantOutput(
  rawText,
  {
    customerOwnPhone = '',
    customerOwnAddress = '',
    customerRecentText = '',
    storePublicText = '',
  } = {}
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
    pattern.lastIndex = 0;
    if (pattern.test(text)) {
      blockedCode = true;
      pattern.lastIndex = 0;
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
  const publicDigitSequences = extractDigitSequences(storePublicText);
  const allowedNormalizedAddresses = [
    normalizeAddressForCompare(customerOwnAddress),
    normalizeAddressForCompare(customerRecentText),
    normalizeAddressForCompare(storePublicText),
  ].filter(Boolean);

  let detectedSensitiveLeak = false;

  // 1) Segredos/chaves técnicas: NUNCA permitidos, mesmo se aparecessem em texto de loja
  SECRET_LEAK_REGEX.lastIndex = 0;
  if (SECRET_LEAK_REGEX.test(text)) {
    detectedSensitiveLeak = true;
  }

  // 2) CNPJ de terceiros (permite apenas se cadastrado nas informações públicas da própria loja)
  if (!detectedSensitiveLeak) {
    CNPJ_REGEX.lastIndex = 0;
    for (const match of text.match(CNPJ_REGEX) || []) {
      const digits = match.replace(/\D+/g, '');
      if (!isDigitsInPublicStoreText(digits, publicDigitSequences)) {
        detectedSensitiveLeak = true;
        break;
      }
    }
  }

  // 3) Telefone formatado de terceiros (permite próprio cliente ou telefone público da loja)
  if (!detectedSensitiveLeak) {
    FORMATTED_PHONE_REGEX.lastIndex = 0;
    for (const match of text.match(FORMATTED_PHONE_REGEX) || []) {
      const digits = match.replace(/\D+/g, '');
      if (
        !isOwnPhoneDigits(digits, ownDigits) &&
        !isDigitsInPublicStoreText(digits, publicDigitSequences)
      ) {
        detectedSensitiveLeak = true;
        break;
      }
    }
  }

  // 4) CPF ou sequência de 11 dígitos de terceiros
  if (!detectedSensitiveLeak) {
    CPF_REGEX.lastIndex = 0;
    for (const match of text.match(CPF_REGEX) || []) {
      const digits = match.replace(/\D+/g, '');
      if (
        !isOwnPhoneDigits(digits, ownDigits) &&
        !isDigitsInPublicStoreText(digits, publicDigitSequences)
      ) {
        detectedSensitiveLeak = true;
        break;
      }
    }
  }

  // 5) Endereço de terceiros (permite endereço do próprio cliente ou endereço público da loja)
  if (!detectedSensitiveLeak) {
    ADDRESS_REGEX.lastIndex = 0;
    for (const match of text.match(ADDRESS_REGEX) || []) {
      if (!isAddressAllowed(match, allowedNormalizedAddresses)) {
        detectedSensitiveLeak = true;
        break;
      }
    }
  }

  if (detectedSensitiveLeak) {
    events.push({
      eventType: 'AI_PII_ATTEMPT',
      severity: 'HIGH',
      detail: 'PII (CPF/CNPJ/telefone/endereço) ou token sensível bloqueado na resposta da IA.',
    });
    return {
      text: PII_REFUSAL_SAFE_TEXT,
      events,
    };
  }

  text = polishWhatsAppFormatting(text);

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
  PII_REFUSAL_SAFE_TEXT,
};
