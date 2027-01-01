#!/usr/bin/env node
/**
 * KOReaderPyLink - Node.js implementation of a KOReader sync server
 *
 * Endpoints (KOReader official sync protocol):
 * - POST /users/create        - Register a user
 * - GET  /users/auth          - Authenticate a user
 * - PUT  /syncs/progress      - Update reading progress
 * - GET  /syncs/progress/:doc - Get reading progress for a document
 *
 * Extra endpoints:
 * - GET  /healthstatus        - Health check
 * - GET  /healthcheck         - Health check (alias)
 * - GET  /api/v1/clippings    - List clippings/progress records
 * - GET  /api/v1/clippings/:document - CrossPoint clippings probe / get clippings
 * - PUT  /api/v1/clippings/:document - Upload clippings
 */

require('dotenv').config();

const express = require('express');
const cors = require('cors');
const morgan = require('morgan');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const app = express();
const port = process.env.PORT || 8081;
const APP_VERSION = '1.0.9';

// ==========================================
// Middleware
// ==========================================
app.use(cors());
app.use(express.json());
app.use(morgan('combined'));

// Request debug logging (after body parsing)
app.use((req, res, next) => {
  const timestamp = new Date().toISOString();
  console.error(`[${timestamp}] >>> ${req.method} ${req.originalUrl}`);
  console.error(`>>> HEADERS: ${JSON.stringify(req.headers)}`);
  console.error(`>>> QUERY: ${JSON.stringify(req.query)}`);
  next();
});

// ==========================================
// Database (JSON file or Upstash Redis)
// ==========================================
const defaultDataDir = process.env.VERCEL ? '/tmp' : './data';
const dbPath = process.env.DATABASE_PATH || path.join(defaultDataDir, 'db.json');
const clippingsDbPath =
  process.env.CLIPPINGS_DB_PATH ||
  path.join(path.dirname(dbPath), 'clipping.db');
const historyDbPath =
  process.env.HISTORY_DB_PATH ||
  path.join(path.dirname(dbPath), 'history.db');

const UPSTASH_REDIS_REST_URL = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || '';
const UPSTASH_REDIS_REST_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || '';
const USE_REDIS_DB = Boolean(UPSTASH_REDIS_REST_URL && UPSTASH_REDIS_REST_TOKEN);
const REDIS_DB_KEY = process.env.KOSYNC_DB_KEY || 'koreadersync:db';
const REDIS_CLIPPINGS_KEY = process.env.KOSYNC_CLIPPINGS_KEY || 'koreadersync:clippings';
const REDIS_HISTORY_KEY = process.env.KOSYNC_HISTORY_KEY || 'koreadersync:history';

async function redisCommand(command) {
  const res = await fetch(UPSTASH_REDIS_REST_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${UPSTASH_REDIS_REST_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(command),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`Redis HTTP ${res.status}: ${JSON.stringify(data)}`);
  }
  if (data && data.error) {
    throw new Error(`Redis error: ${data.error}`);
  }
  return data ? data.result : null;
}

function ensureDataDir() {
  if (USE_REDIS_DB) return;
  for (const p of [dbPath, clippingsDbPath, historyDbPath]) {
    const dir = path.dirname(p);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }
}
ensureDataDir();

function normalizeDb(db) {
  const out = db && typeof db === 'object' ? db : {};
  if (!Array.isArray(out.users)) out.users = [];
  if (!Array.isArray(out.documents)) out.documents = [];
  if (!out.clippings || typeof out.clippings !== 'object') out.clippings = {};
  return out;
}

async function readDb() {
  if (USE_REDIS_DB) {
    try {
      const raw = await redisCommand(['GET', REDIS_DB_KEY]);
      if (!raw) return { users: [], documents: [], clippings: {} };
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      return normalizeDb(parsed);
    } catch (e) {
      console.error('[DB] Redis readDb error: ' + (e && e.message ? e.message : e));
      return { users: [], documents: [], clippings: {} };
    }
  }
  try {
    const data = fs.readFileSync(dbPath, 'utf8');
    return normalizeDb(JSON.parse(data));
  } catch (e) {
    return { users: [], documents: [], clippings: {} };
  }
}

async function writeDb(db) {
  const toSave = {
    users: Array.isArray(db.users) ? db.users : [],
    documents: Array.isArray(db.documents) ? db.documents : [],
  };
  if (USE_REDIS_DB) {
    await redisCommand(['SET', REDIS_DB_KEY, JSON.stringify(toSave)]);
    return;
  }
  const dir = path.dirname(dbPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(dbPath, JSON.stringify(toSave, null, 2));
}

function normalizeClippingsDb(parsed) {
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.clippings && typeof parsed.clippings === 'object' && !Array.isArray(parsed.clippings)) {
    return { clippings: parsed.clippings };
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    return { clippings: parsed.clippings && typeof parsed.clippings === 'object' && !Array.isArray(parsed.clippings) ? parsed.clippings : {} };
  }
  return { clippings: {} };
}

