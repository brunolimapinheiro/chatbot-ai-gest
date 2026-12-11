'use strict';

const DEFAULT_PAGE_SIZE = 12;
const MAX_PAGE_SIZE = 30;

const STOP_WORDS = new Set([
  'de',
  'da',
  'do',
  'das',
  'dos',
  'com',
  'sem',
  'para',
  'pra',
  'por',
  'em',
  'na',
  'no',
  'nas',
  'nos',
  'um',
  'uma',
  'uns',
  'umas',
  'os',
  'as',
  'e',
  'ou',
  'tem',
  'voce',
  'voces',
  'quero',
  'queria',
  'ver',
  'mostrar',
  'mostra',
  'cardapio',
  'opcoes',
  'opcao',
]);

/**
 * Grupos de sinônimos comuns de restaurantes/lanchonetes em PT-BR.
 * Todos os termos devem estar normalizados (minúsculos, sem acento e no singular).
 */
const SYNONYM_GROUPS = [
  ['hamburguer', 'burger', 'burguer', 'lanche', 'sanduiche', 'artesanal', 'smash'],
  ['refri', 'refrigerante', 'coca', 'guarana', 'fanta', 'sprite', 'pepsi'],
  ['batata', 'frita', 'porcao'],
  ['suco', 'bebida', 'drink'],
  ['cerveja', 'chopp', 'bebida'],
  ['sobremesa', 'doce', 'acai', 'pudim', 'torta', 'brownie', 'sorvete'],
  ['esfiha', 'esfirra'],
  ['pastel', 'salgado'],
];

const SYNONYM_MAP = new Map();
for (const group of SYNONYM_GROUPS) {
  for (const term of group) {
    if (!SYNONYM_MAP.has(term)) {
      SYNONYM_MAP.set(term, new Set());
    }
    for (const peer of group) {
      if (peer !== term) {
        SYNONYM_MAP.get(term).add(peer);
      }
    }
  }
}

const BURGER_TERMS = new Set(['hamburguer', 'burger', 'burguer', 'smash']);

/**
 * Normaliza texto para busca tolerante: remove acentos, pontuação e maiúsculas.
 */
