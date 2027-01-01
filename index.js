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

const app = express();
const port = process.env.PORT || 8081;
const APP_VERSION = '1.0.7';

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
// Database (simple JSON file)
// ==========================================
const defaultDataDir = process.env.VERCEL ? '/tmp' : './data';
const dbPath = process.env.DATABASE_PATH || path.join(defaultDataDir, 'db.json');
const clippingsDbPath =
  process.env.CLIPPINGS_DB_PATH ||
  path.join(path.dirname(dbPath), 'clipping.db');

function ensureDataDir() {
  for (const p of [dbPath, clippingsDbPath]) {
    const dir = path.dirname(p);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }
}
ensureDataDir();

function readDb() {
  try {
    const data = fs.readFileSync(dbPath, 'utf8');
    const db = JSON.parse(data);
    if (!Array.isArray(db.users)) db.users = [];
    if (!Array.isArray(db.documents)) db.documents = [];
    if (!db.clippings || typeof db.clippings !== 'object') db.clippings = {};
    return db;
  } catch (e) {
    return { users: [], documents: [], clippings: {} };
  }
}

function writeDb(db) {
  const dir = path.dirname(dbPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const toSave = {
    users: Array.isArray(db.users) ? db.users : [],
    documents: Array.isArray(db.documents) ? db.documents : [],
  };
  fs.writeFileSync(dbPath, JSON.stringify(toSave, null, 2));
}

function readClippingsDb() {
  try {
    if (fs.existsSync(clippingsDbPath)) {
      const data = fs.readFileSync(clippingsDbPath, 'utf8');
      const parsed = JSON.parse(data);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.clippings && typeof parsed.clippings === 'object' && !Array.isArray(parsed.clippings)) {
        return parsed;
      }
      // Allow the file to be just the clippings map itself (document -> bucket)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        // If it looks like a legacy array-shaped clippings payload, wrap as empty map
        // (unexpected format) rather than treating array indexes as documents.
        return { clippings: parsed.clippings && typeof parsed.clippings === 'object' && !Array.isArray(parsed.clippings) ? parsed.clippings : {} };
      }
    }
  } catch (e) {
    // Fall through to migration/default
  }

  // Migrate legacy clippings from db.json if present
  const legacy = readDb();
  const legacyClippings =
    legacy.clippings && typeof legacy.clippings === 'object' && !Array.isArray(legacy.clippings)
      ? legacy.clippings
      : {};
  const migrated = { clippings: legacyClippings };
  try {
    writeClippingsDb(migrated);
  } catch (e) {
    // Ignore write errors here; we still return the migrated data
  }
  return migrated;
}