async function readClippingsDb() {
  if (USE_REDIS_DB) {
    try {
      const raw = await redisCommand(['GET', REDIS_CLIPPINGS_KEY]);
      if (raw) {
        const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
        return normalizeClippingsDb(parsed);
      }
    } catch (e) {
      console.error('[DB] Redis readClippingsDb error: ' + (e && e.message ? e.message : e));
    }

    // Migrate legacy clippings from db.json/db record if present
    const legacy = await readDb();
    const legacyClippings =
      legacy.clippings && typeof legacy.clippings === 'object' && !Array.isArray(legacy.clippings)
        ? legacy.clippings
        : {};
    const migrated = { clippings: legacyClippings };
    try {
      await writeClippingsDb(migrated);
    } catch (e) {
      // Ignore write errors here; we still return the migrated data
    }
    return migrated;
  }

  try {
    if (fs.existsSync(clippingsDbPath)) {
      const data = fs.readFileSync(clippingsDbPath, 'utf8');
      return normalizeClippingsDb(JSON.parse(data));
    }
  } catch (e) {
    // Fall through to migration/default
  }

  // Migrate legacy clippings from db.json if present
  const legacy = await readDb();
  const legacyClippings =
    legacy.clippings && typeof legacy.clippings === 'object' && !Array.isArray(legacy.clippings)
      ? legacy.clippings
      : {};
  const migrated = { clippings: legacyClippings };
  try {
    await writeClippingsDb(migrated);
  } catch (e) {
    // Ignore write errors here; we still return the migrated data
  }
  return migrated;
}

async function writeClippingsDb(clippingsDb) {
  const payload = {
    clippings:
      clippingsDb && typeof clippingsDb.clippings === 'object' ? clippingsDb.clippings : {},
  };
  if (USE_REDIS_DB) {
    await redisCommand(['SET', REDIS_CLIPPINGS_KEY, JSON.stringify(payload)]);
    return;
  }
  const dir = path.dirname(clippingsDbPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(clippingsDbPath, JSON.stringify(payload, null, 2));
}

function normalizeHistoryDb(parsed) {
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Array.isArray(parsed.events)) {
    return { events: parsed.events };
  }
  if (Array.isArray(parsed)) return { events: parsed };
  return { events: [] };
}

async function readHistoryDb() {
  if (USE_REDIS_DB) {
    try {
      const raw = await redisCommand(['GET', REDIS_HISTORY_KEY]);
      if (!raw) return { events: [] };
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      return normalizeHistoryDb(parsed);
    } catch (e) {
      console.error('[DB] Redis readHistoryDb error: ' + (e && e.message ? e.message : e));
      return { events: [] };
    }
  }
  try {
    if (fs.existsSync(historyDbPath)) {
      const data = fs.readFileSync(historyDbPath, 'utf8');
      return normalizeHistoryDb(JSON.parse(data));
    }
  } catch (e) {
    // ignore
  }
  return { events: [] };
}

async function writeHistoryDb(historyDb) {
  const payload = { events: Array.isArray(historyDb && historyDb.events) ? historyDb.events : [] };
  if (USE_REDIS_DB) {
    await redisCommand(['SET', REDIS_HISTORY_KEY, JSON.stringify(payload)]);
    return;
  }
  const dir = path.dirname(historyDbPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(historyDbPath, JSON.stringify(payload, null, 2));
}

async function appendHistory(event) {
  try {
    const historyDb = await readHistoryDb();
    historyDb.events.push({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
      timestamp: nowTs(),
      ...event,
    });
    // Keep last 2000 events
    if (historyDb.events.length > 2000) {
      historyDb.events = historyDb.events.slice(-2000);
    }
    await writeHistoryDb(historyDb);
  } catch (e) {
    console.error('[DB] appendHistory error: ' + (e && e.message ? e.message : e));
  }
}

function nowTs() {
  return Math.floor(Date.now() / 1000);
}

async function getBookMetaForDocument(document) {
  const db = await readDb();
  // Prefer the most recently updated record for this document hash
  const matches = (db.documents || []).filter((d) => d && d.document === document);
  if (!matches.length) return null;
  matches.sort((a, b) => Number(b.timestamp || 0) - Number(a.timestamp || 0));
  const d = matches[0];
  const meta = (d.metadata && typeof d.metadata === 'object' && !Array.isArray(d.metadata)) ? d.metadata : {};
  const title = d.title || meta.title || null;
  const authors = d.authors || meta.authors || null;
  const filename = d.filename || meta.filename || null;
  if (!title && !authors && !filename) return null;
  return { title, authors, filename };
}

async function sendTelegramMessage(chatId, text) {
  const token = process.env.TOKENBOT || process.env.TELEGRAM_BOT_TOKEN;
  const normalizedChatId = chatId ? String(chatId).replace(/\s+/g, '').trim() : '';
  if (!token || !normalizedChatId) return { skipped: true, reason: 'missing-config' };

  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: normalizedChatId,
        text: String(text).slice(0, 4000),
        disable_web_page_preview: true,
      }),
      signal: controller.signal,
    });
    const body = await res.text().catch(() => '');
    if (!res.ok) {
      console.error('[FLOW] Telegram send failed status=' + res.status + ' body=' + body.slice(0, 300));
      return { ok: false, status: res.status };
    }
    return { ok: true };
  } catch (e) {
    console.error('[FLOW] Telegram send error: ' + (e && e.message ? e.message : e));
    return { ok: false, error: String(e && e.message ? e.message : e) };
  } finally {
    clearTimeout(timeout);
  }
}

async function sendTelegramClipping({ document, book, item, chatId: chatIdOverride }) {
  const token = process.env.TOKENBOT || process.env.TELEGRAM_BOT_TOKEN;
  const rawChatId = chatIdOverride || process.env.userid || process.env.TELEGRAM_CHAT_ID || process.env.TELEGRAM_USER_ID;
  const chatId = rawChatId ? String(rawChatId).replace(/\s+/g, '').trim() : '';
  if (!token || !chatId) return { skipped: true, reason: 'missing-config' };

  const title = (book && (book.title || book.filename)) || document;
  const authors = book && book.authors ? ` (${book.authors})` : '';
  const page = Number(item.start_page || item.end_page || 0);
  const totalPages = Number(item.pages || 0);
  const pageLine = page > 0
    ? `- Your Highlight on Page ${page}${totalPages > 0 ? ` | ${totalPages}` : ''}`
    : '- Your Highlight';
  const chapterLine = item.chapter ? `Capítulo: ${item.chapter}` : '';
  const text = (item.text || '').trim();
  const message = [ `${title}${authors}`, pageLine, chapterLine, '', text ].filter((line, idx, arr) => !(line === '' && arr[idx - 1] === '')).join('\n');

  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: message.slice(0, 4000),
        disable_web_page_preview: true,
      }),
      signal: controller.signal,
    });
    const body = await res.text().catch(() => '');
    if (!res.ok) {
      console.error('[FLOW] Telegram send failed status=' + res.status + ' body=' + body.slice(0, 300));
      return { ok: false, status: res.status };
    }
    console.error('[FLOW] Telegram clipping sent document=' + document + ' id=' + item.id);
    return { ok: true };
  } catch (e) {
    console.error('[FLOW] Telegram send error: ' + (e && e.message ? e.message : e));
    return { ok: false, error: String(e && e.message ? e.message : e) };
  } finally {
    clearTimeout(timeout);
  }
}

