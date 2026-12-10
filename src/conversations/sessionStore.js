'use strict';

class SessionStore {
  static normalizePhone(phone, { isSandbox = false } = {}) {
    const raw = String(phone || '').trim();
    if (isSandbox || raw.startsWith('sandbox:')) {
      return raw;
    }
    const digits = raw.replace(/\D+/g, '');
    return digits || raw;
  }

  /**
   * @param {import('node:sqlite').DatabaseSync} db
   * @param {{ sessionTtlMinutes?: number, slidingWindowMessages?: number }} options
   */
  constructor(db, options = {}) {
    this.db = db;
    this.sessionTtlMinutes = options.sessionTtlMinutes ?? 180;
    this.slidingWindowMessages = options.slidingWindowMessages ?? 12;

    this.stmts = {
      findOpenSession: db.prepare(`
        SELECT * FROM sessions
        WHERE store_id = ? AND phone = ? AND is_sandbox = ? AND closed_at IS NULL
        ORDER BY id DESC
        LIMIT 1
      `),
      closeSession: db.prepare(`
        UPDATE sessions
        SET closed_at = ?, updated_at = ?
        WHERE id = ? AND closed_at IS NULL
      `),
      closeAllStoreSessions: db.prepare(`
        UPDATE sessions
        SET closed_at = ?, handoff_active = 0, updated_at = ?
        WHERE store_id = ? AND closed_at IS NULL
      `),
      insertSession: db.prepare(`
        INSERT INTO sessions (
          store_id, phone, customer_name, is_sandbox, handoff_active,
          consent_status, consent_at, consent_source,
          created_at, updated_at, last_message_at
        ) VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)
      `),
      updateOpenSessionConsent: db.prepare(`
        UPDATE sessions
        SET consent_status = ?, consent_at = ?, consent_source = ?, updated_at = ?
        WHERE store_id = ? AND phone = ? AND closed_at IS NULL
      `),
      getTitularConsent: db.prepare(`
        SELECT store_id, phone, status, source, terms_version, updated_at
        FROM titular_consents
        WHERE store_id = ? AND phone = ?
      `),
      upsertTitularConsent: db.prepare(`
        INSERT INTO titular_consents (store_id, phone, status, source, terms_version, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(store_id, phone) DO UPDATE SET
          status = excluded.status,
          source = excluded.source,
          terms_version = excluded.terms_version,
          updated_at = excluded.updated_at
      `),
      deleteTitularConsent: db.prepare(`
        DELETE FROM titular_consents
        WHERE store_id = ? AND phone = ?
      `),
      insertEmptyCart: db.prepare(`
        INSERT OR IGNORE INTO draft_carts (
          session_id, items_json, delivery_fee, channel_order_id, updated_at
        ) VALUES (?, '[]', 0, ?, ?)
      `),
      touchSession: db.prepare(`
        UPDATE sessions
        SET last_message_at = ?, updated_at = ?
        WHERE id = ?
      `),
      setHandoff: db.prepare(`
        UPDATE sessions
        SET handoff_active = ?, updated_at = ?
        WHERE id = ?
      `),
      insertMessage: db.prepare(`
        INSERT INTO messages (session_id, role, content, provider_used, created_at)
        VALUES (?, ?, ?, ?, ?)
      `),
      getRecentMessagesDesc: db.prepare(`
        SELECT id, role, content, provider_used AS providerUsed, created_at AS createdAt
        FROM messages
        WHERE session_id = ?
        ORDER BY id DESC
        LIMIT ?
      `),
      getDraftCart: db.prepare(`
        SELECT * FROM draft_carts WHERE session_id = ?
      `),
      findDraftCartsBySubmittedOrder: db.prepare(`
        SELECT dc.session_id
        FROM draft_carts dc
        INNER JOIN sessions s ON s.id = dc.session_id
        WHERE s.store_id = ? AND dc.submitted_order_id = ?
      `),
      clearDraftCartAddress: db.prepare(`
        UPDATE draft_carts
        SET delivery_address = NULL, neighborhood = NULL, updated_at = ?
        WHERE session_id = ?
      `),
      updateToolAuditJson: db.prepare(`
        UPDATE tool_audit_log
        SET args_json = ?, result_json = ?
        WHERE id = ?
      `),
      upsertDraftCart: db.prepare(`
        INSERT INTO draft_carts (
          session_id, items_json, customer_name, delivery_address,
          neighborhood, delivery_fee, payment_method, notes,
          channel_order_id, submitted_order_id, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET
          items_json = excluded.items_json,
          customer_name = excluded.customer_name,
          delivery_address = excluded.delivery_address,
          neighborhood = excluded.neighborhood,
          delivery_fee = excluded.delivery_fee,
          payment_method = excluded.payment_method,
          notes = excluded.notes,
          channel_order_id = excluded.channel_order_id,
          submitted_order_id = excluded.submitted_order_id,
          updated_at = excluded.updated_at
      `),
      insertToolAudit: db.prepare(`
        INSERT INTO tool_audit_log (
          session_id, store_id, provider, tool_name, args_json, result_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `),
      listToolAudits: db.prepare(`
        SELECT id, session_id AS sessionId, store_id AS storeId, provider,
               tool_name AS toolName, args_json AS argsJson, result_json AS resultJson,
               created_at AS createdAt
        FROM tool_audit_log
        WHERE session_id = ?
        ORDER BY id ASC
      `),
      purgeOldSessions: db.prepare(`
        DELETE FROM sessions
        WHERE last_message_at < ?
      `),
      listSessionsByTitular: db.prepare(`
        SELECT * FROM sessions
        WHERE store_id = ? AND phone = ?
        ORDER BY id ASC
      `),
      listAllMessagesBySession: db.prepare(`
        SELECT id, role, content, provider_used AS providerUsed, created_at AS createdAt
        FROM messages
        WHERE session_id = ?
        ORDER BY id ASC
      `),
      deleteSessionsByTitular: db.prepare(`
        DELETE FROM sessions
        WHERE store_id = ? AND phone = ?
      `),
      getDailyUsage: db.prepare(`
        SELECT llm_turns FROM ai_daily_usage
        WHERE store_id = ? AND day_utc = ?
      `),
      incrementDailyUsage: db.prepare(`
        INSERT INTO ai_daily_usage (store_id, day_utc, llm_turns, updated_at)
        VALUES (?, ?, 1, ?)
        ON CONFLICT(store_id, day_utc) DO UPDATE SET
          llm_turns = ai_daily_usage.llm_turns + 1,
          updated_at = excluded.updated_at
      `),
    };
  }

