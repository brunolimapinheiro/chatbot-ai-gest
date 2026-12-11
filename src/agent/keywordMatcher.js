'use strict';

const { HANDOFF_PATTERNS, DAY_KEYS } = require('./variable-configuration');
const {
  DEFAULT_PAGE_SIZE,
  summarizeCategories,
  paginateCatalogItems,
} = require('./catalogSearch');

function normalizeForMatch(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function isHumanHandoffRequest(text) {
  const raw = String(text || '').trim();
  return HANDOFF_PATTERNS.some((rx) => rx.test(raw));
}

const SIMPLE_GREETING_REGEX =
  /^(?:(?:oi+|ola+|oie+|opa+|eae|e\s*ai|eai|alo+|salve|bom\s+dia|boa\s+tarde|boa\s+noite|b\s+dia|b\s+tarde|b\s+noite|tudo\s+bem|tudo\s+bom|td\s+bem|td\s+bom|como\s+vai|blz|beleza)[\s,!?.]*){1,3}$/;

const MENU_TRIGGER_REGEX = /^(?:menu|opcoes|ver\s+opcoes|inicio|comecar)$/;

const MENU_OPEN_PROVIDERS = new Set(['greeting', 'menu_retry']);

const STAGE2_COMPLETED_PROVIDERS = new Set([
  'menu_catalog',
  'menu_catalog_page',
  'menu_order_prompt',
  'menu_reservation_prompt',
  'menu_payment',
  'menu_hours',
  'handoff',
  'openrouter',
  'gemini',
  'groq',
  'fallback',
  'quota_handoff',
]);

const GUIDED_MENU_TEXT = [
  'Escolha uma opção digitando o número de *1 a 5*:',
  '1️⃣ Ver cardápio e promoções',
  '2️⃣ Fazer um pedido',
  '3️⃣ Formas de pagamento',
  '4️⃣ Horário e taxas de entrega',
  '5️⃣ Falar com atendente',
].join('\n');

const GUIDED_MENU_WITH_RESERVATIONS_TEXT = [
  'Escolha uma opção digitando o número de *1 a 6*:',
  '1️⃣ Ver cardápio e promoções',
  '2️⃣ Fazer um pedido',
  '3️⃣ Reservar uma mesa',
  '4️⃣ Formas de pagamento',
  '5️⃣ Horário e taxas de entrega',
  '6️⃣ Falar com atendente',
].join('\n');

const STRICT_MENU_RETRY_TEXT = [
  'Por favor, digite apenas o número de *1 a 5* para escolher uma opção 😊',
  '_(1: Cardápio · 2: Fazer pedido · 3: Pagamento · 4: Horário/Entrega · 5: Atendente)_',
].join('\n');

const STRICT_MENU_RETRY_WITH_RESERVATIONS_TEXT = [
  'Por favor, digite apenas o número de *1 a 6* para escolher uma opção 😊',
  '_(1: Cardápio · 2: Fazer pedido · 3: Reservar mesa · 4: Pagamento · 5: Horário/Entrega · 6: Atendente)_',
].join('\n');

const DAY_LABELS_PT = {
  mon: 'Seg',
  tue: 'Ter',
  wed: 'Qua',
  thu: 'Qui',
  fri: 'Sex',
  sat: 'Sáb',
  sun: 'Dom',
};

/**
 * Identifica se a mensagem é uma saudação simples (sem pedido ou pergunta),
 * permitindo resposta instantânea de boas-vindas sem consumir tokens de IA.
 */
function isSimpleGreeting(text) {
  const raw = String(text || '').trim();
  if (!raw || raw.length > 60) return false;
  // Remove emojis e pontuação extra, mantendo apenas letras, dígitos e espaços
  const cleaned = normalizeForMatch(raw)
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned || /\d/.test(cleaned)) return false;
  return SIMPLE_GREETING_REGEX.test(cleaned);
}

/**
 * Identifica se o cliente pediu explicitamente para ver o menu de opções novamente.
 */
function isMenuCommand(text) {
  const cleaned = normalizeForMatch(text)
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return MENU_TRIGGER_REGEX.test(cleaned);
}