function getAuth(req) {
  // KOReader sends credentials in headers
  const username = req.headers['x-auth-user'];
  const key = req.headers['x-auth-key']; // md5(password) from KOReader
  return { username, key };
}

function getTelegramUserId(req) {
  const raw =
    req.headers['tg'] ||
    req.headers['x-tg'] ||
    req.headers['x-telegram-user-id'] ||
    (req.query && (req.query.tg || req.query.telegram_id || req.query.telegramId));
  if (raw === undefined || raw === null) return '';
  return String(raw).replace(/\s+/g, '').trim();
}

function isOpenRegistrations() {
  const v = process.env.OPEN_REGISTRATIONS;
  if (v === undefined) return true;
  return String(v).toLowerCase() === 'true';
}

function findUser(db, username) {
  return db.users.find((u) => u.username === username);
}

function findUserByTg(db, tg) {
  const id = String(tg || '').replace(/\s+/g, '').trim();
  if (!id) return null;
  return db.users.find((u) => String(u.tg || '') === id) || null;
}

function md5Hex(value) {
  return crypto.createHash('md5').update(String(value), 'utf8').digest('hex');
}

async function authenticate(req, { autoCreate = true } = {}) {
  const { username, key } = getAuth(req);
  const tg = getTelegramUserId(req);
  if (!username || !key || !tg) return { error: !tg ? 'missing_tg' : 'missing_auth' };

  const db = await readDb();
  let user = db.users.find((u) => u.username === username && u.password === key);

  if (!user && autoCreate) {
    const existing = findUser(db, username);
    if (!existing) {
      // Auto-create user on first valid-looking request (convenience/personal server).
      user = { username, password: key, tg };
      db.users.push(user);
      await writeDb(db);
      console.error(`[FLOW] Auto-created user: ${username} tg=${tg}`);
    } else {
      // Allow first sync to complete a bot-created account (same tg, password not set yet)
      if ((!existing.password || String(existing.password) === '') && String(existing.tg || '') === String(tg)) {
        existing.password = key;
        existing.tg = tg;
        user = existing;
        await writeDb(db);
        console.error(`[FLOW] Bound password on first sync for user: ${username} tg=${tg}`);
      } else {
        // Username exists but key doesn't match
        return { error: 'invalid_credentials' };
      }
    }
  }

  if (!user) return { error: 'unauthorized' };

  // Associate/bind Telegram user id
  if (user.tg && String(user.tg) !== String(tg)) {
    return { error: 'tg_mismatch' };
  }
  if (!user.tg) {
    user.tg = tg;
    const idx = db.users.findIndex((u) => u.username === user.username);
    if (idx >= 0) db.users[idx] = user;
    else db.users.push(user);
    await writeDb(db);
    console.error(`[FLOW] Bound tg on first sync for user: ${username} tg=${tg}`);
  }

  return { db, user, username, key, tg };
}

// ==========================================
// Health
// ==========================================
app.get('/', (req, res) => {
  const html = `<!doctype html>
<html lang="es">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>KOReaderSync</title>
  <style>
    body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-width:900px;margin:40px auto;padding:0 16px;line-height:1.4;color:#1f2937}
    .card{border:1px solid #e5e7eb;border-radius:12px;padding:16px;margin:16px 0}
    code{background:#f3f4f6;padding:2px 6px;border-radius:6px}
    a{color:#2563eb;text-decoration:none} a:hover{text-decoration:underline}
    ul{margin:8px 0 0 20px}
    .muted{color:#6b7280}
  </style>
</head>
<body>
  <h1>KOReaderSync</h1>
  <p class="muted">Servidor de sincronización KOReader/CrossPoint. Estado: <strong>OK</strong> · Versión: <strong>${APP_VERSION}</strong></p>

  <div class="card">
    <h2>Configurar sync</h2>
    <ul>
      <li><strong>URL:</strong> <code>https://ko-reader-sync.vercel.app</code></li>
      <li><strong>User:</strong> tu usuario</li>
      <li><strong>Password:</strong> tu contraseña</li>
      <li><strong>TG:</strong> tu ID de Telegram (header <code>tg</code> o query <code>?tg=</code>)</li>
    </ul>
    <p class="muted">El <code>tg</code> es obligatorio. Sin <code>tg</code> no hay sync. Ejemplo: <code>https://ko-reader-sync.vercel.app?tg=123456</code></p>
  </div>

  <div class="card">
    <h2>Telegram</h2>
    <p>Bot: <a href="https://t.me/clippingsendbot" target="_blank" rel="noopener noreferrer">@clippingsendbot</a></p>
    <ol>
      <li>Abre el bot y envía <code>/start</code> para autorizarlo.</li>
      <li>Obtén tu ID de Telegram con <code>/start</code> o <code>/id</code>.</li>
      <li>Configura tu usuario con <code>/user &lt;nombre&gt;</code>.</li>
      <li>Configura tu contraseña con <code>/password &lt;clave&gt;</code>.</li>
      <li>Usa ese ID en el header <code>tg</code> al sincronizar.</li>
    </ol>
    <p class="muted">Comandos: <code>/start</code>, <code>/id</code>, <code>/user</code>, <code>/user &lt;nombre&gt;</code>, <code>/password &lt;clave&gt;</code>. El <code>tg</code> asocia tu usuario y permite enviar tus clippings por Telegram.</p>
  </div>

  <div class="card">
    <h2>Estado</h2>
    <ul>
      <li><a href="/healthstatus">/healthstatus</a> <span class="muted">(health)</span></li>
    </ul>
  </div>

  <div class="card">
    <h2>Sync KOReader</h2>
    <ul>
      <li><code>POST /users/create</code></li>
      <li><code>GET /users/auth</code></li>
      <li><code>PUT /syncs/progress</code></li>
      <li><code>GET /syncs/progress/:document</code></li>
    </ul>
  </div>

  <div class="card">
    <h2>Clippings</h2>
    <ul>
      <li><code>GET /api/v1/clippings</code></li>
      <li><code>GET /api/v1/clippings/:document</code></li>
      <li><code>PUT /api/v1/clippings/:document</code></li>
    </ul>
  </div>

  <p class="muted">Código fuente: <a href="https://github.com/jsavargas/KOReaderSync" target="_blank" rel="noopener noreferrer">github.com/jsavargas/KOReaderSync</a></p>
</body>
</html>`;
  res.status(200).type('html').send(html);
});