  normalizeRow(row) {
    return row ? { ...row } : null;
  }

  isExpired(lastMessageAtIso, nowMs = Date.now()) {
    const lastMs = Date.parse(lastMessageAtIso);
    if (!Number.isFinite(lastMs)) return true;
    return nowMs - lastMs > this.sessionTtlMinutes * 60 * 1000;
  }

  /**
   * Obtém a sessão ativa de um cliente (ou cria uma nova se não existir ou se expirou por inatividade).
   */
  getOrCreateActiveSession({
    storeId,
    phone,
    customerName = null,
    isSandbox = false,
    forceReset = false,
    consentSource = null,
    now = new Date(),
  }) {
    const sandboxFlag = isSandbox ? 1 : 0;
    const cleanPhone = SessionStore.normalizePhone(phone, {
      isSandbox: Boolean(sandboxFlag),
    });
    const numericStoreId = Number(storeId);
    const nowIso = now.toISOString();

    const existing = this.normalizeRow(
      this.stmts.findOpenSession.get(numericStoreId, cleanPhone, sandboxFlag)
    );

    if (existing) {
      if (forceReset || this.isExpired(existing.last_message_at, now.getTime())) {
        this.stmts.closeSession.run(nowIso, nowIso, existing.id);
      } else {
        this.stmts.touchSession.run(nowIso, nowIso, existing.id);
        return {
          ...existing,
          isNew: false,
          handoffActive: Boolean(existing.handoff_active),
          isSandbox: Boolean(existing.is_sandbox),
          consentStatus: existing.consent_status || 'granted',
          consentAt: existing.consent_at || existing.created_at,
          consentSource: existing.consent_source || 'whatsapp_initiated',
        };
      }
    }

    let resolvedConsentStatus = 'granted';
    let resolvedConsentAt = nowIso;
    let resolvedConsentSource =
      consentSource || (sandboxFlag ? 'sandbox' : 'whatsapp_initiated');

    if (!sandboxFlag && cleanPhone) {
      const savedConsent = this.stmts.getTitularConsent.get(
        numericStoreId,
        cleanPhone
      );
      if (savedConsent) {
        resolvedConsentStatus = savedConsent.status;
        resolvedConsentAt = savedConsent.updated_at;
        resolvedConsentSource = savedConsent.source;
      } else {
        this.stmts.upsertTitularConsent.run(
          numericStoreId,
          cleanPhone,
          'granted',
          resolvedConsentSource,
          'v1',
          nowIso
        );
      }
    }

    const info = this.stmts.insertSession.run(
      numericStoreId,
      cleanPhone,
      customerName || null,
      sandboxFlag,
      resolvedConsentStatus,
      resolvedConsentAt,
      resolvedConsentSource,
      nowIso,
      nowIso,
      nowIso
    );
    const sessionId = Number(info.lastInsertRowid);
    const channelOrderId = `wpp:${numericStoreId}:${cleanPhone}:${sessionId}`;
    this.stmts.insertEmptyCart.run(sessionId, channelOrderId, nowIso);

    return {
      id: sessionId,
      store_id: numericStoreId,
      phone: cleanPhone,
      customer_name: customerName || null,
      is_sandbox: sandboxFlag,
      handoff_active: 0,
      consent_status: resolvedConsentStatus,
      consent_at: resolvedConsentAt,
      consent_source: resolvedConsentSource,
      created_at: nowIso,
      updated_at: nowIso,
      last_message_at: nowIso,
      closed_at: null,
      isNew: true,
      handoffActive: false,
      isSandbox: Boolean(sandboxFlag),
      consentStatus: resolvedConsentStatus,
      consentAt: resolvedConsentAt,
      consentSource: resolvedConsentSource,
    };
  }

