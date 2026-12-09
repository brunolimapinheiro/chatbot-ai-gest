'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const SECRETS_FILE_NAME = 'secrets.dat';
const FALLBACK_KEY_FILE_NAME = '.vault.key';
const MAGIC_HEADER = Buffer.from('GSV1', 'ascii');
const MODE_DPAPI = 0x01;
const MODE_AES_GCM = 0x02;
const DPAPI_ENTROPY = 'GEST-CHATBOT-VAULT-V1';

/**
 * Chaves sensíveis protegidas pelo cofre criptografado (`secrets.dat`).
 * Qualquer valor encontrado em texto puro no `.env` para estas chaves
 * é migrado automaticamente para `secrets.dat` e limpo do `.env`.
 */
const PROTECTED_KEYS = Object.freeze([
  'GEMINI_API_KEY',
  'GROQ_API_KEY',
  'MISTRAL_API_KEY',
  'OPENROUTER_API_KEY',
  'CHATBOT_GATEWAY_SECRET',
  'STORE_TOKENS_JSON',
  'META_PHONE_NUMBER_ID',
  'META_ACCESS_TOKEN',
  'META_VERIFY_TOKEN',
  'META_APP_SECRET',
]);

const PROTECTED_KEY_SET = new Set(PROTECTED_KEYS);

function isProtectedKey(key) {
  return PROTECTED_KEY_SET.has(String(key || '').trim());
}

function getSecretsPath(rootDir) {
  return path.resolve(rootDir, SECRETS_FILE_NAME);
}

function getFallbackKeyPath(rootDir) {
  return path.resolve(rootDir, FALLBACK_KEY_FILE_NAME);
}

function shouldUseDpapi() {
  return (
    process.platform === 'win32' &&
    !(process.env.CHATBOT_VAULT_KEY && process.env.CHATBOT_VAULT_KEY.trim())
  );
}

function runPowerShellDpapi(action, inputBase64) {
  const script =
    action === 'protect'
      ? [
          "$ProgressPreference = 'SilentlyContinue'",
          'Add-Type -AssemblyName System.Security',
          '$raw = ([Console]::In.ReadToEnd()).Trim()',
          '$b = [Convert]::FromBase64String($raw)',
          `$e = [Text.Encoding]::UTF8.GetBytes('${DPAPI_ENTROPY}')`,
          '$out = [Security.Cryptography.ProtectedData]::Protect($b, $e, [Security.Cryptography.DataProtectionScope]::CurrentUser)',
          '[Console]::Out.Write([Convert]::ToBase64String($out))',
        ].join('; ')
      : [
          "$ProgressPreference = 'SilentlyContinue'",
          'Add-Type -AssemblyName System.Security',
          '$raw = ([Console]::In.ReadToEnd()).Trim()',
          '$b = [Convert]::FromBase64String($raw)',
          `$e = [Text.Encoding]::UTF8.GetBytes('${DPAPI_ENTROPY}')`,
          '$out = [Security.Cryptography.ProtectedData]::Unprotect($b, $e, [Security.Cryptography.DataProtectionScope]::CurrentUser)',
          '[Console]::Out.Write([Convert]::ToBase64String($out))',
        ].join('; ');

  const encodedCommand = Buffer.from(script, 'utf16le').toString('base64');
  const stdout = execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodedCommand],
    {
      input: inputBase64,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      timeout: 15000,
    }
  );
  return stdout.trim();
}

function resolveAesKey(rootDir, { createIfMissing = false } = {}) {
  const envKey = (process.env.CHATBOT_VAULT_KEY || '').trim();
  if (envKey) {
    return crypto.createHash('sha256').update(envKey, 'utf8').digest();
  }

  const keyPath = getFallbackKeyPath(rootDir);
  if (fs.existsSync(keyPath)) {
    const hex = fs.readFileSync(keyPath, 'utf8').trim();
    const buf = Buffer.from(hex, 'hex');
    if (buf.length === 32) {
      return buf;
    }
    throw new Error(`Chave inválida em ${FALLBACK_KEY_FILE_NAME}.`);
  }

  if (!createIfMissing) {
    throw new Error(
      `Chave do cofre não encontrada (defina CHATBOT_VAULT_KEY ou garanta ${FALLBACK_KEY_FILE_NAME}).`
    );
  }

  const freshKey = crypto.randomBytes(32);
  fs.writeFileSync(keyPath, freshKey.toString('hex') + '\n', {
    encoding: 'utf8',
    mode: 0o600,
  });
  return freshKey;
}