app.get('/healthstatus', (req, res) => {
  res.status(200).json({ message: 'healthy', version: APP_VERSION });
});

app.get('/healthcheck', (req, res) => {
  res.status(200).json({ state: 'OK' });
});

// Debug: view DB (db.json only)
app.get('/api/db', async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const db = await readDb();
    res.status(200).json({
      users: Array.isArray(db.users) ? db.users : [],
      documents: Array.isArray(db.documents) ? db.documents : [],
    });
  } catch (e) {
    console.error('[DB] /api/db error:', e);
    res.status(500).json({ error: 'db_error' });
  }
});

async function clippingsDbResponse() {
  const clippingsDb = await readClippingsDb();
  const clippings = clippingsDb.clippings || {};
  const enriched = {};
  const summary = [];
  for (const [document, bucket] of Object.entries(clippings)) {
    const book = (await getBookMetaForDocument(document)) || (bucket && bucket.book) || null;
    enriched[document] = { ...(bucket || {}), book };
    summary.push({
      document,
      book,
      itemCount: Array.isArray(bucket && bucket.items) ? bucket.items.length : 0,
      nextRev: (bucket && bucket.nextRev) || null,
    });
  }
  return {
    path: USE_REDIS_DB ? REDIS_CLIPPINGS_KEY : clippingsDbPath,
    storage: USE_REDIS_DB ? 'redis' : 'file',
    summary,
    clippings: enriched,
  };
}

// Debug: view clippings DB only
app.get('/api/clipping', async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    res.status(200).json(await clippingsDbResponse());
  } catch (e) {
    console.error('[DB] /api/clipping error:', e);
    res.status(500).json({ error: 'db_error' });
  }
});

// Alias
app.get('/api/db/clippings', async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    res.status(200).json(await clippingsDbResponse());
  } catch (e) {
    console.error('[DB] /api/db/clippings error:', e);
    res.status(500).json({ error: 'db_error' });
  }
});

// Debug: view history DB
app.get('/api/history', async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const historyDb = await readHistoryDb();
    const events = Array.isArray(historyDb.events) ? historyDb.events : [];
    const limitRaw = parseInt(req.query.limit, 10);
    const limit = !Number.isNaN(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 1000) : events.length;
    const items = events.slice(-limit).reverse();
    res.status(200).json({
      path: USE_REDIS_DB ? REDIS_HISTORY_KEY : historyDbPath,
      storage: USE_REDIS_DB ? 'redis' : 'file',
      count: events.length,
      items,
    });
  } catch (e) {
    console.error('[DB] /api/history error:', e);
    res.status(500).json({ error: 'db_error' });
  }
});

// Debug: delete all clippings
app.delete('/api/db/clippings', async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const empty = { clippings: {} };
    await writeClippingsDb(empty);
    res.status(200).json({ ok: true, path: USE_REDIS_DB ? REDIS_CLIPPINGS_KEY : clippingsDbPath, clippings: {} });
  } catch (e) {
    console.error('[DB] DELETE /api/db/clippings error:', e);
    res.status(500).json({ error: 'db_error' });
  }
});

// Debug: delete clippings for a specific document
app.delete('/api/db/clippings/:document', async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const document = req.params.document;
    const clippingsDb = await readClippingsDb();
    if (!clippingsDb.clippings || typeof clippingsDb.clippings !== 'object') {
      clippingsDb.clippings = {};
    }
    const existed = Boolean(clippingsDb.clippings[document]);
    delete clippingsDb.clippings[document];
    await writeClippingsDb(clippingsDb);
    res.status(200).json({ ok: true, document, existed, path: USE_REDIS_DB ? REDIS_CLIPPINGS_KEY : clippingsDbPath });
  } catch (e) {
    console.error('[DB] DELETE /api/db/clippings/:document error:', e);
    res.status(500).json({ error: 'db_error' });
  }
});