  closeSession(sessionId, now = new Date()) {
    const nowIso = now.toISOString();
    this.stmts.closeSession.run(nowIso, nowIso, Number(sessionId));
  }

  /**
   * Encerra a sessão ativa de um telefone quando o pedido é concluído ou cancelado,
   * liberando a IA caso o mesmo cliente faça outro pedido mais tarde.
   */
  closeOpenSessionByPhone(storeId, phone, now = new Date()) {
    const cleanPhone = SessionStore.normalizePhone(phone, { isSandbox: false });
    const existing = this.normalizeRow(
      this.stmts.findOpenSession.get(Number(storeId), cleanPhone, 0)
    );
    if (!existing) return false;
    const nowIso = now.toISOString();
    this.stmts.closeSession.run(nowIso, nowIso, Number(existing.id));
    return true;
  }

  /**
   * Encerra/reseta todas as sessões abertas (incluindo handoff humano) de uma loja.
   * Acionado quando o lojista desliga a IA geral, garantindo que todos os clientes
   * comecem uma sessão limpa ao religar o atendimento automático.
   */
  resetAllStoreSessions(storeId, now = new Date()) {
    const nowIso = now.toISOString();
    const info = this.stmts.closeAllStoreSessions.run(
      nowIso,
      nowIso,
      Number(storeId)
    );
    return Number(info?.changes || 0);
  }

