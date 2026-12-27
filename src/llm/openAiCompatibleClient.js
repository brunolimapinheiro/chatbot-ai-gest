'use strict';

class LlmProviderError extends Error {
  constructor(
    message,
    {
      provider = 'unknown',
      status = 500,
      isRateLimit = false,
      isTimeout = false,
      retryAfterMs = null,
    } = {}
  ) {
    super(message);
    this.name = 'LlmProviderError';
    this.provider = provider;
    this.status = status;
    this.isRateLimit = isRateLimit;
    this.isTimeout = isTimeout;
    this.retryAfterMs = retryAfterMs;
  }
}

function parseRetryAfterHeader(headerValue) {
  if (!headerValue) return null;
  const seconds = Number.parseFloat(String(headerValue).trim());
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.round(seconds * 1000);
  }
  return null;
}

function safeParseToolArgs(rawArgs) {
  if (!rawArgs) return {};
  if (typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    return rawArgs;
  }
  try {
    const parsed = JSON.parse(String(rawArgs));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed
      : {};
  } catch (_) {
    return {};
  }
}

/**
 * Cliente único compatível com o padrão OpenAI Chat Completions (`/chat/completions`).
 * Funciona nativamente com Gemini (`v1beta/openai`), Groq, Cerebras, Mistral e OpenRouter.
 */
class OpenAiCompatibleClient {
  /**
   * @param {{
   *   timeoutMs?: number,
   *   defaultMaxTokens?: number,
   *   defaultTemperature?: number,
   *   fetchImpl?: typeof fetch
   * }} options
   */
  constructor(options = {}) {
    this.timeoutMs = options.timeoutMs ?? 15000;
    this.defaultMaxTokens =
      Number.isFinite(Number(options.defaultMaxTokens)) &&
      Number(options.defaultMaxTokens) > 0
        ? Number(options.defaultMaxTokens)
        : 1024;
    this.defaultTemperature =
      Number.isFinite(Number(options.defaultTemperature))
        ? Number(options.defaultTemperature)
        : 0.45;
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
  }

  /**
   * @param {{
   *   provider: { name: string, apiKey: string, baseUrl: string, model: string },
   *   messages: Array<object>,
   *   tools?: Array<object>,
   *   temperature?: number,
   *   maxTokens?: number
   * }} params
   */
  async chatCompletion({
    provider,
    messages,
    tools = [],
    temperature = null,
    maxTokens = null,
    timeoutMs = null,
  }) {
    if (!provider?.apiKey) {
      throw new LlmProviderError(
        `API key ausente para o provedor ${provider?.name || 'desconhecido'}.`,
        { provider: provider?.name, status: 401 }
      );
    }

    const effectiveTemperature =
      temperature !== null && Number.isFinite(Number(temperature))
        ? Number(temperature)
        : this.defaultTemperature;
    const effectiveMaxTokens =
      maxTokens !== null &&
      Number.isFinite(Number(maxTokens)) &&
      Number(maxTokens) > 0
        ? Number(maxTokens)
        : this.defaultMaxTokens;

    const url = `${provider.baseUrl.replace(/\/+$/, '')}/chat/completions`;
    const payload = {
      model: provider.model,
      messages,
      temperature: effectiveTemperature,
      max_tokens: effectiveMaxTokens,
    };

    const headers = {
      Authorization: `Bearer ${provider.apiKey}`,
      'Content-Type': 'application/json',
    };

    if (provider.name === 'openrouter') {
      if (provider.appName) {
        headers['X-Title'] = provider.appName;
      }
      if (provider.siteUrl) {
        headers['HTTP-Referer'] = provider.siteUrl;
      }
      if (Array.isArray(provider.fallbackModels) && provider.fallbackModels.length > 0) {
        payload.models = [
          ...new Set([provider.model, ...provider.fallbackModels].filter(Boolean)),
        ];
      }
      payload.provider = {
        sort: 'latency',
        data_collection: provider.dataCollection === 'allow' ? 'allow' : 'deny',
      };
    }

    if (Array.isArray(tools) && tools.length > 0) {
      payload.tools = tools;
      payload.tool_choice = 'auto';
    }

    let res;
    const effectiveTimeoutMs =
      Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
        ? Number(timeoutMs)
        : this.timeoutMs;
    try {
      res = await this.fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(effectiveTimeoutMs),
      });
    } catch (err) {
      const isTimeout =
        err?.name === 'TimeoutError' ||
        err?.name === 'AbortError' ||
        /timeout|aborted/i.test(err?.message || '');
      throw new LlmProviderError(
        `[${provider.name}] falha de rede/timeout: ${err.message}`,
        {
          provider: provider.name,
          status: isTimeout ? 408 : 503,
          isTimeout,
        }
      );
    }

    const retryAfterMs = parseRetryAfterHeader(res.headers?.get?.('retry-after'));
    const rawBody = await res.text();
    let parsed = null;
    if (rawBody) {
      try {
        parsed = JSON.parse(rawBody);
      } catch (_) {
        parsed = null;
      }
    }

    if (!res.ok) {
      const detail =
        parsed?.error?.message ||
        parsed?.message ||
        rawBody.slice(0, 240) ||
        `HTTP ${res.status}`;
      throw new LlmProviderError(`[${provider.name}] erro HTTP ${res.status}: ${detail}`, {
        provider: provider.name,
        status: res.status,
        isRateLimit: res.status === 429,
        retryAfterMs,
      });
    }

    const choice = parsed?.choices?.[0];
    const message = choice?.message;
    if (!message) {
      throw new LlmProviderError(
        `[${provider.name}] resposta sem choices[0].message.`,
        { provider: provider.name, status: 502 }
      );
    }

    const rawToolCalls = Array.isArray(message.tool_calls)
      ? message.tool_calls
      : [];

    const toolCalls = rawToolCalls
      .filter((tc) => tc?.function?.name)
      .map((tc, idx) => ({
        id: tc.id || `call_${provider.name}_${Date.now()}_${idx}`,
        name: String(tc.function.name),
        arguments: safeParseToolArgs(tc.function.arguments),
        rawArguments:
          typeof tc.function.arguments === 'string'
            ? tc.function.arguments
            : JSON.stringify(tc.function.arguments || {}),
      }));

    return {
      provider: provider.name,
      model: parsed?.model || provider.model,
      content: typeof message.content === 'string' ? message.content : '',
      toolCalls,
      assistantMessageForLoop: {
        role: 'assistant',
        content: typeof message.content === 'string' ? message.content : null,
        ...(rawToolCalls.length > 0 ? { tool_calls: rawToolCalls } : {}),
      },
      usage: parsed?.usage || null,
    };
  }
}

module.exports = {
  OpenAiCompatibleClient,
  LlmProviderError,
  safeParseToolArgs,
};