// ==========================================
// KOReader Sync: Users
// ==========================================
app.post('/users/create', async (req, res) => {
  try {
    const { username, password } = req.body || {};
    const tg = getTelegramUserId(req);

    if (!username || !password) {
      return res.status(400).json({ code: 2003, message: 'Invalid request' });
    }
    if (!tg) {
      return res.status(400).json({ code: 2006, message: 'Telegram user id required (tg header).' });
    }

    const db = await readDb();
    const existing = findUser(db, username);

    if (existing) {
      // KOReader expects 402 when user already exists
      return res.status(402).json({ code: 2002, message: 'Username is already registered.' });
    }

    if (!isOpenRegistrations()) {
      return res.status(402).json({ code: 2005, message: 'User registration is disabled.' });
    }

    db.users.push({ username, password, tg });
    await writeDb(db);

    console.error(`[FLOW] User created: ${username} tg=${tg}`);
    return res.status(201).json({ username });
  } catch (e) {
    console.error('[DB] /users/create error:', e);
    return res.status(500).json({ error: 'db_error' });
  }
});

function requireAdmin(req, res) {
  const adminKey = process.env.ADMIN_KEY;
  if (!adminKey) {
    res.status(404).json({ error: 'not_found' });
    return false;
  }
  const provided = req.headers['x-admin-key'] || req.query.key || '';
  if (String(provided) !== String(adminKey)) {
    res.status(401).json({ error: 'unauthorized' });
    return false;
  }
  return true;
}

function authErrorResponse(res, auth) {
  const err = auth && auth.error;
  if (err === 'missing_tg') return res.status(400).json({ code: 2006, message: 'Telegram user id required (tg header).' });
  if (err === 'tg_mismatch') return res.status(403).json({ code: 2007, message: 'Telegram user id does not match this user.' });
  if (err === 'invalid_credentials') return res.status(401).json({ code: 2001, message: 'Unauthorized' });
  return res.status(401).json({ code: 2001, message: 'Unauthorized' });
}

app.get('/users/auth', async (req, res) => {
  try {
    const auth = await authenticate(req, { autoCreate: true });
    if (!auth || auth.error) {
      return authErrorResponse(res, auth);
    }
    return res.status(200).json({ authorized: 'OK' });
  } catch (e) {
    console.error('[DB] /users/auth error:', e);
    return res.status(500).json({ error: 'db_error' });
  }
});

// ==========================================
// KOReader Sync: Progress
// ==========================================
app.put('/syncs/progress', async (req, res) => {
  try {
    const auth = await authenticate(req, { autoCreate: true });
    if (!auth || auth.error) {
      return authErrorResponse(res, auth);
    }

    const body = req.body || {};
    const { document, progress, percentage, device, device_id, ...extra } = body;
    if (!document) {
      return res.status(403).json({ code: 2004, message: "Field 'document' not provided." });
    }

    console.error('[FLOW] Progress body=' + JSON.stringify(body).slice(0, 1000));

    const db = auth.db;
    const timestamp = nowTs();

    // Preserve extra metadata sent by clients (e.g. CrossPoint title/author/etc.)
    const metadata = {};
    for (const [k, v] of Object.entries(extra)) {
      if (v === undefined) continue;
      if (v === null || ['string', 'number', 'boolean'].includes(typeof v)) {
        metadata[k] = v;
      } else if (typeof v === 'object') {
        // Keep nested metadata objects (e.g. CrossPoint sends metadata: {filename,title,authors})
        try {
          JSON.stringify(v);
          metadata[k] = v;
        } catch (e) {
          // skip non-serializable values
        }
      }
    }

    const record = {
      username: auth.username,
      document,
      progress: typeof progress === 'string' ? progress : (progress != null ? String(progress) : ''),
      percentage: typeof percentage === 'number' ? percentage : parseFloat(percentage),
      device: typeof device === 'string' ? device : (device != null ? String(device) : ''),
      device_id: typeof device_id === 'string' ? device_id : (device_id != null ? String(device_id) : ''),
      timestamp,
      ...metadata,
    };

    // Keep record even if some optional fields are missing; KOReader normally sends them.
    if (Number.isNaN(record.percentage)) record.percentage = 0;

    const idx = db.documents.findIndex(
      (d) => d.username === auth.username && d.document === document
    );

    if (idx >= 0) {
      db.documents[idx] = { ...db.documents[idx], ...record };
    } else {
      db.documents.push(record);
    }

    await writeDb(db);
    await appendHistory({
      type: 'progress',
      username: auth.username,
      tg: auth.tg,
      document,
      percentage: record.percentage,
      progress: record.progress,
      device: record.device,
      device_id: record.device_id,
      metadata: record.metadata || (record.title || record.authors || record.filename ? { title: record.title, authors: record.authors, filename: record.filename } : undefined),
    });
    console.error(`[FLOW] Progress updated for ${auth.username} doc=${document} pct=${record.percentage}` + (record.title ? ` title=${record.title}` : ''));
    return res.status(200).json({ document, timestamp });
  } catch (e) {
    console.error('[DB] PUT /syncs/progress error:', e);
    return res.status(500).json({ error: 'db_error' });
  }
});

app.get('/syncs/progress/:document', async (req, res) => {
  try {
    const auth = await authenticate(req, { autoCreate: true });
    if (!auth || auth.error) {
      return authErrorResponse(res, auth);
    }

    let document = req.params.document || '';
    try { document = decodeURIComponent(document); } catch (e) { /* keep raw */ }

    const db = auth.db;
    const record = db.documents.find(
      (d) => d.username === auth.username && d.document === document
    );

    // Official KOReader sync server returns 200 with {} when no progress exists.
    if (!record) {
      return res.status(200).json({});
    }

    const response = { document: record.document };
    if (record.percentage !== undefined && record.percentage !== null && record.percentage !== '') {
      response.percentage = Number(record.percentage);
    }
    if (record.progress !== undefined && record.progress !== null && record.progress !== '') {
      response.progress = String(record.progress);
    }
    if (record.device !== undefined && record.device !== null && record.device !== '') {
      response.device = String(record.device);
    }
    if (record.device_id !== undefined && record.device_id !== null && record.device_id !== '') {
      response.device_id = String(record.device_id);
    }
    if (record.timestamp !== undefined && record.timestamp !== null && record.timestamp !== '') {
      response.timestamp = Number(record.timestamp);
    }

    // Include extra metadata fields saved from clients (e.g. title, author)
    for (const [k, v] of Object.entries(record)) {
      if (['username', 'document', 'percentage', 'progress', 'device', 'device_id', 'timestamp'].includes(k)) continue;
      if (v !== undefined) response[k] = v;
    }

    return res.status(200).json(response);
  } catch (e) {
    console.error('[DB] GET /syncs/progress/:document error:', e);
    return res.status(500).json({ error: 'db_error' });
  }
});

