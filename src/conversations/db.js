'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  store_id INTEGER NOT NULL,
  phone TEXT NOT NULL,
  customer_name TEXT,
  is_sandbox INTEGER NOT NULL DEFAULT 0,
  handoff_active INTEGER NOT NULL DEFAULT 0,
  consent_status TEXT NOT NULL DEFAULT 'granted' CHECK (consent_status IN ('pending', 'granted', 'revoked')),
  consent_at TEXT,
  consent_source TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_message_at TEXT NOT NULL,
  closed_at TEXT
);

CREATE TABLE IF NOT EXISTS titular_consents (
  store_id INTEGER NOT NULL,
  phone TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('granted', 'revoked')),
  source TEXT NOT NULL DEFAULT 'whatsapp_initiated',
  terms_version TEXT NOT NULL DEFAULT 'v1',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (store_id, phone)
);

CREATE INDEX IF NOT EXISTS idx_sessions_active_lookup
  ON sessions (store_id, phone, is_sandbox, closed_at);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  content TEXT NOT NULL,
  provider_used TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (session_id) REFERENCES sessions (id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_messages_session_id
  ON messages (session_id, id);

CREATE TABLE IF NOT EXISTS draft_carts (
  session_id INTEGER PRIMARY KEY,
  items_json TEXT NOT NULL DEFAULT '[]',
  customer_name TEXT,
  delivery_address TEXT,
  neighborhood TEXT,
  delivery_fee REAL NOT NULL DEFAULT 0,
  payment_method TEXT,
  notes TEXT,
  channel_order_id TEXT,
  submitted_order_id INTEGER,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (session_id) REFERENCES sessions (id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS tool_audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL,
  store_id INTEGER NOT NULL,
  provider TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  args_json TEXT NOT NULL,
  result_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (session_id) REFERENCES sessions (id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_tool_audit_session
  ON tool_audit_log (session_id, id);

CREATE TABLE IF NOT EXISTS ai_daily_usage (
  store_id INTEGER NOT NULL,
  day_utc TEXT NOT NULL,
  llm_turns INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (store_id, day_utc)
);
`;

function openConversationsDb(dbPath) {
  const resolved = dbPath === ':memory:' ? ':memory:' : path.resolve(dbPath);
  if (resolved !== ':memory:') {
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
  }

  const db = new DatabaseSync(resolved);
  db.exec('PRAGMA foreign_keys = ON;');
  if (resolved !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = NORMAL;');
    db.exec('PRAGMA busy_timeout = 5000;');
  }
  db.exec(SCHEMA_SQL);
  ensureSessionConsentColumns(db);

  return db;
}

function ensureSessionConsentColumns(db) {
  const cols = new Set(
    db
      .prepare('PRAGMA table_info(sessions)')
      .all()
      .map((c) => c.name)
  );
  if (!cols.has('consent_status')) {
    db.exec(
      "ALTER TABLE sessions ADD COLUMN consent_status TEXT NOT NULL DEFAULT 'granted';"
    );
  }
  if (!cols.has('consent_at')) {
    db.exec('ALTER TABLE sessions ADD COLUMN consent_at TEXT;');
  }
  if (!cols.has('consent_source')) {
    db.exec('ALTER TABLE sessions ADD COLUMN consent_source TEXT;');
  }
}

module.exports = {
  openConversationsDb,
  SCHEMA_SQL,
};
