// flags-server — feature flags and Discord config per BaseForge installation.
// Zero dependencies: Node >= 20. Data is kept in a JSON file (DATA_DIR/installations.json).
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'installations.json');

// Shared HMAC secret: must equal FLAGS_SIGNING_SECRET on every platform installation
const SIGNING_SECRET = (process.env.FLAGS_SIGNING_SECRET || process.env.FLAGS_HMAC_SECRET || process.env.FLAGS_SHARED_SECRET || '').trim();
// Admin token: used by the /admin page, scripts and the Discord bot (Authorization: Bearer ...)
const ADMIN_TOKEN = (process.env.ADMIN_TOKEN || process.env.BOT_ADMIN_TOKEN || process.env.FLAGS_API_TOKEN || '').trim();
// Paid add-ons are switched on by you, not by the customer's admin panel
const ALLOW_PLATFORM_FLAG_WRITES = String(process.env.ALLOW_PLATFORM_FLAG_WRITES || 'false').toLowerCase() === 'true';
// Fallback platform URL for installations without platform_url
const DEFAULT_PLATFORM_URL = (process.env.PLATFORM_URL || '').replace(/\/+$/, '');

const FLAG_KEYS = ['addons', 'email_templates', 'discord_integration', 'tutorials', 'announcements'];
const DEFAULT_FLAGS = { addons: true, email_templates: false, discord_integration: false, tutorials: false, announcements: false };
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

// ---------------------------------------------------------------- storage

let db = { installations: {} };

function load() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(DATA_FILE)) return save();
  try {
    const parsed = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    db = parsed && parsed.installations ? parsed : { installations: {} };
  } catch (e) {
    console.error('[flags] cannot read data file, refusing to start to avoid overwriting it:', e.message);
    process.exit(1);
  }
}

function save() {
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DATA_FILE); // atomic on the same filesystem
}

function normSlug(s) {
  const v = String(s || '').trim().toLowerCase();
  return SLUG_RE.test(v) ? v : null;
}

function toBool(v) {
  if (typeof v === 'boolean') return v;
  return ['1', 'true', 'yes', 'on'].includes(String(v).trim().toLowerCase());
}

function pickFlags(obj) {
  const out = {};
  if (!obj || typeof obj !== 'object') return out;
  for (const k of FLAG_KEYS) if (k in obj) out[k] = toBool(obj[k]);
  return out;
}

function pickDiscord(obj) {
  const out = {};
  if (!obj || typeof obj !== 'object') return out;
  const guild = obj.guild_id ?? obj.guildId;
  const channels = obj.channels ?? obj.channelIds;
  if (guild !== undefined) out.guild_id = String(guild || '');
  if (channels !== undefined) out.channels = (Array.isArray(channels) ? channels : []).map(String).filter(Boolean);
  return out;
}

function getInst(slug) {
  return db.installations[slug] || null;
}

function upsert(slug, patch) {
  const prev = db.installations[slug] || {
    slug, name: slug, platform_url: '', flags: { ...DEFAULT_FLAGS }, discord: { guild_id: '', channels: [] },
    createdAt: new Date().toISOString(),
  };
  const next = {
    ...prev,
    ...(patch.name !== undefined ? { name: String(patch.name) } : {}),
    ...(patch.platform_url !== undefined ? { platform_url: String(patch.platform_url || '').replace(/\/+$/, '') } : {}),
    flags: { ...prev.flags, ...(patch.flags || {}) },
    discord: { ...prev.discord, ...(patch.discord || {}) },
    updatedAt: new Date().toISOString(),
  };
  db.installations[slug] = next;
  save();
  return next;
}

// ---------------------------------------------------------------- auth

function hmac(raw) {
  return crypto.createHmac('sha256', SIGNING_SECRET).update(raw, 'utf8').digest('hex');
}

function safeEqual(a, b) {
  const A = Buffer.from(String(a)), B = Buffer.from(String(b));
  return A.length === B.length && crypto.timingSafeEqual(A, B);
}

function isSigned(req, raw) {
  if (!SIGNING_SECRET) return false;
  const sig = String(req.headers['x-signature'] || '').trim().toLowerCase().replace(/^sha256=/, '');
  return !!sig && safeEqual(sig, hmac(raw));
}