// ==========================================
// Clippings API (CrossPoint / extras)
// ==========================================

// List clippings/progress records
app.get('/api/v1/clippings', async (req, res) => {
  try {
    console.error('[FLOW] GET /api/v1/clippings');
    console.error('[FLOW] Query:', JSON.stringify(req.query));
    const { since, limit, format } = req.query;
    const db = await readDb();
    let clippings = db.documents || [];

    if (since) {
      console.error('[FLOW] Filtering by since=' + since);
      clippings = clippings.filter((d) => d.timestamp > parseInt(since, 10));
    }

    if (limit) {
      console.error('[FLOW] Limiting to limit=' + limit);
      clippings = clippings.slice(0, parseInt(limit, 10));
    }

    if (format === 'reader') {
      const result = clippings.map((d) => ({
        document: d.document,
        progress: d.progress,
        percentage: d.percentage,
        device: d.device,
        timestamp: d.timestamp,
      }));
      return res.json({ items: result });
    }

    return res.json({ items: clippings });
  } catch (e) {
    console.error('[DB] GET /api/v1/clippings error:', e);
    return res.status(500).json({ error: 'db_error' });
  }
});

// Get a specific clipping by document ID
// CrossPoint 2.0 probe: firmware checks for sync_version: 2
// Get clippings for a specific document (CrossPoint clippings sync)
// Spec: GET /api/v1/clippings/:document?cursor=&limit=&format=reader
// Response must include: sync_version:2, cursor, until, more, items[].revision
app.get('/api/v1/clippings/:document', async (req, res) => {
  try {
  const auth = await authenticate(req, { autoCreate: true });
  if (!auth || auth.error) {
    return authErrorResponse(res, auth);
  }
  const document = req.params.document;
  console.error('[FLOW] CLIPPINGS GET START');
  console.error('[FLOW] document=' + document);
  console.error('[FLOW] headers.x-auth-user=' + req.headers['x-auth-user']);
  console.error('[FLOW] headers.x-auth-key=' + req.headers['x-auth-key']);
  console.error('[FLOW] query=' + JSON.stringify(req.query));

  const clippingsDb = await readClippingsDb();
  const bucket = clippingsDb.clippings && clippingsDb.clippings[document] ? clippingsDb.clippings[document] : null;

  const cursorRaw = req.query.cursor;
  const cursor = cursorRaw !== undefined ? parseInt(cursorRaw, 10) : 0;
  const safeCursor = Number.isNaN(cursor) || cursor < 0 ? 0 : cursor;
  const revisionMode = cursorRaw !== undefined;

  const limitRaw = parseInt(req.query.limit, 10);
  const limit = !Number.isNaN(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 100) : 50;

  const sinceRaw = parseInt(req.query.since, 10);
  const since = !Number.isNaN(sinceRaw) && sinceRaw >= 0 ? sinceRaw : 0;

  let rows = bucket && Array.isArray(bucket.items) ? [...bucket.items] : [];

  // Filter by cursor (revision mode) or since (timestamp mode)
  if (revisionMode) {
    rows = rows.filter((it) => (Number(it.rev || 0) > safeCursor));
    rows.sort((a, b) => (Number(a.rev || 0) - Number(b.rev || 0)) || String(a.id).localeCompare(String(b.id)));
  } else {
    rows = rows.filter((it) => (Number(it.updated_at || it.created_at || 0) > since));
    rows.sort((a, b) => (Number(a.updated_at || a.created_at || 0) - Number(b.updated_at || b.created_at || 0)) || String(a.id).localeCompare(String(b.id)));
  }

  const more = rows.length > limit;
  const itemsPage = more ? rows.slice(0, limit) : rows;

  const until = more
    ? Number(itemsPage[itemsPage.length - 1].updated_at || itemsPage[itemsPage.length - 1].created_at || 0)
    : Math.max(since, ...itemsPage.map((it) => Number(it.updated_at || it.created_at || 0)), 0);

  const nextCursor = itemsPage.length ? Number(itemsPage[itemsPage.length - 1].rev || 0) : safeCursor;
  const readerFormat = String(req.query.format || '') === 'reader';

  const items = itemsPage.map((r) => {
    const item = {
      id: r.id,
      revision: Number(r.rev || 0),
      spine: Number(r.spine || 0),
      start_page: Number(r.start_page || 0),
      end_page: Number(r.end_page || 0),
      pages: Number(r.pages || 0),
      start_word: Number(r.start_word || 0),
      end_word: Number(r.end_word || 0),
      words: Number(r.words || 0),
      para: r.para == null ? null : Number(r.para),
      chapter: r.chapter || '',
      text: r.text || '',
      created_at: Number(r.created_at || 0),
      deleted: r.deleted ? 1 : 0,
      updated_at: Number(r.updated_at || r.created_at || 0),
      layout_signature: Number(r.layout_signature || 0),
      start_offset: r.start_offset == null ? null : Number(r.start_offset),
      end_offset: r.end_offset == null ? null : Number(r.end_offset),
    };
    if (!readerFormat) {
      item.note = r.note ?? null;
      item.color = r.color ?? null;
      item.source_order = r.source_order ?? null;
    }
    return item;
  });

  const book = (await getBookMetaForDocument(document)) || (bucket && bucket.book) || null;
  const response = {
    document,
    sync_version: 2,
    cursor: nextCursor,
    until,
    more,
    book,
    items,
  };

  console.error('[FLOW] CLIPPINGS GET returning sync_version:2 items=' + items.length + ' cursor=' + nextCursor + ' until=' + until + ' more=' + more);
  console.error('[FLOW] RESPONSE BODY: ' + JSON.stringify(response));
  return res.json(response);
  } catch (e) {
    console.error('[DB] GET /api/v1/clippings/:document error:', e);
    return res.status(500).json({ error: 'db_error' });
  }
});

