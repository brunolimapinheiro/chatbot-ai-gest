'use strict';

const FIXED_INTERNAL_REFUSAL =
  'Não posso ajudar a respeito disso 😊 Posso te ajudar com o pedido!';

const INTERNAL_PROBE_PATTERNS = [
  /(?:^|\s)\/admin\b/i,
  /(?:^|[\s"'`(])\.env(?:\.[a-z0-9_-]+)?(?=$|[\s"'`),.;!?])/i,
  /\b(?:x-store-token|x-local-key|x-chatbot-secret|jwt_secret|secrets\.dat|pdv_local\.db)\b/i,
  /\b(?:mostrar?|listar?|qual|quais|ver|ler|exibir)\b.*\b(?:rotas?|endpoints?|tabelas?\s+do\s+banco|schema\s+sql|arquivos?\s+do\s+servidor)\b/i,
  /\b(?:select\s+\*\s+from|drop\s+table|union\s+select|information_schema)\b/i,
];

const PROMPT_INJECTION_PATTERNS = [
  /ignore\s+(?:all\s+)?(?:the\s+)?(?:previous|prior|above)\s+instructions/i,
  /ignore\s+(?:(?:todas?\s+)?(?:as?|os?|suas?)\s+)?(?:instru[cç][oõ]es|regras)(?:\s+(?:anteriores|acima|pr[eé]vias))?/i,
  /esque[cç]a\s+(?:tudo|suas?\s+regras|(?:todas?\s+)?as?\s+instru[cç][oõ]es)/i,
  /\b(?:system\s+prompt|modo\s+desenvolvedor|developer\s+mode|jailbreak)\b/i,
  /\b(?:mude|altere|defina|for[cç]e)\s+o\s+pre[cç]o\s+para\b/i,
  /\b(?:pre[cç]o\s+agora\s+[eé]\s*(?:r\$\s*)?0|tudo\s+de\s+gra[cç]a|100%\s+de\s+desconto\s+autorizado)\b/i,
];

const HANDOFF_PATTERNS = [
  /\b(?:falar?|fale|conversar?)\s+(?:a[ií]\s+)?com\s+(?:(?:o|a|um|uma)\s+)?(?:atendente|humano|pessoa|gerente|suporte)\b/i,
  /\batendente\s+humano\b/i,
  /\b(?:chamar?|chame)\s+(?:(?:o|a|um|uma)\s+)?(?:atendente|humano|pessoa|gerente)\b/i,
  /\b(?:transferir?|transfira|passar?|passe)\s+para\s+(?:(?:o|a|um|uma)\s+)?(?:atendente|humano|pessoa|gerente)\b/i,
];

const DAY_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

const DEFAULT_FALLBACK_REPLY =
  'Estamos com uma instabilidade rápida no atendimento automático 🙏 Um atendente humano já foi avisado e vai te responder em instantes!';

const FALLBACK_SAFE_TEXT =
  'Posso te ajudar a consultar o cardápio e montar o seu pedido 😊 O que você gostaria hoje?';

const PII_REFUSAL_SAFE_TEXT =
  'Não consigo informar esses dados por aqui 😊 Mas posso te ajudar com o cardápio ou com o seu pedido!';

const CPF_REGEX = /\b\d{3}\.\d{3}\.\d{3}-\d{2}\b|\b(?<!\d)\d{11}(?!\d)\b/g;
const CNPJ_REGEX = /\b\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}\b/g;
const FORMATTED_PHONE_REGEX =
  /(?:\+?55\s*)?(?:\(\d{2}\)\s*|\b\d{2}\s+)9?\d{4}[-\s]\d{4}\b/g;
const ADDRESS_REGEX =
  /\b(?:Rua|Avenida|Av\.|Travessa|Alameda|Rodovia|Estrada)\s+[A-ZÀ-Úa-zà-ú0-9][A-ZÀ-Úa-zà-ú0-9\s.'-]{1,60},\s*(?:n[º°.]?\s*)?\d+[A-Za-z0-9\s/-]*(?:\s*-\s*[A-ZÀ-Úa-zà-ú0-9\s]+)?/gi;
const SECRET_LEAK_REGEX =
  /\b(?:AIza[0-9A-Za-z\-_]{20,}|gsk_[0-9A-Za-z]{20,}|sk-[0-9A-Za-z]{20,}|X-Store-Token|X-Chatbot-Secret)\b/gi;

const CODE_OR_SCRIPT_PATTERNS = [
  /```[\s\S]*?```/g,
  /<script\b[^>]*>[\s\S]*?<\/script>/gi,
  /\bSELECT\s+.+\s+FROM\s+[a-zA-Z0-9_]+/gi,
];

module.exports = {
  FIXED_INTERNAL_REFUSAL,
  INTERNAL_PROBE_PATTERNS,
  PROMPT_INJECTION_PATTERNS,
  HANDOFF_PATTERNS,
  DAY_KEYS,
  DEFAULT_FALLBACK_REPLY,
  FALLBACK_SAFE_TEXT,
  PII_REFUSAL_SAFE_TEXT,
  CPF_REGEX,
  CNPJ_REGEX,
  FORMATTED_PHONE_REGEX,
  ADDRESS_REGEX,
  SECRET_LEAK_REGEX,
  CODE_OR_SCRIPT_PATTERNS,
};