'use strict';

class GestBackError extends Error {
  constructor(message, { status = 500, code = 'GEST_BACK_ERROR', body = null } = {}) {
    super(message);
    this.name = 'GestBackError';
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

/**
 * Cliente HTTP dedicado para comunicação `chatbot-ia -> gest-back`.
 * Regra de ouro: só o `gest-back` acessa o MySQL; autenticação exclusiva via `X-Store-Token`.
 */
class GestBackClient {
  /**
   * @param {{
   *   baseUrl: string,
   *   storeTokens?: Record<string, string>,
   *   gatewaySecret?: string,
   *   timeoutMs?: number,
   *   fetchImpl?: typeof fetch
   * }} options
   */
  constructor(options) {
    this.baseUrl = String(options.baseUrl || 'http://localhost:3000').replace(
      /\/+$/,
      ''
    );
    this.storeTokens = { ...(options.storeTokens || {}) };
    this.gatewaySecret = options.gatewaySecret
      ? String(options.gatewaySecret).trim()
      : '';
    this.timeoutMs = options.timeoutMs ?? 8000;
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.configCacheTtlMs = options.configCacheTtlMs ?? 30_000;
    this.catalogCacheTtlMs = options.catalogCacheTtlMs ?? 60_000;
    /** @type {Map<string, { value: any, expiresAt: number }>} Cache em memória isolado por storeId */
    this.readCache = new Map();
  }

  _getCached(storeId, resource) {
    const key = `${Number(storeId)}:${resource}`;
    const entry = this.readCache.get(key);
    if (!entry) return undefined;
    if (Date.now() >= entry.expiresAt) {
      this.readCache.delete(key);
      return undefined;
    }
    return entry.value;
  }

  _setCached(storeId, resource, value, ttlMs) {
    if (!ttlMs || ttlMs <= 0) return value;
    const key = `${Number(storeId)}:${resource}`;
    this.readCache.set(key, {
      value,
      expiresAt: Date.now() + ttlMs,
    });
    return value;
  }

  /**
   * Invalida instantaneamente o cache em memória de uma loja específica (ou de todas se omitido).
   */
  invalidateStoreCache(storeId = null) {
    if (storeId === null || storeId === undefined) {
      this.readCache.clear();
      return;
    }
    const prefix = `${Number(storeId)}:`;
    for (const key of this.readCache.keys()) {
      if (key.startsWith(prefix)) {
        this.readCache.delete(key);
      }
    }
  }

  setStoreToken(storeId, token) {
    if (token && String(token).trim()) {
      this.storeTokens[String(storeId)] = String(token).trim();
    }
  }

  clearStoreToken(storeId) {
    delete this.storeTokens[String(storeId)];
  }

  resolveToken(storeId, explicitToken = null) {
    const token = explicitToken || this.storeTokens[String(storeId)];
    if (!token) {
      throw new GestBackError(
        `X-Store-Token não configurado para a loja ${storeId}.`,
        { status: 401, code: 'MISSING_STORE_TOKEN' }
      );
    }
    return token;
  }

  /**
   * Busca dinamicamente o `X-Store-Token` da loja no `gest-back` via rota interna
   * protegida por `X-Chatbot-Secret`, evitando `STORE_TOKENS_JSON` estático no `.env`.
   */
  async fetchStoreTokenFromBackend(storeId) {
    if (!this.gatewaySecret) {
      return null;
    }

    const url = `${this.baseUrl}/api/chatbot/internal/store-token/${encodeURIComponent(
      String(storeId)
    )}`;

    try {
      const res = await this.fetchImpl(url, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'X-Chatbot-Secret': this.gatewaySecret,
        },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!res.ok) {
        return null;
      }
      const data = await res.json().catch(() => null);
      const token =
        data && typeof data.storeToken === 'string'
          ? data.storeToken.trim()
          : '';
      if (!token) {
        return null;
      }
      this.setStoreToken(storeId, token);
      return token;
    } catch (_) {
      return null;
    }
  }

  async resolveTokenAsync(storeId, explicitToken = null) {
    const existing = explicitToken || this.storeTokens[String(storeId)];
    if (existing) {
      return existing;
    }
    const fetched = await this.fetchStoreTokenFromBackend(storeId);
    if (fetched) {
      return fetched;
    }
    return this.resolveToken(storeId, explicitToken);
  }

  async request(
    storeId,
    method,
    routePath,
    { query = null, body = null, storeToken = null, _retriedAuth = false } = {}
  ) {
    const token = await this.resolveTokenAsync(storeId, storeToken);
    const url = new URL(`${this.baseUrl}${routePath}`);
    if (query && typeof query === 'object') {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null && String(v).trim() !== '') {
          url.searchParams.set(k, String(v));
        }
      }
    }