app.put('/api/v1/clippings/:document', async (req, res) => {
  const auth = await authenticate(req, { autoCreate: true });
  if (!auth || auth.error) {
    return authErrorResponse(res, auth);
  }
  const document = req.params.document;
  const incoming = req.body && Array.isArray(req.body.items) ? req.body.items : [];

  console.error('[FLOW] PUT /api/v1/clippings/' + document + ' items=' + incoming.length);
  console.error('[FLOW] headers=' + JSON.stringify(req.headers));
  console.error('[FLOW] body.summary=' + (req.body ? JSON.stringify(req.body).substring(0, 200) : 'none'));

  if (incoming.length > 50) {
    return res.status(400).json({ error: 'max 50 items per batch' });
  }

  const clippingsDb = await readClippingsDb();
  if (!clippingsDb.clippings || typeof clippingsDb.clippings !== 'object') clippingsDb.clippings = {};
  if (!clippingsDb.clippings[document]) clippingsDb.clippings[document] = { nextRev: 1, items: [] };

  const bucket = clippingsDb.clippings[document];
  const book = await getBookMetaForDocument(document);
  if (book) bucket.book = book;
  const ts = nowTs();
  const results = [];
  const notifyItems = [];

  for (const item of incoming) {
    if (!item || !item.id) continue;

    const idx = bucket.items.findIndex((it) => it.id === item.id);
    const existing = idx >= 0 ? bucket.items[idx] : null;

    // ignoreDuplicates: a retry must not resurrect a tombstone
    if (existing && existing.deleted && !item.deleted) {
      results.push({ id: item.id, accepted: true });
      continue;
    }

    const merged = {
      id: item.id,
      rev: bucket.nextRev++,
      spine: item.spine ?? existing?.spine ?? 1,
      start_page: item.start_page ?? existing?.start_page ?? 1,
      end_page: item.end_page ?? existing?.end_page ?? 1,
      pages: item.pages ?? existing?.pages ?? 1,
      start_word: item.start_word ?? existing?.start_word ?? 0,
      end_word: item.end_word ?? existing?.end_word ?? 0,
      words: item.words ?? existing?.words ?? 0,
      para: item.para ?? existing?.para ?? 0,
      chapter: item.chapter ?? existing?.chapter ?? '',
      text: item.text ?? existing?.text ?? '',
      created_at: existing?.created_at ?? (item.created_at ?? ts),
      updated_at: ts,
      deleted: item.deleted ? 1 : 0,
    };

    if (idx >= 0) bucket.items[idx] = merged;
    else bucket.items.push(merged);

    if (!merged.deleted && !existing) {
      notifyItems.push(merged);
    }

    results.push({ id: item.id, accepted: true });
  }

  await writeClippingsDb(clippingsDb);
  console.error('[FLOW] Saved. document=' + document + ' total_items=' + bucket.items.length + ' file=' + (USE_REDIS_DB ? REDIS_CLIPPINGS_KEY : clippingsDbPath));

  for (const item of notifyItems) {
    await appendHistory({
      type: 'clipping',
      username: auth.username,
      tg: auth.tg,
      document,
      book: bucket.book || book || null,
      clippingId: item.id,
      chapter: item.chapter || '',
      text: item.text || '',
    });
  }

  const telegramChatId = getTelegramUserId(req);
  for (const item of notifyItems) {
    await sendTelegramClipping({ document, book: bucket.book || book || null, item, chatId: telegramChatId });
  }

  return res.json({ until: ts, accepted: results.length });
});