  /**
   * Apaga o endereço de entrega e bairro do rascunho e dos logs de tools após a impressão física.
   */
  purgeOrderAddress({ storeId, orderId = null, phone = null, now = new Date() }) {
    const numericStoreId = Number(storeId);
    const nowIso = now.toISOString();
    const sessionIds = new Set();

    if (orderId != null && Number.isFinite(Number(orderId))) {
      const rows = this.stmts.findDraftCartsBySubmittedOrder.all(
        numericStoreId,
        Number(orderId)
      );
      for (const r of rows) {
        if (r?.session_id) sessionIds.add(Number(r.session_id));
      }
    }

    if (phone) {
      const cleanPhone = SessionStore.normalizePhone(phone, { isSandbox: false });
      const open = this.normalizeRow(
        this.stmts.findOpenSession.get(numericStoreId, cleanPhone, 0)
      );
      if (open?.id) sessionIds.add(Number(open.id));
    }

    for (const sid of sessionIds) {
      this.stmts.clearDraftCartAddress.run(nowIso, sid);
      const audits = this.stmts.listToolAudits.all(sid);
      for (const a of audits) {
        let changed = false;
        let argsObj = null;
        let resObj = null;
        try {
          argsObj = JSON.parse(a.argsJson || '{}');
          if (argsObj && typeof argsObj === 'object') {
            if ('deliveryAddress' in argsObj || 'neighborhood' in argsObj) {
              delete argsObj.deliveryAddress;
              delete argsObj.neighborhood;
              changed = true;
            }
          }
        } catch (_) {}
        try {
          resObj = JSON.parse(a.resultJson || '{}');
          if (resObj && typeof resObj === 'object') {
            if ('deliveryAddress' in resObj || 'neighborhood' in resObj) {
              delete resObj.deliveryAddress;
              delete resObj.neighborhood;
              changed = true;
            }
          }
        } catch (_) {}
        if (changed) {
          this.stmts.updateToolAuditJson.run(
            JSON.stringify(argsObj ?? {}),
            JSON.stringify(resObj ?? {}),
            a.id
          );
        }
      }
    }

    return sessionIds.size > 0;
  }

  setHandoff(sessionId, active, now = new Date()) {
    const nowIso = now.toISOString();
    this.stmts.setHandoff.run(active ? 1 : 0, nowIso, Number(sessionId));
  }

  /**
   * Salva apenas mensagens limpas ('user' | 'assistant'), garantindo compatibilidade total
   * entre diferentes provedores LLM durante failover.
   */
  appendMessage(sessionId, role, content, providerUsed = null, now = new Date()) {
    if (role !== 'user' && role !== 'assistant') {
      throw new Error(`Role inválida para histórico limpo: ${role}`);
    }
    const text = String(content ?? '').trim();
    if (!text) return null;

    const nowIso = now.toISOString();
    const info = this.stmts.insertMessage.run(
      Number(sessionId),
      role,
      text,
      providerUsed || null,
      nowIso
    );
    this.stmts.touchSession.run(nowIso, nowIso, Number(sessionId));
    return Number(info.lastInsertRowid);
  }

  /**
   * Retorna as últimas N mensagens em ordem cronológica prontas para o array `messages` da LLM.
   */
  getRecentMessages(sessionId, limit = this.slidingWindowMessages) {
    const rows = this.stmts.getRecentMessagesDesc.all(
      Number(sessionId),
      Number(limit)
    );
    return rows
      .map((r) => ({
        id: r.id,
        role: r.role,
        content: r.content,
        providerUsed: r.providerUsed || null,
        createdAt: r.createdAt,
      }))
      .reverse();
  }