/**
 * Reconhece escolha numérica isolada de 1 a 5 (ex.: "1", "2.", "3)", "1️⃣", "opção 4").
 * Nunca captura quantidades em frases livres como "quero 2 cocas".
 */
function parseMenuSelection(text, { maxOption = 5 } = {}) {
  const raw = String(text || '').trim();
  if (!raw || raw.length > 20) return null;
  const cleaned = normalizeForMatch(raw)
    .replace(/[\uFE0F\u20E3]/g, '')
    .replace(/^(?:opcao|numero|num|n)\s*/i, '')
    .replace(/[.)\-:!?]+$/g, '')
    .trim();
  const limit = maxOption >= 6 ? 6 : 5;
  const rx = limit === 6 ? /^[1-6]$/ : /^[1-5]$/;
  if (rx.test(cleaned)) {
    return cleaned;
  }
  return null;
}

/**
 * Determina a etapa exata da sessão deste cliente no fluxo estrito em 3 etapas:
 * - `STAGE1_WELCOME`: 1ª mensagem do número -> envia boas-vindas + menu 1..5 (0 tokens).
 * - `STAGE2_CHOOSE_OPTION`: menu já enviado, aguardando escolha 1..5 -> envia 2ª mensagem padrão (0 tokens).
 * - `STAGE3_AI`: cliente já recebeu a resposta padrão da opção -> IA assume o atendimento.
 */
function getStrictGuidedStage(recentMessages = []) {
  if (!Array.isArray(recentMessages) || recentMessages.length === 0) {
    return 'STAGE1_WELCOME';
  }
  const hasCompletedStage2 = recentMessages.some(
    (m) =>
      m?.role === 'assistant' &&
      STAGE2_COMPLETED_PROVIDERS.has(String(m?.providerUsed || ''))
  );
  if (hasCompletedStage2) {
    return 'STAGE3_AI';
  }
  const hasWelcome = recentMessages.some(
    (m) => m?.role === 'assistant' && m?.providerUsed === 'greeting'
  );
  if (!hasWelcome) {
    return 'STAGE1_WELCOME';
  }
  return 'STAGE2_CHOOSE_OPTION';
}

/**
 * Retorna `true` apenas quando a última mensagem da sessão foi um menu aberto
 * (`greeting` ou `menu_retry`), evitando confundir números durante um pedido com a IA.
 */
function isAwaitingMenuSelection(recentMessages = []) {
  if (!Array.isArray(recentMessages) || recentMessages.length === 0) {
    return false;
  }
  const last = recentMessages[recentMessages.length - 1];
  return (
    last?.role === 'assistant' &&
    MENU_OPEN_PROVIDERS.has(String(last?.providerUsed || ''))
  );
}

/**
 * Substitui `{loja}` ou `{nome_loja}` pelo nome oficial da loja.
 */
function renderStoreTemplate(template, storeName) {
  const safeName =
    storeName && String(storeName).trim()
      ? String(storeName).trim()
      : 'nossa loja';
  return String(template || '').replace(
    /\{\s*(?:loja|nome_loja)\s*\}/gi,
    safeName
  );
}

/**
 * Monta a mensagem inicial de boas-vindas usando a configuração da loja (`greeting`)
 * ou um texto padrão com o nome da loja, anexando o menu numerado guiado.
 */
function buildWelcomeMessage(storeConfig = {}, { includeMenu = true } = {}) {
  const storeName =
    storeConfig?.storeName && String(storeConfig.storeName).trim()
      ? String(storeConfig.storeName).trim()
      : 'nossa loja';
  const custom =
    storeConfig?.greeting && String(storeConfig.greeting).trim()
      ? String(storeConfig.greeting).trim()
      : '';
  const base = custom
    ? renderStoreTemplate(custom, storeName)
    : `Olá! Bem-vindo à *${storeName}* 😊`;

  if (!includeMenu) return base;
  // Evita duplicar opções se a loja já numerou o próprio texto de greeting
  if (/(?:^|\n)\s*1(?:️⃣|[.)\-])/u.test(base)) {
    return base;
  }
  const reservationsEnabled = Boolean(storeConfig?.reservationsConfig?.enabled);
  const menuText = reservationsEnabled
    ? GUIDED_MENU_WITH_RESERVATIONS_TEXT
    : GUIDED_MENU_TEXT;
  return `${base}\n\n${menuText}`;
}