function normalizeCatalogText(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Reduz plurais comuns em português para o radical aproximado.
 * Ex.: "hamburgueres" -> "hamburguer", "porcoes" -> "porcao", "pizzas" -> "pizza".
 */
function stemCatalogToken(token) {
  const t = normalizeCatalogText(token).replace(/\s+/g, '');
  if (t.length <= 3) return t;
  if (t.endsWith('oes') || t.endsWith('aes') || t.endsWith('aos')) {
    return `${t.slice(0, -3)}ao`;
  }
  if (t.endsWith('eis') && t.length > 5) {
    return `${t.slice(0, -3)}el`;
  }
  if (t.endsWith('ais') && t.length > 4) {
    return `${t.slice(0, -3)}al`;
  }
  if (t.endsWith('ois') && t.length > 4) {
    return `${t.slice(0, -3)}ol`;
  }
  if (/(r|z|n)es$/.test(t) && t.length > 4) {
    return t.slice(0, -2);
  }
  if (t.endsWith('s') && !t.endsWith('ss') && t.length > 3) {
    return t.slice(0, -1);
  }
  return t;
}

function tokenizeCatalogText(value) {
  const normalized = normalizeCatalogText(value);
  if (!normalized) return [];
  return normalized
    .split(' ')
    .map((w) => w.trim())
    .filter((w) => w.length >= 2 && !STOP_WORDS.has(w));
}

function getTokenSynonyms(token) {
  const stem = stemCatalogToken(token);
  const peers = SYNONYM_MAP.get(stem);
  return peers ? Array.from(peers) : [];
}

function isBurgerQuery(tokens) {
  return tokens.some((t) => BURGER_TERMS.has(stemCatalogToken(t)));
}

function looksLikeXSanduiche(productName) {
  const raw = String(productName || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
  return /^x[\s-]+[a-z]/.test(raw);
}

/**
 * Agrupa e resume todas as categorias reais cadastradas na loja.
 * @param {Array<{ category?: string }>} products
 * @returns {Array<{ name: string, count: number }>}
 */
function summarizeCategories(products) {
  const counts = new Map();
  for (const prod of Array.isArray(products) ? products : []) {
    if (!prod) continue;
    const name = String(prod.category || 'Geral').trim() || 'Geral';
    counts.set(name, (counts.get(name) || 0) + 1);
  }
  return Array.from(counts.entries()).map(([name, count]) => ({ name, count }));
}

/**
 * Calcula afinidade entre um termo pedido e o nome real de uma categoria.
 * Quanto maior o score, mais exato o match (0 = não combina).
 */
function scoreCategoryMatch(requestedCategory, candidateCategory) {
  const reqNorm = normalizeCatalogText(requestedCategory);
  const candNorm = normalizeCatalogText(candidateCategory);
  if (!reqNorm || !candNorm) return 0;

  if (reqNorm === candNorm) return 100;

  const reqStem = stemCatalogToken(reqNorm);
  const candStem = stemCatalogToken(candNorm);
  if (reqStem && reqStem === candStem) return 95;

  if (candNorm.includes(reqNorm) || reqNorm.includes(candNorm)) return 85;
  if (reqStem.length >= 4 && (candNorm.includes(reqStem) || candStem.includes(reqStem))) {
    return 80;
  }

  const reqTokens = tokenizeCatalogText(reqNorm);
  const candTokens = tokenizeCatalogText(candNorm);
  const candStems = new Set(candTokens.map(stemCatalogToken));

  let directTokenHits = 0;
  let synonymHits = 0;
  for (const rt of reqTokens) {
    const rStem = stemCatalogToken(rt);
    if (
      candStems.has(rStem) ||
      candTokens.some((ct) => ct.startsWith(rStem) || rStem.startsWith(stemCatalogToken(ct)))
    ) {
      directTokenHits += 1;
      continue;
    }
    const synonyms = getTokenSynonyms(rt);
    if (
      synonyms.some(
        (syn) =>
          candStems.has(syn) ||
          candNorm.includes(syn)
      )
    ) {
      synonymHits += 1;
    }
  }

  if (directTokenHits > 0) {
    return 65 + Math.min(15, directTokenHits * 10);
  }
  if (synonymHits > 0) {
    return 45 + Math.min(10, synonymHits * 5);
  }
  return 0;
}

/**
 * Retorna os nomes exatos das categorias da loja que combinam com o texto pedido.
 */
function resolveMatchingCategories(requestedCategory, availableCategories) {
  const scored = [];
  for (const cat of Array.isArray(availableCategories) ? availableCategories : []) {
    const catName = typeof cat === 'string' ? cat : cat?.name;
    if (!catName) continue;
    const score = scoreCategoryMatch(requestedCategory, catName);
    if (score > 0) {
      scored.push({ name: catName, score });
    }
  }
  if (scored.length === 0) return [];
  scored.sort((a, b) => b.score - a.score);
  const bestScore = scored[0].score;
  // Se houve match direto forte (>= 80), prioriza apenas matches fortes para não misturar categorias secundárias
  const threshold = bestScore >= 80 ? 80 : 45;
  return scored.filter((s) => s.score >= threshold).map((s) => s.name);
}

/**
 * Calcula relevância de um produto para um termo de busca `q`,
 * considerando nome, categoria, descrição, acentos, plurais e sinônimos.
 */
function scoreProductMatch(product, queryText) {
  const qNorm = normalizeCatalogText(queryText);
  if (!qNorm) return 1;

  const nameNorm = normalizeCatalogText(product?.name);
  const catNorm = normalizeCatalogText(product?.category);
  const descNorm = normalizeCatalogText(product?.description);
  const combinedNorm = `${nameNorm} ${catNorm} ${descNorm}`.trim();

  if (nameNorm === qNorm) return 120;
  if (nameNorm.includes(qNorm)) return 100;

  const catScore = scoreCategoryMatch(qNorm, product?.category || '');

  const qTokens = tokenizeCatalogText(qNorm);
  if (qTokens.length === 0) {
    return combinedNorm.includes(qNorm) ? 90 : catScore;
  }

  const nameTokens = tokenizeCatalogText(nameNorm);
  const catTokens = tokenizeCatalogText(catNorm);
  const descTokens = tokenizeCatalogText(descNorm);
  const nameStems = new Set(nameTokens.map(stemCatalogToken));
  const allStems = new Set(
    [...nameTokens, ...catTokens, ...descTokens].map(stemCatalogToken)
  );

  let matchedCount = 0;
  let score = 0;

  for (const qt of qTokens) {
    const qStem = stemCatalogToken(qt);
    if (
      nameStems.has(qStem) ||
      nameNorm.includes(qStem) ||
      (qStem.length >= 4 && nameTokens.some((nt) => nt.startsWith(qStem)))
    ) {
      matchedCount += 1;
      score += 40;
      continue;
    }
    if (
      allStems.has(qStem) ||
      catNorm.includes(qStem) ||
      descNorm.includes(qStem)
    ) {
      matchedCount += 1;
      score += 30;
      continue;
    }
    const synonyms = getTokenSynonyms(qt);
    const hasSynInName = synonyms.some(
      (syn) => nameStems.has(syn) || nameNorm.includes(syn)
    );
    const hasSynAnywhere =
      hasSynInName ||
      synonyms.some((syn) => allStems.has(syn) || combinedNorm.includes(syn));

    if (hasSynInName) {
      matchedCount += 1;
      score += 24;
    } else if (hasSynAnywhere) {
      matchedCount += 1;
      score += 18;
    }
  }

  // Produtos como "X-Bacon" / "X-Tudo" correspondem a buscas por "hambúrguer"
  if (matchedCount === 0 && isBurgerQuery(qTokens) && looksLikeXSanduiche(product?.name)) {
    matchedCount = 1;
    score = 26;
  }

  if (catScore > 0 && score < catScore) {
    return catScore;
  }
  if (matchedCount === 0) return 0;

  // Bônus se todos os termos relevantes bateram
  if (matchedCount === qTokens.length) {
    score += 20;
  }
  return score;
}

/**
 * Filtra o catálogo completo em memória com tolerância a acentos, plurais e sinônimos.
 * Nunca retorna falso-vazio por divergência simples de nome de categoria (ex.: "Hambúrguer" vs "Hambúrgueres").
 */
function filterCatalogProducts(products, { category = null, q = null } = {}) {
  const activeList = (Array.isArray(products) ? products : []).filter(
    (p) => p && p.active !== false && p.isActive !== false
  );
  const categoriesSummary = summarizeCategories(activeList);

  let pool = activeList;
  let matchedCategories = [];
  let effectiveQuery = q ? String(q).trim() : '';

  if (category && String(category).trim()) {
    const reqCat = String(category).trim();
    matchedCategories = resolveMatchingCategories(reqCat, categoriesSummary);
    if (matchedCategories.length > 0) {
      const catSet = new Set(matchedCategories.map((c) => normalizeCatalogText(c)));
      pool = pool.filter((p) => catSet.has(normalizeCatalogText(p.category || 'Geral')));
    } else {
      // Se o texto passado em `category` não é nome de categoria (ex.: "hambúrguer" em loja cuja categoria é "Lanches"),
      // reaproveita como busca textual para não devolver falso-vazio.
      effectiveQuery = effectiveQuery ? `${reqCat} ${effectiveQuery}` : reqCat;
    }
  }

  if (effectiveQuery) {
    const scored = pool
      .map((item) => ({ item, score: scoreProductMatch(item, effectiveQuery) }))
      .filter((entry) => entry.score > 0);
    scored.sort((a, b) => b.score - a.score || String(a.item.name).localeCompare(String(b.item.name), 'pt-BR'));
    pool = scored.map((entry) => entry.item);
  }

  return {
    products: pool,
    matchedCategories,
    categoriesSummary,
  };
}

/**
 * Pagina uma lista de itens (padrão: 12 por mensagem no WhatsApp).
 */
function paginateCatalogItems(items, { page = 1, limit = DEFAULT_PAGE_SIZE } = {}) {
  const list = Array.isArray(items) ? items : [];
  const safeLimit = Math.min(
    MAX_PAGE_SIZE,
    Math.max(1, Number.parseInt(String(limit ?? DEFAULT_PAGE_SIZE), 10) || DEFAULT_PAGE_SIZE)
  );
  const totalMatching = list.length;
  const totalPages = Math.max(1, Math.ceil(totalMatching / safeLimit));
  const safePage = Math.min(
    totalPages,
    Math.max(1, Number.parseInt(String(page ?? 1), 10) || 1)
  );
  const start = (safePage - 1) * safeLimit;
  const sliced = list.slice(start, start + safeLimit);
  const shownUpTo = start + sliced.length;
  const remainingCount = Math.max(0, totalMatching - shownUpTo);

  return {
    items: sliced,
    pagination: {
      page: safePage,
      limit: safeLimit,
      totalMatching,
      shownCount: sliced.length,
      remainingCount,
      totalPages,
      hasMore: remainingCount > 0,
    },
  };
}

module.exports = {
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  normalizeCatalogText,
  stemCatalogToken,
  tokenizeCatalogText,
  summarizeCategories,
  scoreCategoryMatch,
  resolveMatchingCategories,
  scoreProductMatch,
  filterCatalogProducts,
  paginateCatalogItems,
};