// ==========================================
// Telegram Bot Webhook
// ==========================================
app.post('/api/telegram/webhook', async (req, res) => {
  try {
    const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
    if (secret) {
      const got = req.headers['x-telegram-bot-api-secret-token'];
      if (String(got || '') !== String(secret)) {
        return res.status(401).json({ error: 'unauthorized' });
      }
    }

    const update = req.body || {};
    const message = update.message || update.edited_message || null;
    const text = message && typeof message.text === 'string' ? message.text.trim() : '';
    const chatId = message && message.chat && message.chat.id;

    if (!chatId || !text) {
      return res.status(200).json({ ok: true, ignored: true });
    }

    const parts = text.split(/\s+/);
    const command = (parts[0] || '').toLowerCase();
    const arg = parts.slice(1).join(' ').trim();

    if (command === '/start') {
      const reply = [
        'Bienvenido a KOReaderSync 👋',
        '',
        `Tu ID de Telegram es: ${chatId}`,
        '',
        'Para usar el sync necesitas:',
        '- URL: https://ko-reader-sync.vercel.app',
        '- User: tu usuario',
        '- Password: tu contraseña',
        '- TG: tu ID de Telegram (puede ser header tg o link con ?tg=)',
        '',
        'Link listo: https://ko-reader-sync.vercel.app?tg=' + chatId,
        '',
        'Comandos:',
        '/id - mostrar tu ID',
        '/user - ver tu usuario',
        '/user <nombre> - definir/cambiar tu usuario (si está disponible)',
        '/password <clave> - definir/cambiar tu contraseña',
        '/help - ver ayuda',
      ].join('\n');
      await sendTelegramMessage(chatId, reply);
      return res.status(200).json({ ok: true });
    }

    if (command === '/help') {
      const reply = [
        'Ayuda KOReaderSync',
        '',
        `Tu ID de Telegram es: ${chatId}`,
        '',
        'Comandos:',
        '/id - mostrar tu ID',
        '/user - ver tu usuario',
        '/user <nombre> - definir/cambiar tu usuario (si está disponible)',
        '/password <clave> - definir/cambiar tu contraseña',
        '/help - ver esta ayuda',
        '',
        'Sync:',
        '- URL base: https://ko-reader-sync.vercel.app',
        '- Link listo: https://ko-reader-sync.vercel.app?tg=' + chatId,
        '- User: tu usuario',
        '- Password: tu contraseña',
        '- TG: ' + chatId + ' (puede ser header tg o link con ?tg=)',
      ].join('\n');
      await sendTelegramMessage(chatId, reply);
      return res.status(200).json({ ok: true });
    }

    if (command === '/id') {
      await sendTelegramMessage(chatId, `Tu ID de Telegram es: ${chatId}`);
      return res.status(200).json({ ok: true });
    }

    if (command === '/user') {
      const db = await readDb();
      const tg = String(chatId);
      const me = findUserByTg(db, tg);

      if (!arg) {
        await sendTelegramMessage(chatId, me ? `Tu usuario actual es: ${me.username}` : 'Aún no tienes usuario asociado. Se asociará automáticamente en tu primer sync (enviando user, pass y tg), o puedes definirlo con /user <nombre>.');
        return res.status(200).json({ ok: true });
      }

      const newUsername = arg.replace(/\s+/g, '').trim();
      if (!/^[a-zA-Z0-9._-]{3,32}$/.test(newUsername)) {
        await sendTelegramMessage(chatId, 'Usuario inválido. Usa 3-32 caracteres: letras, números, punto, guion o guion bajo (sin espacios).');
        return res.status(200).json({ ok: true });
      }

      const existing = findUser(db, newUsername);
      if (existing && String(existing.tg || '') !== tg) {
        await sendTelegramMessage(chatId, 'Ese usuario ya está en uso. Elige otro.');
        return res.status(200).json({ ok: true });
      }

      if (me) {
        // Rename current user's username (only own account)
        const oldUsername = me.username;
        if (oldUsername === newUsername) {
          await sendTelegramMessage(chatId, `Tu usuario ya es: ${newUsername}`);
          return res.status(200).json({ ok: true });
        }
        me.username = newUsername;
        me.tg = tg;
        // Update references in documents/history
        for (const doc of db.documents || []) {
          if (doc && doc.username === oldUsername) doc.username = newUsername;
        }
        await writeDb(db);
        try {
          const historyDb = await readHistoryDb();
          let changed = false;
          for (const ev of historyDb.events || []) {
            if (ev && ev.username === oldUsername && String(ev.tg || '') === tg) { ev.username = newUsername; changed = true; }
          }
          if (changed) await writeHistoryDb(historyDb);
        } catch (e) {
          console.error('[DB] history rename update error:', e);
        }
        await sendTelegramMessage(chatId, `Usuario actualizado: ${newUsername}`);
        return res.status(200).json({ ok: true });
      }

      // No user for this tg yet: create it (password must be set next)
      db.users.push({ username: newUsername, tg, password: '' });
      await writeDb(db);
      await sendTelegramMessage(chatId, `Usuario creado/asociado: ${newUsername}\nAhora define tu contraseña con: /password <clave>`);
      return res.status(200).json({ ok: true });
    }

    if (command === '/password') {
      if (!arg) {
        await sendTelegramMessage(chatId, 'Usa: /password <clave>');
        return res.status(200).json({ ok: true });
      }
      const newPassword = text.slice(text.indexOf(' ')).trim();
      if (newPassword.length < 4) {
        await sendTelegramMessage(chatId, 'La contraseña debe tener al menos 4 caracteres.');
        return res.status(200).json({ ok: true });
      }

      const db = await readDb();
      const tg = String(chatId);
      const me = findUserByTg(db, tg);
      if (!me) {
        await sendTelegramMessage(chatId, 'Aún no tienes usuario asociado. Haz tu primer sync (enviando user, pass y tg) o define uno con /user <nombre>.');
        return res.status(200).json({ ok: true });
      }

      // Store as MD5 hash for KOReader compatibility (KOReader sends md5(password) as x-auth-key)
      me.password = md5Hex(newPassword);
      me.tg = tg;
      await writeDb(db);
      await sendTelegramMessage(chatId, 'Contraseña actualizada para tu usuario. Ya puedes usarla en KOReader/CrossPoint sync.');
      return res.status(200).json({ ok: true });
    }

    return res.status(200).json({ ok: true });
  } catch (e) {
    console.error('[FLOW] Telegram webhook error:', e);
    // Return 200 to avoid Telegram retry storms for our own errors
    return res.status(200).json({ ok: false });
  }
});

// ==========================================
// Start server
// ==========================================
let server = null;
if (require.main === module) {
  server = app.listen(port, () => {
    console.log('KOReaderPyLink running on port ' + port + ' version=' + APP_VERSION);
    console.log('Environment: ' + (process.env.NODE_ENV || 'development'));
    console.log('Database: ' + dbPath);
    console.log('Clippings DB: ' + clippingsDbPath);
  });
}

module.exports = app;
module.exports.app = app;
module.exports.server = server;