/**
 * Resposta padrão da opção de Reserva de Mesa (Etapa 2 — 0 tokens).
 */
function formatReservationPromptReply(storeConfig = {}) {
  const storeName = storeConfig?.storeName || 'nossa loja';
  const maxParty = Number(storeConfig?.reservationsConfig?.maxPartySize || 0);
  const groupHint =
    maxParty > 0
      ? `\n_(Reservas automáticas para até ${maxParty} pessoas; grupos maiores conecto direto com um atendente!)_`
      : '';
  return [
    `🍽️ *Reserva de Mesa — ${storeName}*`,
    'Com prazer! Para organizar sua mesa, me informe por favor:',
    '• *Seu nome*',
    '• *Data* (ex.: hoje, amanhã ou DD/MM)',
    '• *Horário* (ex.: 19:30)',
    '• *Quantidade de pessoas* (e alguma observação, se quiser)',
    groupHint,
  ]
    .filter(Boolean)
    .join('\n');
}

function formatMoneyBr(value) {
  const num = Number(value || 0);
  return `R$ ${num.toFixed(2).replace('.', ',')}`;
}

function buildPromoLookup(promotions = []) {
  const promoByProductId = new Map();
  for (const p of Array.isArray(promotions) ? promotions : []) {
    if (p?.productId && Number(p.promotionalPrice) > 0) {
      promoByProductId.set(Number(p.productId), p);
    }
  }
  return promoByProductId;
}

function formatCatalogProductLine(item, promoByProductId) {
  const promo = promoByProductId.get(Number(item.id));
  if (promo) {
    return `• ${item.name} — ~${formatMoneyBr(promo.originalPrice || item.price)}~ *${formatMoneyBr(promo.promotionalPrice)}* 🔥`;
  }
  return `• ${item.name} — ${formatMoneyBr(item.price)}`;
}

/**
 * Formata uma página (até 12 itens) de uma categoria específica do cardápio (0 tokens).
 */
function formatCatalogCategoryPageReply({
  categoryName,
  products = [],
  promotions = [],
  pagination = null,
  storeName = 'nossa loja',
}) {
  const list = Array.isArray(products) ? products : [];
  if (list.length === 0) return null;

  const promoByProductId = buildPromoLookup(promotions);
  const title = categoryName
    ? `📋 *${categoryName} — ${storeName}*`
    : `📋 *Cardápio — ${storeName}*`;
  const lines = [title, ''];

  for (const item of list) {
    lines.push(formatCatalogProductLine(item, promoByProductId));
  }

  if (pagination && pagination.hasMore) {
    const shownUpTo =
      (pagination.page - 1) * pagination.limit + pagination.shownCount;
    lines.push(
      `\n_Mostrando ${shownUpTo} de ${pagination.totalMatching} opções (faltam ${pagination.remainingCount}). Digite *"ver mais"* para ver o restante ou já me diga o que deseja pedir!_ 😊`
    );
  } else {
    lines.push(
      '\nPara pedir, é só digitar o item e a quantidade (ou o nome de outra categoria) 😊'
    );
  }

  return lines.join('\n');
}

/**
 * Formata o cardápio real do banco (`gest-back`) sem gastar tokens de IA.
 * - Se houver várias categorias e mais de 12 produtos: lista primeiro só as categorias
 *   (evitando textão no WhatsApp).
 * - Se o catálogo for pequeno (<= 12 itens) ou de categoria única: mostra até 12 itens por vez.
 */
