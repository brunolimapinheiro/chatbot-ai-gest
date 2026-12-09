'use strict';

/**
 * Circuit Breaker leve por provedor LLM (`CLOSED` -> `OPEN` -> `HALF_OPEN`).
 * Em caso de HTTP 429 (cota/rate-limit), abre imediatamente pelo tempo de cooldown
 * para não atrasar mensagens seguintes na fila de atendimento.
 */
class CircuitBreaker {
  /**
   * @param {{
   *   name: string,
   *   failureThreshold?: number,
   *   cooldownMs?: number
   * }} options
   */
  constructor(options) {
    this.name = options.name;
    this.failureThreshold = options.failureThreshold ?? 3;
    this.cooldownMs = options.cooldownMs ?? 60000;
    this.state = 'CLOSED';
    this.consecutiveFailures = 0;
    this.openedUntilMs = 0;
    this.lastError = null;
  }

  canExecute(nowMs = Date.now()) {
    if (this.state === 'CLOSED') {
      return true;
    }
    if (this.state === 'OPEN') {
      if (nowMs >= this.openedUntilMs) {
        this.state = 'HALF_OPEN';
        return true;
      }
      return false;
    }
    // HALF_OPEN permite 1 tentativa de sondagem
    return true;
  }

  recordSuccess() {
    this.state = 'CLOSED';
    this.consecutiveFailures = 0;
    this.openedUntilMs = 0;
    this.lastError = null;
  }

  recordFailure(err, nowMs = Date.now()) {
    this.consecutiveFailures += 1;
    this.lastError = err?.message || String(err);

    const isRateLimit = Boolean(err?.isRateLimit || err?.status === 429);
    const retryAfterMs =
      Number.isFinite(err?.retryAfterMs) && err.retryAfterMs > 0
        ? Math.min(err.retryAfterMs, 5 * 60 * 1000)
        : this.cooldownMs;

    if (
      isRateLimit ||
      this.state === 'HALF_OPEN' ||
      this.consecutiveFailures >= this.failureThreshold
    ) {
      this.state = 'OPEN';
      this.openedUntilMs = nowMs + retryAfterMs;
    }
  }

  getSnapshot(nowMs = Date.now()) {
    return {
      name: this.name,
      state:
        this.state === 'OPEN' && nowMs >= this.openedUntilMs
          ? 'HALF_OPEN'
          : this.state,
      consecutiveFailures: this.consecutiveFailures,
      cooldownRemainingMs:
        this.state === 'OPEN' ? Math.max(0, this.openedUntilMs - nowMs) : 0,
      lastError: this.lastError,
    };
  }
}

module.exports = {
  CircuitBreaker,
};