function writeClippingsDb(clippingsDb) {
  const dir = path.dirname(clippingsDbPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const payload = {
    clippings:
      clippingsDb && typeof clippingsDb.clippings === 'object' ? clippingsDb.clippings : {},
  };
  fs.writeFileSync(clippingsDbPath, JSON.stringify(payload, null, 2));
}

function nowTs() {
  return Math.floor(Date.now() / 1000);
}

function getBookMetaForDocument(document) {
  const db = readDb();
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

async function sendTelegramClipping({ document, book, item }) {
  const token = process.env.TOKENBOT || process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.userid || process.env.TELEGRAM_CHAT_ID || process.env.TELEGRAM_USER_ID;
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

function isOpenRegistrations() {
  const v = process.env.OPEN_REGISTRATIONS;
  if (v === undefined) return true;
  return String(v).toLowerCase() === 'true';
}

function findUser(db, username) {
  return db.users.find((u) => u.username === username);
}

function authenticate(req, { autoCreate = true } = {}) {
  const { username, key } = getAuth(req);
  if (!username || !key) return null;

  const db = readDb();
  let user = db.users.find((u) => u.username === username && u.password === key);

  if (!user && autoCreate) {
    const existing = findUser(db, username);
    if (!existing) {
      // Auto-create user on first valid-looking request (convenience/personal server).
      user = { username, password: key };
      db.users.push(user);
      writeDb(db);
      console.error(`[FLOW] Auto-created user: ${username}`);
    } else {
      // Username exists but key doesn't match
      return null;
    }
  }

  return user ? { db, user, username, key } : null;
}

// ==========================================
// Health
// ==========================================
app.get('/', (req, res) => {
  res.status(200).json({ message: 'KOReaderPyLink is running', status: 'ok', version: APP_VERSION });
});

app.get('/healthstatus', (req, res) => {
  res.status(200).json({ message: 'healthy', version: APP_VERSION });
});

app.get('/healthcheck', (req, res) => {
  res.status(200).json({ state: 'OK' });
});

// Debug: view DB (db.json only)
app.get('/api/db', (req, res) => {
  const db = readDb();
  res.status(200).json({
    users: Array.isArray(db.users) ? db.users : [],
    documents: Array.isArray(db.documents) ? db.documents : [],
  });
});

function clippingsDbResponse() {
  const clippingsDb = readClippingsDb();
  const clippings = clippingsDb.clippings || {};
  const enriched = {};
  const summary = Object.entries(clippings).map(([document, bucket]) => {
    const book = getBookMetaForDocument(document) || (bucket && bucket.book) || null;
    enriched[document] = { ...(bucket || {}), book };
    return {
      document,
      book,
      itemCount: Array.isArray(bucket && bucket.items) ? bucket.items.length : 0,
      nextRev: (bucket && bucket.nextRev) || null,
    };
  });
  return {
    path: clippingsDbPath,
    summary,
    clippings: enriched,
  };
}

// Debug: view clippings DB only
app.get('/api/clipping', (req, res) => {
  res.status(200).json(clippingsDbResponse());
});

// Alias
app.get('/api/db/clippings', (req, res) => {
  res.status(200).json(clippingsDbResponse());
});

// Debug: delete all clippings
app.delete('/api/db/clippings', (req, res) => {
  const empty = { clippings: {} };
  writeClippingsDb(empty);
  res.status(200).json({ ok: true, path: clippingsDbPath, clippings: {} });
});

// Debug: delete clippings for a specific document
app.delete('/api/db/clippings/:document', (req, res) => {
  const document = req.params.document;
  const clippingsDb = readClippingsDb();
  if (!clippingsDb.clippings || typeof clippingsDb.clippings !== 'object') {
    clippingsDb.clippings = {};
  }
  const existed = Boolean(clippingsDb.clippings[document]);
  delete clippingsDb.clippings[document];
  writeClippingsDb(clippingsDb);
  res.status(200).json({ ok: true, document, existed, path: clippingsDbPath });
});

// ==========================================
// KOReader Sync: Users
// ==========================================
app.post('/users/create', (req, res) => {
  const { username, password } = req.body || {};

  if (!username || !password) {
    return res.status(400).json({ code: 2003, message: 'Invalid request' });
  }

  const db = readDb();
  const existing = findUser(db, username);

  if (existing) {
    // KOReader expects 402 when user already exists
    return res.status(402).json({ code: 2002, message: 'Username is already registered.' });
  }

  if (!isOpenRegistrations()) {
    return res.status(402).json({ code: 2005, message: 'User registration is disabled.' });
  }

  db.users.push({ username, password });
  writeDb(db);

  console.error(`[FLOW] User created: ${username}`);
  return res.status(201).json({ username });
});

app.get('/users/auth', (req, res) => {
  const auth = authenticate(req, { autoCreate: true });
  if (!auth) {
    return res.status(401).json({ code: 2001, message: 'Unauthorized' });
  }
  return res.status(200).json({ authorized: 'OK' });
});

// ==========================================
// KOReader Sync: Progress
// ==========================================
app.put('/syncs/progress', (req, res) => {
  const auth = authenticate(req, { autoCreate: true });
  if (!auth) {
    return res.status(401).json({ code: 2001, message: 'Unauthorized' });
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

  writeDb(db);
  console.error(`[FLOW] Progress updated for ${auth.username} doc=${document} pct=${record.percentage}` + (record.title ? ` title=${record.title}` : ''));
  return res.status(200).json({ document, timestamp });
});

app.get('/syncs/progress/:document', (req, res) => {
  const auth = authenticate(req, { autoCreate: true });
  if (!auth) {
    return res.status(401).json({ code: 2001, message: 'Unauthorized' });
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
});

// ==========================================
// Clippings API (CrossPoint / extras)
// ==========================================

// List clippings/progress records
app.get('/api/v1/clippings', (req, res) => {
  console.error('[FLOW] GET /api/v1/clippings');
  console.error('[FLOW] Query:', JSON.stringify(req.query));
  const { since, limit, format } = req.query;
  const db = readDb();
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
});

// Get a specific clipping by document ID
// CrossPoint 2.0 probe: firmware checks for sync_version: 2
// Get clippings for a specific document (CrossPoint clippings sync)
// Spec: GET /api/v1/clippings/:document?cursor=&limit=&format=reader
// Response must include: sync_version:2, cursor, until, more, items[].revision
app.get('/api/v1/clippings/:document', (req, res) => {
  const document = req.params.document;
  console.error('[FLOW] CLIPPINGS GET START');
  console.error('[FLOW] document=' + document);
  console.error('[FLOW] headers.x-auth-user=' + req.headers['x-auth-user']);
  console.error('[FLOW] headers.x-auth-key=' + req.headers['x-auth-key']);
  console.error('[FLOW] query=' + JSON.stringify(req.query));

  const clippingsDb = readClippingsDb();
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

  const book = getBookMetaForDocument(document) || (bucket && bucket.book) || null;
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
});

app.put('/api/v1/clippings/:document', async (req, res) => {
  const document = req.params.document;
  const incoming = req.body && Array.isArray(req.body.items) ? req.body.items : [];

  console.error('[FLOW] PUT /api/v1/clippings/' + document + ' items=' + incoming.length);
  console.error('[FLOW] headers=' + JSON.stringify(req.headers));
  console.error('[FLOW] body.summary=' + (req.body ? JSON.stringify(req.body).substring(0, 200) : 'none'));

  if (incoming.length > 50) {
    return res.status(400).json({ error: 'max 50 items per batch' });
  }

  const clippingsDb = readClippingsDb();
  if (!clippingsDb.clippings || typeof clippingsDb.clippings !== 'object') clippingsDb.clippings = {};
  if (!clippingsDb.clippings[document]) clippingsDb.clippings[document] = { nextRev: 1, items: [] };

  const bucket = clippingsDb.clippings[document];
  const book = getBookMetaForDocument(document);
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

  writeClippingsDb(clippingsDb);
  console.error('[FLOW] Saved. document=' + document + ' total_items=' + bucket.items.length + ' file=' + clippingsDbPath);

  for (const item of notifyItems) {
    await sendTelegramClipping({ document, book: bucket.book || book || null, item });
  }

  return res.json({ until: ts, accepted: results.length });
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