  getDraftCart(sessionId) {
    const row = this.normalizeRow(this.stmts.getDraftCart.get(Number(sessionId)));
    if (!row) {
      return {
        sessionId: Number(sessionId),
        items: [],
        customerName: null,
        deliveryAddress: null,
        neighborhood: null,
        deliveryFee: 0,
        paymentMethod: null,
        notes: null,
        channelOrderId: null,
        submittedOrderId: null,
      };
    }

    let items = [];
    try {
      const parsed = JSON.parse(row.items_json || '[]');
      if (Array.isArray(parsed)) items = parsed;
    } catch (_) {
      items = [];
    }

    return {
      sessionId: Number(row.session_id),
      items,
      customerName: row.customer_name || null,
      deliveryAddress: row.delivery_address || null,
      neighborhood: row.neighborhood || null,
      deliveryFee: Number(row.delivery_fee || 0),
      paymentMethod: row.payment_method || null,
      notes: row.notes || null,
      channelOrderId: row.channel_order_id || null,
      submittedOrderId:
        row.submitted_order_id != null ? Number(row.submitted_order_id) : null,
    };
  }

  saveDraftCart(sessionId, draft, now = new Date()) {
    const current = this.getDraftCart(sessionId);
    const merged = {
      ...current,
      ...draft,
    };
    const nowIso = now.toISOString();

    this.stmts.upsertDraftCart.run(
      Number(sessionId),
      JSON.stringify(Array.isArray(merged.items) ? merged.items : []),
      merged.customerName || null,
      merged.deliveryAddress || null,
      merged.neighborhood || null,
      Number(merged.deliveryFee || 0),
      merged.paymentMethod || null,
      merged.notes || null,
      merged.channelOrderId || null,
      merged.submittedOrderId != null ? Number(merged.submittedOrderId) : null,
      nowIso
    );

    return this.getDraftCart(sessionId);
  }

  recordToolAudit({
    sessionId,
    storeId,
    provider,
    toolName,
    args,
    result,
    now = new Date(),
  }) {
    const nowIso = now.toISOString();
    const info = this.stmts.insertToolAudit.run(
      Number(sessionId),
      Number(storeId),
      String(provider || 'unknown'),
      String(toolName),
      JSON.stringify(args ?? {}),
      JSON.stringify(result ?? {}),
      nowIso
    );
    return Number(info.lastInsertRowid);
  }

  getToolAuditLog(sessionId) {
    return this.stmts.listToolAudits.all(Number(sessionId)).map((r) => ({
      id: r.id,
      sessionId: r.sessionId,
      storeId: r.storeId,
      provider: r.provider,
      toolName: r.toolName,
      args: JSON.parse(r.argsJson || '{}'),
      result: JSON.parse(r.resultJson || '{}'),
      createdAt: r.createdAt,
    }));
  }

  /**
   * Expurgo LGPD (F6 / IA-24): remove sessões e mensagens em cascata mais antigas que `maxAgeDays`.
   */
  purgeOlderThanDays(maxAgeDays = 30, now = new Date()) {
    const cutoffIso = new Date(
      now.getTime() - Number(maxAgeDays) * 24 * 60 * 60 * 1000
    ).toISOString();
    const info = this.stmts.purgeOldSessions.run(cutoffIso);
    return Number(info.changes || 0);
  }

  /**
   * LGPD — Registra ou atualiza o consentimento (opt-in / opt-out) do titular por loja e telefone (`IA-24`).
   */
  recordConsent({
    storeId,
    phone,
    granted = true,
    source = 'whatsapp_opt_in',
    termsVersion = 'v1',
    now = new Date(),
  }) {
    const cleanPhone = SessionStore.normalizePhone(phone);
    const numericStoreId = Number(storeId);
    const status = granted ? 'granted' : 'revoked';
    const cleanSource = String(source || 'whatsapp_opt_in').trim() || 'whatsapp_opt_in';
    const cleanVersion = String(termsVersion || 'v1').trim() || 'v1';
    const nowIso = now.toISOString();

    this.stmts.upsertTitularConsent.run(
      numericStoreId,
      cleanPhone,
      status,
      cleanSource,
      cleanVersion,
      nowIso
    );
    this.stmts.updateOpenSessionConsent.run(
      status,
      nowIso,
      cleanSource,
      nowIso,
      numericStoreId,
      cleanPhone
    );

    return {
      storeId: numericStoreId,
      phone: cleanPhone,
      status,
      granted: Boolean(granted),
      source: cleanSource,
      termsVersion: cleanVersion,
      updatedAt: nowIso,
    };
  }