function encryptPayload(rootDir, plaintextBuffer) {
  if (shouldUseDpapi()) {
    const protectedB64 = runPowerShellDpapi(
      'protect',
      plaintextBuffer.toString('base64')
    );
    const cipherBuf = Buffer.from(protectedB64, 'base64');
    return {
      engine: 'DPAPI',
      buffer: Buffer.concat([MAGIC_HEADER, Buffer.from([MODE_DPAPI]), cipherBuf]),
    };
  }

  const key = resolveAesKey(rootDir, { createIfMissing: true });
  try {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([
      cipher.update(plaintextBuffer),
      cipher.final(),
    ]);
    const authTag = cipher.getAuthTag();
    return {
      engine: 'AES-256-GCM',
      buffer: Buffer.concat([
        MAGIC_HEADER,
        Buffer.from([MODE_AES_GCM]),
        iv,
        authTag,
        encrypted,
      ]),
    };
  } finally {
    key.fill(0);
  }
}

function decryptPayload(rootDir, fileBuffer) {
  if (
    !Buffer.isBuffer(fileBuffer) ||
    fileBuffer.length < 6 ||
    !fileBuffer.subarray(0, 4).equals(MAGIC_HEADER)
  ) {
    throw new Error('Formato de secrets.dat inválido ou corrompido.');
  }

  const mode = fileBuffer[4];
  const body = fileBuffer.subarray(5);

  if (mode === MODE_DPAPI) {
    if (process.platform !== 'win32') {
      throw new Error(
        'secrets.dat foi criptografado com DPAPI do Windows e não pode ser aberto neste sistema operacional.'
      );
    }
    const plainB64 = runPowerShellDpapi('unprotect', body.toString('base64'));
    return {
      engine: 'DPAPI',
      buffer: Buffer.from(plainB64, 'base64'),
    };
  }

  if (mode === MODE_AES_GCM) {
    if (body.length < 28) {
      throw new Error('Payload AES-256-GCM truncado em secrets.dat.');
    }
    const iv = body.subarray(0, 12);
    const authTag = body.subarray(12, 28);
    const encrypted = body.subarray(28);
    const key = resolveAesKey(rootDir, { createIfMissing: false });
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(authTag);
      const plain = Buffer.concat([decipher.update(encrypted), decipher.final()]);
      return {
        engine: 'AES-256-GCM',
        buffer: plain,
      };
    } finally {
      key.fill(0);
    }
  }

  throw new Error(`Modo de criptografia desconhecido em secrets.dat: ${mode}`);
}

function readVault(rootDir) {
  const secretsPath = getSecretsPath(rootDir);
  if (!fs.existsSync(secretsPath)) {
    return { secrets: {}, engine: null, exists: false };
  }

  const raw = fs.readFileSync(secretsPath);
  const { engine, buffer } = decryptPayload(rootDir, raw);
  try {
    const parsed = JSON.parse(buffer.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { secrets: {}, engine, exists: true };
    }
    const clean = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'string' && v.trim() !== '') {
        clean[k] = v;
      }
    }
    return { secrets: clean, engine, exists: true };
  } finally {
    buffer.fill(0);
  }
}