function isAdmin(req) {
  if (!ADMIN_TOKEN) return false;
  const got = String(req.headers['authorization'] || '').replace(/^Bearer\s+/i, '').trim();
  return !!got && safeEqual(got, ADMIN_TOKEN);
}

// ---------------------------------------------------------------- notify platform

async function notifyPlatform(inst) {
  const base = (inst.platform_url || DEFAULT_PLATFORM_URL || '').replace(/\/+$/, '');
  if (!base || !SIGNING_SECRET) return { ok: false, reason: 'missing platform_url or FLAGS_SIGNING_SECRET' };
  const body = JSON.stringify({ slug: inst.slug });
  try {
    const res = await fetch(`${base}/api/flags/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-Signature': hmac(body) },
      body,
      signal: AbortSignal.timeout(8000),
    });
    const ok = res.ok;
    if (!ok) console.warn('[flags] refresh', inst.slug, res.status, (await res.text()).slice(0, 200));
    return { ok, status: res.status };
  } catch (e) {
    console.warn('[flags] refresh error', inst.slug, e.message);
    return { ok: false, reason: e.message };
  }
}

// ---------------------------------------------------------------- http helpers

function send(res, status, data, headers = {}) {
  const body = typeof data === 'string' ? data : JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': typeof data === 'string' ? 'text/html; charset=utf-8' : 'application/json',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > 1e6) { reject(new Error('too_large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function parseJson(raw) {
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { return null; }
}

function flagsView(inst) {
  return { slug: inst.slug, features: inst.flags, flags: inst.flags, updatedAt: inst.updatedAt };
}

function discordView(inst) {
  const d = inst.discord || { guild_id: '', channels: [] };
  return {
    data: { guild_id: d.guild_id || '', channels: d.channels || [] },          // format read by the platform
    discord: { guildId: d.guild_id || '', channelIds: d.channels || [] },      // legacy format
    updatedAt: inst.updatedAt,
  };
}

const ADMIN_HTML = fs.readFileSync(path.join(__dirname, 'public', 'admin.html'), 'utf8');

// ---------------------------------------------------------------- router

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname.replace(/\/+$/, '') || '/';
  const m = req.method;

  if (m === 'OPTIONS') return send(res, 204, '');
  if (p === '/' || p === '/health' || p === '/api/hello') {
    return send(res, 200, { ok: true, service: 'flags-server', installations: Object.keys(db.installations).length, time: new Date().toISOString() });
  }
  if (p === '/admin' && m === 'GET') return send(res, 200, ADMIN_HTML);

  const raw = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(m) ? await readBody(req) : '';
  const body = parseJson(raw);
  if (body === null) return send(res, 400, { error: 'invalid_json' });
  const admin = isAdmin(req);
  const signed = !admin && isSigned(req, raw);

  // ---- /api/installations
  if (p === '/api/installations') {
    if (m === 'GET') {
      if (!admin) return send(res, 401, { error: 'unauthorized' });
      return send(res, 200, { ok: true, installations: Object.values(db.installations) });
    }
    if (m === 'POST') {
      if (!admin && !signed) return send(res, 401, { error: 'unauthorized' });
      const slug = normSlug(body.slug);
      if (!slug) return send(res, 422, { error: 'invalid_slug', hint: 'lowercase letters, digits, - and _' });
      const patch = { name: body.name, platform_url: body.platform_url, discord: pickDiscord(body.discord) };
      const flags = pickFlags(body.features || body.flags);
      if (admin || ALLOW_PLATFORM_FLAG_WRITES || !getInst(slug)) patch.flags = flags; // new install may set initial flags
      return send(res, 200, { ok: true, installation: upsert(slug, patch) });
    }
    return send(res, 405, { error: 'method_not_allowed' });
  }

  const mm = p.match(/^\/api\/installations\/([^/]+)(?:\/(flags|discord|config|meta|refresh))?$/);
  if (!mm) return send(res, 404, { error: 'not_found' });
  const slug = normSlug(decodeURIComponent(mm[1]));
  if (!slug) return send(res, 422, { error: 'invalid_slug' });
  const sub = mm[2] || '';
  const inst = getInst(slug);

  // ---- installation root
  if (sub === '') {
    if (m === 'GET') {
      if (!inst) return send(res, 404, { error: 'not_found' });
      return send(res, 200, inst);
    }
    if (m === 'DELETE') {
      if (!admin) return send(res, 401, { error: 'unauthorized' });
      if (!inst) return send(res, 404, { error: 'not_found' });
      delete db.installations[slug]; save();
      return send(res, 200, { ok: true, deleted: slug });
    }
    return send(res, 405, { error: 'method_not_allowed' });
  }

  // ---- flags
  if (sub === 'flags') {
    if (m === 'GET') {
      if (!inst) return send(res, 404, { error: 'not_found' });
      return send(res, 200, flagsView(inst));
    }
    if (['POST', 'PUT', 'PATCH'].includes(m)) {
      if (!admin && !signed) return send(res, 401, { error: 'unauthorized' });
      if (!admin && !ALLOW_PLATFORM_FLAG_WRITES) return send(res, 403, { error: 'flags_are_managed_remotely' });
      const flags = pickFlags(body.features || body.flags || body);
      if (!Object.keys(flags).length) return send(res, 422, { error: 'no_known_flags', known: FLAG_KEYS });
      const updated = upsert(slug, { flags });
      const refresh = await notifyPlatform(updated);
      return send(res, 200, { ok: true, ...flagsView(updated), refresh });
    }
    return send(res, 405, { error: 'method_not_allowed' });
  }

  // ---- discord
  if (sub === 'discord') {
    if (m === 'GET') {
      if (!inst) return send(res, 200, discordView({ discord: { guild_id: '', channels: [] } }));
      return send(res, 200, discordView(inst));
    }
    if (['POST', 'PUT', 'PATCH'].includes(m)) {
      if (!admin && !signed) return send(res, 401, { error: 'unauthorized' });
      const d = pickDiscord(body);
      if (m === 'PUT') { d.guild_id = d.guild_id ?? ''; d.channels = d.channels ?? []; }
      const updated = upsert(slug, { discord: d });
      notifyPlatform(updated).catch(() => {});
      return send(res, 200, { ok: true, ...discordView(updated) });
    }
    return send(res, 405, { error: 'method_not_allowed' });
  }

  // ---- meta (platform registers its public URL: php artisan flags:register)
  if (sub === 'meta') {
    if (m === 'GET') {
      if (!inst) return send(res, 404, { error: 'not_found' });
      return send(res, 200, { slug, name: inst.name, platform_url: inst.platform_url, updatedAt: inst.updatedAt });
    }
    if (['POST', 'PUT', 'PATCH'].includes(m)) {
      if (!admin && !signed) return send(res, 401, { error: 'unauthorized' });
      const patch = {};
      if (body.platform_url !== undefined) patch.platform_url = body.platform_url;
      if (body.name !== undefined) patch.name = body.name;
      return send(res, 200, { ok: true, installation: upsert(slug, patch) });
    }
    return send(res, 405, { error: 'method_not_allowed' });
  }

  // ---- config (legacy, read-only)
  if (sub === 'config') {
    if (m !== 'GET') return send(res, 405, { error: 'method_not_allowed' });
    if (!inst) return send(res, 404, { error: 'not_found' });
    return send(res, 200, inst);
  }

  // ---- manual refresh of the platform cache
  if (sub === 'refresh') {
    if (m !== 'POST') return send(res, 405, { error: 'method_not_allowed' });
    if (!admin) return send(res, 401, { error: 'unauthorized' });
    if (!inst) return send(res, 404, { error: 'not_found' });
    return send(res, 200, { ok: true, refresh: await notifyPlatform(inst) });
  }

  return send(res, 404, { error: 'not_found' });
}

// ---------------------------------------------------------------- start

load();
if (!SIGNING_SECRET) console.warn('[flags] FLAGS_SIGNING_SECRET is empty: platform requests will be refused');
if (!ADMIN_TOKEN) console.warn('[flags] ADMIN_TOKEN is empty: /admin and admin API are disabled');

http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    console.error('[flags] error', e);
    if (!res.headersSent) send(res, e.message === 'too_large' ? 413 : 500, { error: 'server_error' });
  });
}).listen(PORT, () => console.log(`[flags] listening on :${PORT}, data in ${DATA_FILE}`));
