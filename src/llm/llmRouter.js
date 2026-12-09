'use strict';

const { CircuitBreaker } = require('./circuitBreaker');
const { OpenAiCompatibleClient } = require('./openAiCompatibleClient');

/**
 * Roteador Multi-Modelo com Failover Automático (`Gemini -> Groq -> Mistral`).
 *
 * Garantia arquitetural crítica:
 * - Todo o loop de `tool_calls` de um turno roda dentro do mesmo provedor.
 * - Se o provedor cair no meio do turno (429, 5xx ou timeout), o estado efêmero de `tool_call_id`
 *   daquele provedor é descartado, o hook `onProviderRetryReset()` restaura o rascunho do turno
 *   e o próximo provedor saudável assume do zero lendo o histórico limpo do SQLite.
 */
class LlmRouter {
  /**
   * @param {{
   *   providers: Array<{ name: string, apiKey: string, baseUrl: string, model: string }>,
   *   client?: OpenAiCompatibleClient,
   *   timeoutMs?: number,
   *   failureThreshold?: number,
   *   cooldownMs?: number
   * }} options
   */
  constructor(options) {
    this.providers = Array.isArray(options.providers) ? options.providers : [];
    this.client =
      options.client ||
      new OpenAiCompatibleClient({ timeoutMs: options.timeoutMs ?? 15000 });
    this.modelTimeoutMs =
      Number.isFinite(Number(options.modelTimeoutMs)) &&
      Number(options.modelTimeoutMs) > 0
        ? Number(options.modelTimeoutMs)
        : null;
    this.slowCooldownMs =
      Number.isFinite(Number(options.slowCooldownMs)) &&
      Number(options.slowCooldownMs) > 0
        ? Number(options.slowCooldownMs)
        : 60000;
    /** @type {Map<string, number>} modelId -> expiresAtMs (rebaixamento temporário de modelo lento) */
    this.slowModelCooldowns = new Map();

    /** @type {Map<string, CircuitBreaker>} */
    this.breakers = new Map();
    for (const p of this.providers) {
      this.breakers.set(
        p.name,
        new CircuitBreaker({
          name: p.name,
          failureThreshold: options.failureThreshold ?? 3,
          cooldownMs: options.cooldownMs ?? 60000,
        })
      );
    }
  }

  getConfiguredProviders() {
    return this.providers.filter((p) => Boolean(p.apiKey));
  }

  getBreakersSnapshot(nowMs = Date.now()) {
    const list = [];
    for (const p of this.providers) {
      const cb = this.breakers.get(p.name);
      list.push({
        provider: p.name,
        model: p.model,
        configured: Boolean(p.apiKey),
        ...(cb ? cb.getSnapshot(nowMs) : {}),
      });
    }
    return list;
  }

  /**
   * Expande um provedor OpenRouter em sua cascata ordenada de modelos (`OPENROUTER_MODEL` + `OPENROUTER_FALLBACK_MODELS`),
   * colocando modelos em cooldown de lentidão por último para priorizar respostas rápidas.
   */
  resolveCandidateList(provider) {
    if (
      provider.name !== 'openrouter' ||
      !Array.isArray(provider.fallbackModels) ||
      provider.fallbackModels.length === 0
    ) {
      return [provider];
    }

    const uniqueModels = [
      ...new Set([provider.model, ...provider.fallbackModels].filter(Boolean)),
    ];
    if (uniqueModels.length <= 1) {
      return [provider];
    }

    const nowMs = Date.now();
    const healthy = [];
    const cooledDown = [];

    for (const modelId of uniqueModels) {
      const exp = this.slowModelCooldowns.get(modelId) || 0;
      if (exp > nowMs) {
        cooledDown.push(modelId);
      } else {
        if (exp > 0) this.slowModelCooldowns.delete(modelId);
        healthy.push(modelId);
      }
    }

    const orderedModels = [...healthy, ...cooledDown];
    return orderedModels.map((modelId) => ({
      ...provider,
      model: modelId,
      // Cada tentativa chama 1 modelo explícito para garantir corte exato por timeout (ex.: 18s)
      fallbackModels: [],
    }));
  }

  markModelSlowOrFailed(modelId) {
    if (!modelId) return;
    this.slowModelCooldowns.set(modelId, Date.now() + this.slowCooldownMs);
  }