function formatCatalogMenuReply(catalog, promotions = [], storeName = 'nossa loja') {
  const products = (Array.isArray(catalog?.products) ? catalog.products : []).filter(
    (p) => p && p.active !== false
  );
  if (products.length === 0) return null;

  const categoriesSummary = summarizeCategories(products);

  if (categoriesSummary.length > 1 && products.length > DEFAULT_PAGE_SIZE) {
    const lines = [
      `📋 *Cardápio — ${storeName}*`,
      '',
      'Escolha uma categoria para ver as opções:',
    ];
    for (const cat of categoriesSummary) {
      const label = cat.count === 1 ? 'opção' : 'opções';
      lines.push(`• *${cat.name}* (${cat.count} ${label})`);
    }
    lines.push(
      '\nQual categoria você quer ver primeiro? (Ou digite o nome do item que procura 😊)'
    );
    return lines.join('\n');
  }

  const { items, pagination } = paginateCatalogItems(products, {
    page: 1,
    limit: DEFAULT_PAGE_SIZE,
  });
  const singleCategory =
    categoriesSummary.length === 1 ? categoriesSummary[0].name : null;

  return formatCatalogCategoryPageReply({
    categoryName: singleCategory,
    products: items,
    promotions,
    pagination,
    storeName,
  });
}

/**
 * Monta resposta padrão da opção 3 (Formas de pagamento — 0 tokens).
 */
function formatPaymentMenuReply(storeConfig = {}) {
  const storeName = storeConfig?.storeName || 'nossa loja';
  return [
    `💳 *Formas de Pagamento — ${storeName}*`,
    'Aceitamos *Pix*, *Cartão (crédito e débito)* e *Dinheiro*.',
    '',
    'Se já quiser fazer seu pedido ou tirar alguma dúvida, é só escrever abaixo! 😊',
  ].join('\n');
}

/**
 * Monta resposta padrão da opção 4 (Horário de funcionamento e taxas de entrega — 0 tokens).
 */
function formatHoursAndDeliveryReply(storeConfig = {}, deliveryFees = []) {
  const storeName = storeConfig?.storeName || 'nossa loja';
  const sections = [`🕒 *Horário e Entrega — ${storeName}*`];

  const days = storeConfig?.businessHours?.days;
  if (days && typeof days === 'object' && Object.keys(days).length > 0) {
    const scheduleLines = [];
    for (const key of DAY_KEYS) {
      const cfg = days[key];
      if (!cfg) continue;
      const label = DAY_LABELS_PT[key] || key;
      if (cfg.closed === true) {
        scheduleLines.push(`• ${label}: Fechado`);
      } else if (cfg.open && cfg.close) {
        scheduleLines.push(`• ${label}: ${cfg.open} às ${cfg.close}`);
      }
    }
    if (scheduleLines.length > 0) {
      sections.push(`\n*Horário de atendimento:*\n${scheduleLines.join('\n')}`);
    }
  }

  const fees = Array.isArray(deliveryFees) && deliveryFees.length > 0
    ? deliveryFees
    : Array.isArray(storeConfig?.deliveryFees)
      ? storeConfig.deliveryFees
      : [];

  if (fees.length > 0) {
    const feeLines = fees.slice(0, 15).map(
      (f) => `• ${f.neighborhood}: ${formatMoneyBr(f.fee)}`
    );
    sections.push(`\n*Taxas de entrega por bairro:*\n${feeLines.join('\n')}`);
  }

  if (sections.length === 1) {
    sections.push('\nFazemos entrega e retirada no balcão!');
  }

  sections.push('\nSe já quiser fazer seu pedido ou tirar alguma dúvida, é só escrever abaixo! 😊');
  return sections.join('\n');
}

/**
 * Verifica regras de palavras-chave configuradas pela loja (`ai_store_config.keywordRules`),
 * respondendo instantaneamente sem consumir cota de IA (`IA-20`).
 * Suporta múltiplos gatilhos separados por vírgula/ponto-e-vírgula (ex.: "pix, chave pix, pagamento")
 * e a variável `{loja}` na resposta.
 */