function writeVault(rootDir, secretsMap) {
  const secretsPath = getSecretsPath(rootDir);
  const clean = {};
  for (const [k, v] of Object.entries(secretsMap || {})) {
    const trimmedKey = String(k || '').trim();
    if (trimmedKey && typeof v === 'string' && v.trim() !== '') {
      clean[trimmedKey] = v.trim();
    }
  }

  const jsonBuffer = Buffer.from(JSON.stringify(clean), 'utf8');
  try {
    const { engine, buffer } = encryptPayload(rootDir, jsonBuffer);
    const tmpPath = `${secretsPath}.tmp`;
    fs.writeFileSync(tmpPath, buffer, { mode: 0o600 });
    fs.renameSync(tmpPath, secretsPath);
    return { count: Object.keys(clean).length, engine, secretsPath };
  } finally {
    jsonBuffer.fill(0);
  }
}

function parseEnvLine(line) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('#')) {
    return null;
  }
  const normalized = trimmed.startsWith('export ')
    ? trimmed.slice(7).trim()
    : trimmed;
  const eqIdx = normalized.indexOf('=');
  if (eqIdx <= 0) {
    return null;
  }

  const key = normalized.slice(0, eqIdx).trim();
  let rawValue = normalized.slice(eqIdx + 1).trim();

  if (
    (rawValue.startsWith('"') && rawValue.endsWith('"') && rawValue.length >= 2) ||
    (rawValue.startsWith("'") && rawValue.endsWith("'") && rawValue.length >= 2)
  ) {
    rawValue = rawValue.slice(1, -1);
  } else if (rawValue.startsWith('#')) {
    rawValue = '';
  } else {
    const commentIdx = rawValue.indexOf(' #');
    if (commentIdx >= 0) {
      rawValue = rawValue.slice(0, commentIdx).trim();
    }
  }

  return { key, value: rawValue.trim() };
}

/**
 * Detecta segredos protegidos em texto puro no `.env`, salva em `secrets.dat`
 * e substitui os valores no `.env` por vazio com comentário de auditoria.
 */
function migratePlaintextEnv(rootDir, { silent = false } = {}) {
  const envPath = path.resolve(rootDir, '.env');
  if (!fs.existsSync(envPath)) {
    return { migratedKeys: [], engine: null };
  }

  const original = fs.readFileSync(envPath, 'utf8');
  const lineEnding = original.includes('\r\n') ? '\r\n' : '\n';
  const lines = original.split(/\r?\n/);

  const extracted = {};
  const newLines = lines.map((line) => {
    const parsed = parseEnvLine(line);
    if (!parsed || !isProtectedKey(parsed.key) || !parsed.value) {
      return line;
    }
    extracted[parsed.key] = parsed.value;
    return `${parsed.key}= # [protegido em ${SECRETS_FILE_NAME}]`;
  });

  const migratedKeys = Object.keys(extracted);
  if (migratedKeys.length === 0) {
    return { migratedKeys: [], engine: null };
  }

  let existing = {};
  try {
    existing = readVault(rootDir).secrets;
  } catch (err) {
    if (!silent) {
      console.warn(
        `[secrets] aviso ao ler ${SECRETS_FILE_NAME} antes da migração: ${err.message}`
      );
    }
  }

  const merged = { ...existing, ...extracted };
  const { engine } = writeVault(rootDir, merged);

  // Só limpa o `.env` após garantir que `secrets.dat` foi salvo com sucesso.
  fs.writeFileSync(envPath, newLines.join(lineEnding), 'utf8');

  if (!silent) {
    console.log(
      `[secrets] ${migratedKeys.length} segredo(s) migrado(s) do .env para ${SECRETS_FILE_NAME} (${engine}): ${migratedKeys.join(', ')}.`
    );
  }

  return { migratedKeys, engine };
}

/**
 * Inicializa o cofre no boot do `chatbot-ia`:
 * 1) Migra qualquer segredo em texto puro presente no `.env` para `secrets.dat` e limpa o `.env`.
 * 2) Descriptografa `secrets.dat` e injeta em `process.env` apenas chaves ainda não definidas
 *    (variáveis de ambiente da nuvem/Railway/OS sempre têm prioridade).
 */