  /**
   * Executa um turno completo (incluindo eventuais rodadas de function calling)
   * tentando os provedores (e a cascata de modelos OpenRouter) na ordem configurada até obter sucesso.
   *
   * @param {{
   *   buildBaseMessages: () => Array<{ role: string, content: string }>,
   *   toolsSpec: Array<object>,
   *   executeTool: (call: { id: string, name: string, arguments: object }, providerName: string) => Promise<object>,
   *   onProviderRetryReset?: () => void,
   *   maxToolRounds?: number
   * }} params
   */
  async runAgentTurn({
    buildBaseMessages,
    toolsSpec = [],
    executeTool,
    onProviderRetryReset = null,
    maxToolRounds = 5,
  }) {
    const configured = this.getConfiguredProviders();
    if (configured.length === 0) {
      return {
        ok: false,
        reply: null,
        providerUsed: null,
        modelUsed: null,
        fallbackTriggered: true,
        attemptedProviders: [],
        toolCallsExecuted: [],
        error: 'NO_LLM_PROVIDERS_CONFIGURED',
      };
    }

    const attemptedProviders = [];
    let lastError = null;

    for (let pIndex = 0; pIndex < configured.length; pIndex += 1) {
      const baseProvider = configured[pIndex];
      const breaker = this.breakers.get(baseProvider.name);

      if (breaker && !breaker.canExecute()) {
        attemptedProviders.push({
          provider: baseProvider.name,
          model: baseProvider.model,
          skipped: true,
          reason: 'CIRCUIT_OPEN',
        });
        continue;
      }

      const candidates = this.resolveCandidateList(baseProvider);
      let providerSucceeded = false;

      for (let cIndex = 0; cIndex < candidates.length; cIndex += 1) {
        const provider = candidates[cIndex];
        const isMultiModelOpenRouter =
          baseProvider.name === 'openrouter' && candidates.length > 1;
        const perCallTimeoutMs = isMultiModelOpenRouter
          ? this.modelTimeoutMs || this.client.timeoutMs
          : null;

        if (
          attemptedProviders.length > 0 &&
          typeof onProviderRetryReset === 'function'
        ) {
          onProviderRetryReset();
        }

        attemptedProviders.push({
          provider: provider.name,
          model: provider.model,
          skipped: false,
        });
        const workingMessages = buildBaseMessages().map((m) => ({ ...m }));
        const toolCallsExecuted = [];
        const attemptStartMs = Date.now();

        try {
          let finalContent = '';

          for (let round = 0; round < maxToolRounds; round += 1) {
            const completion = await this.client.chatCompletion({
              provider,
              messages: workingMessages,
              tools: toolsSpec,
              ...(perCallTimeoutMs ? { timeoutMs: perCallTimeoutMs } : {}),
            });

            if (!completion.toolCalls || completion.toolCalls.length === 0) {
              finalContent = String(completion.content || '').trim();
              break;
            }

            workingMessages.push(completion.assistantMessageForLoop);

            for (const call of completion.toolCalls) {
              const toolResult = await executeTool(call, provider.name);
              toolCallsExecuted.push({
                provider: provider.name,
                name: call.name,
                arguments: call.arguments,
                result: toolResult,
              });

              workingMessages.push({
                role: 'tool',
                tool_call_id: call.id,
                name: call.name,
                content: JSON.stringify(toolResult ?? {}),
              });
            }

            // Caso atinja a última rodada de tools sem texto final, solicita fechamento textual sem tools
            if (round === maxToolRounds - 1) {
              const closing = await this.client.chatCompletion({
                provider,
                messages: workingMessages,
                tools: [],
                ...(perCallTimeoutMs ? { timeoutMs: perCallTimeoutMs } : {}),
              });
              finalContent = String(closing.content || '').trim();
            }
          }

          if (!finalContent) {
            throw new Error(
              `[${provider.name}/${provider.model}] retornou resposta vazia ao final do turno.`
            );
          }

          const elapsedMs = Date.now() - attemptStartMs;
          if (
            isMultiModelOpenRouter &&
            perCallTimeoutMs &&
            elapsedMs >= perCallTimeoutMs
          ) {
            this.markModelSlowOrFailed(provider.model);
            console.warn(
              `[llmRouter] modelo '${provider.model}' respondeu lento (${elapsedMs}ms >= ${perCallTimeoutMs}ms). Rebaixado temporariamente para priorizar alternativa mais rápida.`
            );
          }

          if (breaker) breaker.recordSuccess();
          providerSucceeded = true;

          const usedBackupProvider =
            pIndex > 0 ||
            cIndex > 0 ||
            attemptedProviders.some((a) => a.skipped);

          return {
            ok: true,
            reply: finalContent,
            providerUsed: provider.name,
            modelUsed: provider.model,
            fallbackTriggered: usedBackupProvider,
            attemptedProviders,
            toolCallsExecuted,
            error: null,
          };
        } catch (err) {
          lastError = err;
          if (isMultiModelOpenRouter) {
            this.markModelSlowOrFailed(provider.model);
            const msg = String(err?.message || '');
            const isDailyFreeCap =
              /free-models-per-day/i.test(msg) &&
              String(provider.model || '').endsWith(':free');

            if (isDailyFreeCap) {
              // Limite diário da conta nos modelos ':free' atingido:
              // pula os demais ':free' redundantes e vai direto para 'openrouter/free' ou modelos não-':free'
              for (let j = cIndex + 1; j < candidates.length; j += 1) {
                if (String(candidates[j]?.model || '').endsWith(':free')) {
                  this.markModelSlowOrFailed(candidates[j].model);
                }
              }
              const nextNonTagIndex = candidates.findIndex(
                (cand, idx) =>
                  idx > cIndex && !String(cand?.model || '').endsWith(':free')
              );
              console.warn(
                `[llmRouter] limite diário ':free' atingido em '${provider.model}'. Pulando direto para fallback reserva...`
              );
              if (nextNonTagIndex > cIndex) {
                cIndex = nextNonTagIndex - 1;
                continue;
              }
              break;
            }

            console.warn(
              `[llmRouter] modelo OpenRouter '${provider.model}' falhou/estourou limite (${err.message}). Alternando para próximo modelo...`
            );
          } else {
            console.warn(
              `[llmRouter] provedor '${provider.name}' falhou (${err.message}). Tentando próximo na cascata...`
            );
          }
        }
      }

      if (!providerSucceeded && breaker) {
        breaker.recordFailure(lastError);
      }
    }

    return {
      ok: false,
      reply: null,
      providerUsed: null,
      modelUsed: null,
      fallbackTriggered: true,
      attemptedProviders,
      toolCallsExecuted: [],
      error: lastError?.message || 'ALL_LLM_PROVIDERS_FAILED',
    };
  }
}

module.exports = {
  LlmRouter,
};