    const headers = {
      Accept: 'application/json',
      'X-Store-Token': token,
    };
    if (body !== null && body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    let res;
    try {
      res = await this.fetchImpl(url.toString(), {
        method,
        headers,
        body: body !== null && body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new GestBackError(
        `Falha de rede ao consultar gest-back (${method} ${routePath}): ${err.message}`,
        { status: 503, code: 'NETWORK_ERROR' }
      );
    }

    const rawText = await res.text();
    let parsed = null;
    if (rawText) {
      try {
        parsed = JSON.parse(rawText);
      } catch (_) {
        parsed = { raw: rawText };
      }
    }

    if (!res.ok) {
      // Se o token em cache expirou/foi rotacionado na loja, tenta renovar 1 vez via gest-back.
      if (
        res.status === 401 &&
        !_retriedAuth &&
        !storeToken &&
        this.gatewaySecret
      ) {
        this.clearStoreToken(storeId);
        const refreshed = await this.fetchStoreTokenFromBackend(storeId);
        if (refreshed) {
          return this.request(storeId, method, routePath, {
            query,
            body,
            storeToken: null,
            _retriedAuth: true,
          });
        }
      }

      const msg =
        parsed?.message ||
        parsed?.error ||
        `gest-back respondeu HTTP ${res.status} em ${method} ${routePath}`;
      throw new GestBackError(msg, {
        status: res.status,
        code: parsed?.error || `HTTP_${res.status}`,
        body: parsed,
      });
    }

    return parsed;
  }

  /**
   * Sanitiza produtos garantindo allowlist estrita (defesa em profundidade — IA-04).
   */
  static sanitizeCatalogResponse(data) {
    const products = Array.isArray(data?.products)
      ? data.products
          .filter((p) => p && p.active !== false)
          .map((p) => ({
            id: Number(p.id),
            name: String(p.name || ''),
            description: p.description ? String(p.description) : '',
            price: Number(p.price || 0),
            category: p.category ? String(p.category) : 'Geral',
            portions: Array.isArray(p.portions)
              ? p.portions.map((pt) => ({
                  id: Number(pt.id),
                  name: String(pt.name || ''),
                  price: Number(pt.price || 0),
                }))
              : undefined,
          }))
      : [];

    const categories = Array.isArray(data?.categories)
      ? data.categories.map((c) => String(c))
      : [...new Set(products.map((p) => p.category))];

    return {
      storeName: data?.storeName ? String(data.storeName) : 'Loja',
      categories,
      products,
    };
  }

  async getCatalog(storeId, { category = null, q = null, storeToken = null } = {}) {
    const isFullCatalog = !category && !q;
    if (isFullCatalog) {
      const hit = this._getCached(storeId, 'catalog');
      if (hit !== undefined) return hit;
    }
    const data = await this.request(storeId, 'GET', '/api/chatbot/catalog', {
      query: { category, q },
      storeToken,
    });
    const sanitized = GestBackClient.sanitizeCatalogResponse(data);
    if (isFullCatalog) {
      this._setCached(storeId, 'catalog', sanitized, this.catalogCacheTtlMs);
    }
    return sanitized;
  }

  async getPromotions(storeId, { storeToken = null } = {}) {
    const hit = this._getCached(storeId, 'promotions');
    if (hit !== undefined) return hit;

    const data = await this.request(storeId, 'GET', '/api/chatbot/promotions', {
      storeToken,
    });
    const promotions = Array.isArray(data?.promotions)
      ? data.promotions.map((p) => ({
          id: Number(p.id),
          productId: Number(p.productId),
          productName: String(p.productName || ''),
          originalPrice: Number(p.originalPrice || 0),
          promotionalPrice: Number(p.promotionalPrice || 0),
          endsAt: p.endsAt || null,
        }))
      : [];
    return this._setCached(
      storeId,
      'promotions',
      { promotions },
      this.catalogCacheTtlMs
    );
  }

  async getDeliveryFees(storeId, { storeToken = null } = {}) {
    const hit = this._getCached(storeId, 'deliveryFees');
    if (hit !== undefined) return hit;

    const data = await this.request(
      storeId,
      'GET',
      '/api/chatbot/delivery-fees',
      { storeToken }
    );
    const fees = Array.isArray(data?.fees)
      ? data.fees.map((f) => ({
          id: Number(f.id),
          neighborhood: String(f.neighborhood || ''),
          fee: Number(f.fee || 0),
        }))
      : [];
    return this._setCached(
      storeId,
      'deliveryFees',
      { fees },
      this.catalogCacheTtlMs
    );
  }

  async getStoreConfig(storeId, { storeToken = null } = {}) {
    const hit = this._getCached(storeId, 'config');
    if (hit !== undefined) return hit;

    const cfg = await this.request(storeId, 'GET', '/api/chatbot/config', {
      storeToken,
    });
    return this._setCached(storeId, 'config', cfg, this.configCacheTtlMs);
  }

  /**
   * Cria pedido real no gest-back (`POST /api/chatbot/orders`).
   * Nunca envia preços unitários nem totais — o gest-back recalcula 100% no MySQL.
   */
  async createWhatsappOrder(
    storeId,
    {
      channelOrderId,
      customerName,
      customerPhone,
      deliveryAddress,
      neighborhood,
      paymentMethod,
      notes,
      items,
    },
    { storeToken = null } = {}
  ) {
    const cleanItems = (Array.isArray(items) ? items : []).map((it) => ({
      productId: Number(it.productId),
      quantity: Number(it.quantity),
      notes: it.notes ? String(it.notes) : undefined,
    }));

    return this.request(storeId, 'POST', '/api/chatbot/orders', {
      storeToken,
      body: {
        channelOrderId: String(channelOrderId),
        customerName: customerName ? String(customerName) : null,
        customerPhone: String(customerPhone),
        deliveryAddress: String(deliveryAddress),
        neighborhood: neighborhood ? String(neighborhood) : null,
        paymentMethod: String(paymentMethod),
        notes: notes ? String(notes) : null,
        items: cleanItems,
      },
    });
  }

  /**
   * Consulta disponibilidade de mesa para reserva na data/horário/pessoas informados.
   */
  async checkReservationAvailability(
    storeId,
    { date, time, partySize = 2 },
    { storeToken = null } = {}
  ) {
    return this.request(
      storeId,
      'GET',
      '/api/chatbot/reservations/availability',
      {
        storeToken,
        query: {
          date: date ? String(date) : null,
          time: time ? String(time) : null,
          partySize: partySize != null ? String(partySize) : '2',
        },
      }
    );
  }

  /**
   * Cria reserva confirmada de mesa no gest-back (`POST /api/chatbot/reservations`).
   */
  async createWhatsappReservation(
    storeId,
    {
      channelReservationId,
      customerName,
      customerPhone,
      partySize,
      date,
      time,
      notes,
    },
    { storeToken = null } = {}
  ) {
    return this.request(storeId, 'POST', '/api/chatbot/reservations', {
      storeToken,
      body: {
        channelReservationId: channelReservationId
          ? String(channelReservationId)
          : null,
        customerName: customerName ? String(customerName) : null,
        customerPhone: customerPhone ? String(customerPhone) : null,
        partySize: Number(partySize),
        date: String(date),
        time: String(time),
        notes: notes ? String(notes) : null,
      },
    });
  }

  /**
   * Registra evento soft `AI_*` no gest-back sem nunca interromper o atendimento se falhar.
   */
  async recordSecurityEvent(
    storeId,
    { eventType, severity = 'MED', phoneHash = null, provider = null, detail = '' },
    { storeToken = null } = {}
  ) {
    try {
      return await this.request(storeId, 'POST', '/api/chatbot/security-events', {
        storeToken,
        body: {
          eventType,
          severity,
          phoneHash,
          provider,
          detail,
        },
      });
    } catch (err) {
      console.warn(
        `[gestBackClient] aviso: falha não-bloqueante ao registrar ${eventType}:`,
        err.message
      );
      return { recorded: false, error: err.message };
    }
  }
}

module.exports = {
  GestBackClient,
  GestBackError,
};