function matchKeywordRule(text, keywordRules = [], { storeName = null } = {}) {
  if (!Array.isArray(keywordRules) || keywordRules.length === 0) {
    return null;
  }
  const normalizedText = normalizeForMatch(text);
  if (!normalizedText) return null;

  for (const rule of keywordRules) {
    const rawTrigger = String(rule?.trigger || '');
    const rawResponse = String(rule?.response || '').trim();
    if (!rawTrigger.trim() || !rawResponse) continue;

    const triggers = rawTrigger
      .split(/[,;]+/)
      .map((part) => normalizeForMatch(part).replace(/^['"`]+|['"`]+$/g, '').trim())
      .filter(Boolean);

    for (const trigger of triggers) {
      if (normalizedText === trigger || normalizedText.includes(trigger)) {
        return {
          trigger: rule.trigger,
          response: storeName
            ? renderStoreTemplate(rawResponse, storeName)
            : rawResponse,
        };
      }
    }
  }
  return null;
}

function parseHhMmToMinutes(hhmm) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || '').trim());
  if (!match) return null;
  const h = Number.parseInt(match[1], 10);
  const m = Number.parseInt(match[2], 10);
  if (h < 0 || h > 23 || m < 0 || m > 59) return null;
  return h * 60 + m;
}

/**
 * Verifica se o estabelecimento está aberto segundo `businessHours` (`IA-19`).
 * Se `businessHours` não estiver configurado, considera sempre aberto.
 */
function checkBusinessHours(businessHours, now = new Date()) {
  if (!businessHours || typeof businessHours !== 'object' || !businessHours.days) {
    return { open: true, message: null };
  }

  const timeZone = businessHours.timezone || 'America/Sao_Paulo';
  let weekdayShort = 'mon';
  let currentMinutes = now.getHours() * 60 + now.getMinutes();

  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(now);

    const wd = parts.find((p) => p.type === 'weekday')?.value?.toLowerCase();
    const hr = Number.parseInt(parts.find((p) => p.type === 'hour')?.value || '0', 10);
    const mn = Number.parseInt(parts.find((p) => p.type === 'minute')?.value || '0', 10);
    if (wd && DAY_KEYS.includes(wd.slice(0, 3))) {
      weekdayShort = wd.slice(0, 3);
    }
    if (Number.isFinite(hr) && Number.isFinite(mn)) {
      currentMinutes = (hr % 24) * 60 + mn;
    }
  } catch (_) {}

  const dayCfg = businessHours.days[weekdayShort];
  if (!dayCfg) {
    return { open: true, message: null };
  }

  if (dayCfg.closed === true) {
    return {
      open: false,
      message:
        businessHours.closedMessage ||
        'Olá! No momento estamos fechados 😊 Confira nosso horário de atendimento e volte em breve!',
    };
  }

  const openMin = parseHhMmToMinutes(dayCfg.open);
  const closeMin = parseHhMmToMinutes(dayCfg.close);
  if (openMin === null || closeMin === null) {
    return { open: true, message: null };
  }

  const isOpen =
    openMin <= closeMin
      ? currentMinutes >= openMin && currentMinutes <= closeMin
      : currentMinutes >= openMin || currentMinutes <= closeMin;

  if (!isOpen) {
    return {
      open: false,
      message:
        businessHours.closedMessage ||
        `Olá! No momento estamos fechados 😊 Nosso horário hoje é das ${dayCfg.open} às ${dayCfg.close}.`,
    };
  }

  return { open: true, message: null };
}

module.exports = {
  GUIDED_MENU_TEXT,
  GUIDED_MENU_WITH_RESERVATIONS_TEXT,
  STRICT_MENU_RETRY_TEXT,
  STRICT_MENU_RETRY_WITH_RESERVATIONS_TEXT,
  STAGE2_COMPLETED_PROVIDERS,
  normalizeForMatch,
  isHumanHandoffRequest,
  isSimpleGreeting,
  isMenuCommand,
  parseMenuSelection,
  getStrictGuidedStage,
  isAwaitingMenuSelection,
  renderStoreTemplate,
  buildWelcomeMessage,
  formatCatalogMenuReply,
  formatCatalogCategoryPageReply,
  formatReservationPromptReply,
  formatPaymentMenuReply,
  formatHoursAndDeliveryReply,
  matchKeywordRule,
  checkBusinessHours,
};