  /**
   * LGPD — Consulta o estado atual de consentimento do titular (`IA-24`).
   */
  getConsent({ storeId, phone }) {
    const cleanPhone = SessionStore.normalizePhone(phone);
    const numericStoreId = Number(storeId);
    const row = this.stmts.getTitularConsent.get(numericStoreId, cleanPhone);
    if (!row) {
      return {
        storeId: numericStoreId,
        phone: cleanPhone,
        status: 'pending',
        granted: false,
        source: null,
        termsVersion: null,
        updatedAt: null,
      };
    }
    return {
      storeId: numericStoreId,
      phone: cleanPhone,
      status: row.status,
      granted: row.status === 'granted',
      source: row.source,
      termsVersion: row.terms_version,
      updatedAt: row.updated_at,
    };
  }

  /**
   * LGPD — Portabilidade / Exportação dos dados do titular por loja e telefone (`IA-24`).
   */
  exportTitularData({ storeId, phone }) {
    const cleanPhone = SessionStore.normalizePhone(phone);
    const numericStoreId = Number(storeId);
    const consent = this.getConsent({ storeId: numericStoreId, phone: cleanPhone });
    const sessions = this.stmts.listSessionsByTitular
      .all(numericStoreId, cleanPhone)
      .map((s) => {
        const sessionObj = this.normalizeRow(s);
        return {
          sessionId: sessionObj.id,
          createdAt: sessionObj.created_at,
          lastMessageAt: sessionObj.last_message_at,
          closedAt: sessionObj.closed_at,
          consentStatus: sessionObj.consent_status || 'granted',
          consentAt: sessionObj.consent_at || sessionObj.created_at,
          consentSource: sessionObj.consent_source || 'whatsapp_initiated',
          messages: this.stmts.listAllMessagesBySession
            .all(sessionObj.id)
            .map((m) => ({ ...m })),
          draftCart: this.getDraftCart(sessionObj.id),
          toolAudit: this.getToolAuditLog(sessionObj.id),
        };
      });

    return {
      storeId: numericStoreId,
      phone: cleanPhone,
      exportedAt: new Date().toISOString(),
      consent,
      sessionsCount: sessions.length,
      sessions,
    };
  }

  /**
   * LGPD — Direito de eliminação dos dados do titular em cascata (`IA-24`).
   */
  deleteTitularData({ storeId, phone }) {
    const cleanPhone = SessionStore.normalizePhone(phone);
    const numericStoreId = Number(storeId);
    const info = this.stmts.deleteSessionsByTitular.run(
      numericStoreId,
      cleanPhone
    );
    const consentInfo = this.stmts.deleteTitularConsent.run(
      numericStoreId,
      cleanPhone
    );
    return {
      deletedSessions: Number(info.changes || 0),
      consentCleared: Number(consentInfo.changes || 0) > 0,
    };
  }

  /**
   * Controle de cota diária de turnos IA por loja (`IA-25`).
   */
  getDailyLlmTurns(storeId, now = new Date()) {
    const dayUtc = now.toISOString().slice(0, 10);
    const row = this.stmts.getDailyUsage.get(Number(storeId), dayUtc);
    return row ? Number(row.llm_turns || 0) : 0;
  }

  incrementDailyLlmTurns(storeId, now = new Date()) {
    const dayUtc = now.toISOString().slice(0, 10);
    const nowIso = now.toISOString();
    this.stmts.incrementDailyUsage.run(Number(storeId), dayUtc, nowIso);
    return this.getDailyLlmTurns(storeId, now);
  }
}

module.exports = {
  SessionStore,
};