function initializeSecretVault(rootDir, { silent = false, force = false } = {}) {
  const isTestRunner =
    !force &&
    (process.env.NODE_ENV === 'test' ||
      process.env.CHATBOT_DISABLE_VAULT === 'true' ||
      process.execArgv.includes('--test'));

  if (isTestRunner) {
    return { loadedCount: 0, migratedKeys: [], skipped: true };
  }

  let migratedKeys = [];
  try {
    const migration = migratePlaintextEnv(rootDir, { silent });
    migratedKeys = migration.migratedKeys;
  } catch (err) {
    if (!silent) {
      console.warn(`[secrets] falha ao migrar .env: ${err.message}`);
    }
  }

  const secretsPath = getSecretsPath(rootDir);
  if (!fs.existsSync(secretsPath)) {
    return { loadedCount: 0, migratedKeys, skipped: false };
  }

  try {
    const { secrets, engine } = readVault(rootDir);
    let loadedCount = 0;
    for (const [key, value] of Object.entries(secrets)) {
      if (!process.env[key] || String(process.env[key]).trim() === '') {
        process.env[key] = value;
        loadedCount += 1;
      }
    }
    if (!silent && loadedCount > 0) {
      console.log(
        `[secrets] ${loadedCount} segredo(s) carregado(s) de ${SECRETS_FILE_NAME} (${engine}).`
      );
    }
    return { loadedCount, migratedKeys, engine, skipped: false };
  } catch (err) {
    if (!silent) {
      console.error(
        `[secrets] ERRO ao carregar ${SECRETS_FILE_NAME}: ${err.message}`
      );
    }
    return { loadedCount: 0, migratedKeys, error: err.message, skipped: false };
  }
}

function setSecret(rootDir, key, value) {
  const normalizedKey = String(key || '').trim();
  const normalizedVal = String(value || '').trim();
  if (!normalizedKey) {
    throw new Error('Nome da chave é obrigatório.');
  }
  if (!normalizedVal) {
    throw new Error('Valor do segredo não pode ser vazio.');
  }

  let current = {};
  if (fs.existsSync(getSecretsPath(rootDir))) {
    current = readVault(rootDir).secrets;
  }
  current[normalizedKey] = normalizedVal;
  return writeVault(rootDir, current);
}

function removeSecret(rootDir, key) {
  const normalizedKey = String(key || '').trim();
  if (!fs.existsSync(getSecretsPath(rootDir))) {
    return { removed: false, count: 0 };
  }
  const { secrets } = readVault(rootDir);
  if (!(normalizedKey in secrets)) {
    return { removed: false, count: Object.keys(secrets).length };
  }
  delete secrets[normalizedKey];
  const res = writeVault(rootDir, secrets);
  return { removed: true, ...res };
}

function maskPreview(value) {
  const str = String(value || '');
  if (str.length <= 4) {
    return `**** (len=${str.length})`;
  }
  return `****${str.slice(-4)} (len=${str.length})`;
}

function listSecrets(rootDir) {
  const { secrets, engine, exists } = readVault(rootDir);
  const items = Object.entries(secrets).map(([key, value]) => ({
    key,
    preview: maskPreview(value),
  }));
  return { exists, engine, items };
}

function promptHidden(question) {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) {
      let data = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (chunk) => {
        data += chunk;
      });
      process.stdin.on('end', () => resolve(data.trim()));
      process.stdin.on('error', reject);
      return;
    }

    process.stdout.write(question);
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');

    let value = '';
    const onData = (ch) => {
      if (ch === '\r' || ch === '\n' || ch === '\u0004') {
        stdin.setRawMode(false);
        stdin.pause();
        stdin.removeListener('data', onData);
        process.stdout.write('\n');
        resolve(value.trim());
      } else if (ch === '\u0003') {
        stdin.setRawMode(false);
        stdin.pause();
        stdin.removeListener('data', onData);
        process.stdout.write('\n');
        reject(new Error('Cancelado pelo usuário.'));
      } else if (ch === '\u007f' || ch === '\b') {
        if (value.length > 0) {
          value = value.slice(0, -1);
          process.stdout.write('\b \b');
        }
      } else {
        value += ch;
        process.stdout.write('*');
      }
    };
    stdin.on('data', onData);
  });
}

