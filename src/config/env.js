'use strict';

const path = require('node:path');
const { initializeSecretVault } = require('./secretVault');

const ROOT_DIR = path.resolve(__dirname, '../..');
// 1) Migra qualquer segredo em texto puro do .env para secrets.dat e injeta do cofre em RAM.
//    Variáveis já definidas no ambiente (Railway/Docker/OS) sempre têm prioridade.
initializeSecretVault(ROOT_DIR);
// 2) Carrega configurações não sensíveis do .env (não sobrescreve process.env existente).
require('dotenv').config({ path: path.resolve(ROOT_DIR, '.env') });

function parseIntOrDefault(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseFloatInRange(value, fallback, min, max) {
  const parsed = Number.parseFloat(String(value ?? ''));
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function parseStoreTokens(rawJson) {
  if (!rawJson || !String(rawJson).trim()) {
    return {};
  }
  try {
    const parsed = JSON.parse(rawJson);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    const map = {};
    for (const [storeId, token] of Object.entries(parsed)) {
      if (token && typeof token === 'string' && token.trim()) {
        map[String(storeId).trim()] = token.trim();
      }
    }
    return map;
  } catch (err) {
    console.warn('[env] STORE_TOKENS_JSON inválido, ignorando:', err.message);
    return {};
  }
}

function parseAutoStartStores(rawCsv) {
  if (!rawCsv || !String(rawCsv).trim()) {
    return [];
  }
  return String(rawCsv)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseCsvWithDefault(rawValue, defaultList) {
  if (rawValue === undefined || rawValue === null) {
    return [...defaultList];
  }
  return String(rawValue)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function buildProviderCatalog(envObj) {
  const catalog = {
    gemini: {
      name: 'gemini',
      apiKey: (envObj.GEMINI_API_KEY || '').trim(),
      baseUrl: (
        envObj.GEMINI_BASE_URL ||
        'https://generativelanguage.googleapis.com/v1beta/openai'
      ).replace(/\/+$/, ''),
      model: (envObj.GEMINI_MODEL || 'gemini-2.5-flash').trim(),
      fallbackModels: parseCsvWithDefault(envObj.GEMINI_FALLBACK_MODELS, []),
    },
    groq: {
      name: 'groq',
      apiKey: (envObj.GROQ_API_KEY || '').trim(),
      baseUrl: (
        envObj.GROQ_BASE_URL || 'https://api.groq.com/openai/v1'
      ).replace(/\/+$/, ''),
      model: (envObj.GROQ_MODEL || 'llama-3.3-70b-versatile').trim(),
      fallbackModels: parseCsvWithDefault(envObj.GROQ_FALLBACK_MODELS, []),
    },
    mistral: {
      name: 'mistral',
      apiKey: (envObj.MISTRAL_API_KEY || '').trim(),
      baseUrl: (envObj.MISTRAL_BASE_URL || 'https://api.mistral.ai/v1').replace(
        /\/+$/,
        ''
      ),
      model: (envObj.MISTRAL_MODEL || 'mistral-small-latest').trim(),
    },
    openrouter: {
      name: 'openrouter',
      apiKey: (envObj.OPENROUTER_API_KEY || '').trim(),
      baseUrl: (
        envObj.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1'
      ).replace(/\/+$/, ''),
      model: (
        envObj.OPENROUTER_MODEL || 'google/gemini-2.5-flash'
      ).trim(),
      fallbackModels: parseCsvWithDefault(envObj.OPENROUTER_FALLBACK_MODELS, [
        'openai/gpt-4o-mini',
        'meta-llama/llama-3.3-70b-instruct',
      ]),
      dataCollection:
        String(envObj.OPENROUTER_DATA_COLLECTION || 'deny')
          .trim()
          .toLowerCase() === 'allow'
          ? 'allow'
          : 'deny',
      appName: (envObj.OPENROUTER_APP_NAME || 'GEST-PDV Chatbot').trim(),
      siteUrl: (envObj.OPENROUTER_SITE_URL || '').trim(),
    },
  };

  const order = String(envObj.LLM_PROVIDERS || 'gemini,groq,mistral')
    .split(',')
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);

  const orderedProviders = [];
  for (const key of order) {
    if (catalog[key]) {
      orderedProviders.push(catalog[key]);
    }
  }
  return orderedProviders;
}

function loadEnv(overrides = {}) {
  const merged = { ...process.env, ...overrides };
  // Isola chamadas programáticas (testes com overrides) de variáveis GEMINI_*/GROQ_* definidas no .env local
  if (Object.prototype.hasOwnProperty.call(overrides, 'LLM_PROVIDERS')) {
    if (!Object.prototype.hasOwnProperty.call(overrides, 'GEMINI_MODEL')) {
      delete merged.GEMINI_MODEL;
    }
    if (!Object.prototype.hasOwnProperty.call(overrides, 'GEMINI_FALLBACK_MODELS')) {
      delete merged.GEMINI_FALLBACK_MODELS;
    }
    if (!Object.prototype.hasOwnProperty.call(overrides, 'GROQ_MODEL')) {
      delete merged.GROQ_MODEL;
    }
    if (!Object.prototype.hasOwnProperty.call(overrides, 'GROQ_FALLBACK_MODELS')) {
      delete merged.GROQ_FALLBACK_MODELS;
    }
  }
  const rootDir = path.resolve(__dirname, '../..');

  const rawDbPath = (merged.SQLITE_DB_PATH || '').trim();
  const sqliteDbPath =
    rawDbPath === ':memory:'
      ? ':memory:'
      : path.isAbsolute(rawDbPath)
        ? rawDbPath
        : path.resolve(rootDir, rawDbPath || './data/conversations.db');

  const authDir = path.isAbsolute(merged.BAILEYS_AUTH_DIR || '')
    ? merged.BAILEYS_AUTH_DIR
    : path.resolve(rootDir, merged.BAILEYS_AUTH_DIR || './auth');

  return {
    rootDir,
    port: parseIntOrDefault(merged.PORT, 3100),
    host: (merged.HOST || '127.0.0.1').trim(),
    gestBackUrl: (merged.GEST_BACK_URL || 'http://localhost:3000')
      .trim()
      .replace(/\/+$/, ''),
    gestBackTimeoutMs: parseIntOrDefault(merged.GEST_BACK_TIMEOUT_MS, 8000),
    gatewaySecret: (
      merged.CHATBOT_GATEWAY_SECRET || 'dev-local-chatbot-secret-change-me'
    ).trim(),
    storeTokens: parseStoreTokens(merged.STORE_TOKENS_JSON),
    whatsappTransport: (merged.WHATSAPP_TRANSPORT || 'disabled')
      .trim()
      .toLowerCase(),
    autoStartStores: parseAutoStartStores(merged.BAILEYS_AUTO_START_STORES),
    minReplyIntervalMs: parseIntOrDefault(
      merged.WHATSAPP_MIN_REPLY_INTERVAL_MS,
      1200
    ),
    sqliteDbPath,
    authDir,
    sessionTtlMinutes: parseIntOrDefault(merged.SESSION_TTL_MINUTES, 180),
    slidingWindowMessages: parseIntOrDefault(merged.SLIDING_WINDOW_MESSAGES, 12),
    lgpdRetentionDays: parseIntOrDefault(merged.LGPD_RETENTION_DAYS, 30),
    lgpdPurgeIntervalMinutes: parseIntOrDefault(
      merged.LGPD_PURGE_INTERVAL_MINUTES,
      360
    ),
    dailyLlmTurnsLimit: parseIntOrDefault(merged.DAILY_LLM_TURNS_LIMIT, 1500),
    metaPhoneNumberId: (merged.META_PHONE_NUMBER_ID || '').trim(),
    metaAccessToken: (merged.META_ACCESS_TOKEN || '').trim(),
    metaVerifyToken: (merged.META_VERIFY_TOKEN || '').trim(),
    metaAppSecret: (merged.META_APP_SECRET || '').trim(),
    llmTimeoutMs: parseIntOrDefault(merged.LLM_TIMEOUT_MS, 15000),
    llmFailoverTimeoutMs: parseIntOrDefault(
      merged.LLM_FAILOVER_TIMEOUT_MS,
      8000
    ),
    llmMaxConcurrent: Math.min(
      100,
      Math.max(1, parseIntOrDefault(merged.LLM_MAX_CONCURRENT, 12))
    ),
    llmRateLimitRetryDelayMs: parseIntOrDefault(
      merged.LLM_RATE_LIMIT_RETRY_DELAY_MS,
      1200
    ),
    llmMaxTokens: Math.min(
      4096,
      Math.max(256, parseIntOrDefault(merged.LLM_MAX_TOKENS, 1024))
    ),
    llmTemperature: parseFloatInRange(merged.LLM_TEMPERATURE, 0.45, 0, 1),
    openrouterModelTimeoutMs: parseIntOrDefault(
      merged.OPENROUTER_MODEL_TIMEOUT_MS,
      18000
    ),
    openrouterSlowCooldownMs: parseIntOrDefault(
      merged.OPENROUTER_SLOW_COOLDOWN_MS,
      60000
    ),
    llmCbFailureThreshold: parseIntOrDefault(
      merged.LLM_CB_FAILURE_THRESHOLD,
      3
    ),
    llmCbCooldownMs: parseIntOrDefault(merged.LLM_CB_COOLDOWN_MS, 60000),
    llmProviders: buildProviderCatalog(merged),
  };
}

const env = loadEnv();

module.exports = {
  env,
  loadEnv,
};