async function runCli(argv = process.argv.slice(2)) {
  const rootDir = path.resolve(__dirname, '../..');
  const [command, keyArg, maybeVal] = argv;

  if (!command || command === 'help' || command === '--help' || command === '-h') {
    console.log(
      [
        'Cofre Criptografado de Segredos do chatbot-ia (secrets.dat)',
        '',
        'Uso:',
        '  npm run secrets -- set <CHAVE>      Salva um segredo com entrada oculta (recomendado)',
        '  npm run secrets -- list             Lista as chaves salvas (sem exibir valores)',
        '  npm run secrets -- remove <CHAVE>   Remove uma chave do cofre',
        '  npm run secrets -- migrate          Migra chaves sensíveis do .env para secrets.dat',
        '  npm run secrets -- status           Mostra estado do cofre e chaves protegidas',
        '',
        `Chaves protegidas automaticamente: ${PROTECTED_KEYS.join(', ')}`,
      ].join('\n')
    );
    return;
  }

  if (command === 'set') {
    if (!keyArg) {
      throw new Error('Informe o nome da chave. Ex: npm run secrets -- set GEMINI_API_KEY');
    }
    let secretValue = maybeVal;
    if (!secretValue) {
      secretValue = await promptHidden(`Digite o valor para ${keyArg}: `);
    }
    const res = setSecret(rootDir, keyArg, secretValue);
    console.log(
      `[secrets] Chave "${keyArg}" salva em ${SECRETS_FILE_NAME} (${res.engine}). Total no cofre: ${res.count}.`
    );
    return;
  }

  if (command === 'list') {
    const info = listSecrets(rootDir);
    if (!info.exists || info.items.length === 0) {
      console.log(`[secrets] Cofre vazio (${SECRETS_FILE_NAME} não possui chaves).`);
      return;
    }
    console.log(`[secrets] Engine: ${info.engine} | Chaves salvas (${info.items.length}):`);
    for (const item of info.items) {
      console.log(`  - ${item.key}: ${item.preview}`);
    }
    return;
  }

  if (command === 'remove' || command === 'delete') {
    if (!keyArg) {
      throw new Error('Informe o nome da chave. Ex: npm run secrets -- remove GEMINI_API_KEY');
    }
    const res = removeSecret(rootDir, keyArg);
    console.log(
      res.removed
        ? `[secrets] Chave "${keyArg}" removida de ${SECRETS_FILE_NAME}. Restantes: ${res.count}.`
        : `[secrets] Chave "${keyArg}" não estava salva no cofre.`
    );
    return;
  }

  if (command === 'migrate') {
    const res = migratePlaintextEnv(rootDir, { silent: false });
    if (res.migratedKeys.length === 0) {
      console.log('[secrets] Nenhum segredo em texto puro encontrado no .env para migrar.');
    }
    return;
  }

  if (command === 'status') {
    const secretsPath = getSecretsPath(rootDir);
    const exists = fs.existsSync(secretsPath);
    const info = exists ? listSecrets(rootDir) : { exists: false, engine: null, items: [] };
    console.log(`[secrets] Arquivo: ${secretsPath}`);
    console.log(`[secrets] Existe: ${exists ? 'sim' : 'não'}`);
    console.log(
      `[secrets] Engine padrão neste ambiente: ${shouldUseDpapi() ? 'DPAPI (Windows CurrentUser)' : 'AES-256-GCM'}`
    );
    console.log(`[secrets] Chaves no cofre: ${info.items.length}`);
    return;
  }

  throw new Error(`Comando desconhecido: "${command}". Use "npm run secrets -- help".`);
}

if (require.main === module) {
  runCli().catch((err) => {
    console.error(`[secrets] Erro: ${err.message}`);
    process.exit(1);
  });
}

module.exports = {
  SECRETS_FILE_NAME,
  PROTECTED_KEYS,
  isProtectedKey,
  initializeSecretVault,
  migratePlaintextEnv,
  readVault,
  writeVault,
  setSecret,
  removeSecret,
  listSecrets,
  maskPreview,
};
