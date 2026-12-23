const express    = require('express');
const fs         = require('fs');
const path       = require('path');
const cors       = require('cors');
const crypto     = require('crypto');
const nodemailer = require('nodemailer');
const { initExcelSync, scheduleExcelSync } = require('./excel');

const app  = express();
const PORT = process.env.PORT || 3000;
// No shared default: unset means the password header matches nothing.
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || require('crypto').randomBytes(32).toString('hex');

// ── Paths ──────────────────────────────────────────────────────────────────────

const DATA_DIR = path.join(__dirname, 'data');

// In production (Railway) set PERSISTENT_DATA_DIR to a mounted volume path
// so predictions and results survive redeployments.
const PERSISTENT_DIR = process.env.PERSISTENT_DATA_DIR
  ? path.resolve(process.env.PERSISTENT_DATA_DIR)
  : DATA_DIR;

if (!fs.existsSync(PERSISTENT_DIR)) fs.mkdirSync(PERSISTENT_DIR, { recursive: true });

// Gameweeks live on the persistent volume, not in the code image. The copy in
// data/ is only a seed for a fresh deployment — otherwise every deploy would
// overwrite whatever weeks had been published through the admin page.
const GAMEWEEKS_SEED   = path.join(DATA_DIR,       'gameweeks.json');
const GAMEWEEKS_FILE   = path.join(PERSISTENT_DIR, 'gameweeks.json');
const PREDICTIONS_FILE = path.join(PERSISTENT_DIR, 'predictions.json');
const RESULTS_FILE     = path.join(PERSISTENT_DIR, 'results.json');
const ACCESS_CODES_FILE = path.join(PERSISTENT_DIR, 'access-codes.json');
const SESSIONS_FILE     = path.join(PERSISTENT_DIR, 'sessions.json');
const LEADERBOARD_PREV_FILE  = path.join(PERSISTENT_DIR, 'leaderboard-prev.json');
const POSITION_HISTORY_FILE  = path.join(PERSISTENT_DIR, 'position-history.json');
const CUP_FILE                = path.join(PERSISTENT_DIR, 'cup.json');
const FINANCE_FILE            = path.join(PERSISTENT_DIR, 'finance.json');
const EXCEL_FILE               = path.join(PERSISTENT_DIR, 'PremPick240-League.xlsx');

const ADMIN_EMAIL = 'gbyatt@gmail.com';

// ── One-time invite codes (50 footballer name mashups) ─────────────────────────

const INITIAL_ACCESS_CODES = [
  'Cristiano Maldini',    'Lionel Ronaldo',       'Zinedine Lampard',
  'Thierry Ibrahimovic',  'Didier Pirlo',          'Frank Torres',
  'Steven Zidane',        'Wayne Iniesta',          'Fernando Gerrard',
  'Andres Rooney',        'Cesc Buffon',            'Zlatan Fabregas',
  'Arjen Henry',          'Samuel Beckham',         'Pavel Drogba',
  'Michael Totti',        'Patrick Bale',           'Hidetoshi Messi',
  'David Nedved',         'Dimitar Ribery',         'Sergio Robben',
  'Iker Hazard',          'Gianluigi Suarez',       'Andrea Salah',
  'Gareth Seedorf',       'Eden Cannavaro',         'Luis Vieira',
  'Virgil van Ballack',   'Mohamed Scholes',        'Sadio Nesta',
  'Luka Del Piero',       'Toni van Nistelrooy',    'Thomas Essien',
  'Franck Bergkamp',      'Alessandro Aguero',      'Paolo Modric',
  'Francesco Berbatov',   'Ruud Gattuso',           'Juan Makelele',
  'Diego Sneijder',       'Kaka Terry',             'Roberto Ferdinand',
  'Ronaldinho Neville',   'Xavi Muller',            'Petr Mane',
  'Rio Casillas',         'Raul van Persie',         'Robbie Nakata',
  'John Eto',             'Dennis Gerrard'
];

// ── Startup seeding ────────────────────────────────────────────────────────────

function seedAdminAccount() {
  const data  = readJSON(PREDICTIONS_FILE, { users: [] });
  const admin = data.users.find(u => u.email && u.email.toLowerCase() === ADMIN_EMAIL);
  if (admin) {
    if (!admin.isAdmin) {
      admin.isAdmin = true;
      writeJSON(PREDICTIONS_FILE, data);
      console.log(`✅  Admin flag added to existing account: ${ADMIN_EMAIL}`);
    }
    return;
  }
  // Create fresh admin account
  const adminPw = process.env.ADMIN_USER_PASSWORD || crypto.randomBytes(8).toString('hex');
  const userId  = 'user_' + crypto.randomBytes(8).toString('hex');
  const salt    = crypto.randomBytes(16).toString('hex');
  data.users.push({
    id: userId, name: 'Gary', email: ADMIN_EMAIL,
    passwordSalt: salt, passwordHash: hashStr(adminPw, salt),
    isAdmin: true, predictions: {}, registeredAt: new Date().toISOString()
  });
  writeJSON(PREDICTIONS_FILE, data);
  if (!process.env.ADMIN_USER_PASSWORD) {
    console.log(`\n⚑   ADMIN ACCOUNT CREATED`);
    console.log(`    Email:    ${ADMIN_EMAIL}`);
    console.log(`    Password: ${adminPw}`);
    console.log(`    ⚠️  Change this after first sign-in!\n`);
  } else {
    console.log(`✅  Admin account created for ${ADMIN_EMAIL}`);
  }
}

function seedGameweeks() {
  // In local development both paths resolve to data/, so there is nothing to do.
  if (path.resolve(GAMEWEEKS_FILE) === path.resolve(GAMEWEEKS_SEED)) return;
  if (fs.existsSync(GAMEWEEKS_FILE)) return;
  if (!fs.existsSync(GAMEWEEKS_SEED)) {
    console.warn('⚠️   No gameweeks seed found — starting with an empty season');
    writeJSON(GAMEWEEKS_FILE, { season: '', praise: { seasonWeeks: 40, seasonEnd: [] }, gameweeks: [] });
    return;
  }
  fs.copyFileSync(GAMEWEEKS_SEED, GAMEWEEKS_FILE);
  console.log('✅  gameweeks.json seeded onto the persistent volume');
}

function seedAccessCodes() {
  // Seed if file is missing OR exists but has a broken/non-array codes field
  if (fs.existsSync(ACCESS_CODES_FILE)) {
    const existing = readJSON(ACCESS_CODES_FILE, null);
    if (existing && Array.isArray(existing.codes)) return; // looks healthy, skip
    console.warn('⚠️   access-codes.json exists but has unexpected structure — re-seeding');
  }
  writeJSON(ACCESS_CODES_FILE, {
    codes: INITIAL_ACCESS_CODES.map(code => ({ code, used: false, usedBy: null, usedAt: null }))
  });
  console.log(`✅  ${INITIAL_ACCESS_CODES.length} invite codes seeded`);
}

app.use(cors());
app.use(express.json({ limit: '400kb' }));

// JS and CSS: always revalidate so browsers + Cloudflare never serve
// stale versions after a deploy. ETags still let the browser skip the
// download when nothing changed (304 Not Modified).
app.use(express.static(path.join(__dirname, 'public'), {
  etag: true,
  lastModified: true,
  setHeaders(res, filePath) {
    if (filePath.endsWith('.js') || filePath.endsWith('.css')) {
      res.setHeader('Cache-Control', 'no-cache');
    }
  }
}));

// ── Health check (used by Railway to confirm startup) ─────────────────────────
app.get('/api/health', (req, res) => res.json({ ok: true, ts: Date.now() }));

// ── Email ──────────────────────────────────────────────────────────────────────
// Provider priority (first one configured wins):
//   1. Resend  — set RESEND_API_KEY  (uses HTTPS API, not SMTP — works on Railway)
//   2. Gmail   — set GMAIL_USER + GMAIL_APP_PASSWORD  (requires App Password)
// Also set APP_URL to your public URL so reset links work.
// Set MAIL_FROM to override the sender address (e.g. "PremPick240 <admin@prempick240.com>").

const emailEnabled = !!(process.env.RESEND_API_KEY || (process.env.GMAIL_USER && process.env.GMAIL_APP_PASSWORD));

// Gmail fallback only — Resend uses its HTTP API directly (no SMTP needed)
let gmailMailer = null;
if (!process.env.RESEND_API_KEY && process.env.GMAIL_USER && process.env.GMAIL_APP_PASSWORD) {
  gmailMailer = nodemailer.createTransport({
    service: 'gmail',
    auth: { user: process.env.GMAIL_USER, pass: process.env.GMAIL_APP_PASSWORD },
    connectionTimeout: 10000,
    socketTimeout:     10000
  });
}

function getFromAddress() {
  if (process.env.MAIL_FROM) return process.env.MAIL_FROM;
  if (process.env.RESEND_API_KEY) return '"PremPick240 Prediction League" <onboarding@resend.dev>';
  if (process.env.GMAIL_USER)     return `"PremPick240 Prediction League" <${process.env.GMAIL_USER}>`;
  return '"PremPick240 Prediction League" <noreply@example.com>';
}

const EMAIL_TEXT = (name, resetLink) =>
  `Hi ${name},\n\nWe received a request to reset your PremPick240 Prediction League password.\n\nClick the link below to set a new password. This link expires in 1 hour.\n\n${resetLink}\n\nIf you didn't request this, you can safely ignore this email.\n\n— PremPick240 Prediction League`;

const EMAIL_HTML = (name, resetLink) => `
  <div style="font-family:system-ui,sans-serif;max-width:480px;margin:0 auto;padding:32px 24px;background:#0b0f1a;color:#e2e8f4;border-radius:12px;">
    <h2 style="font-size:20px;font-weight:700;margin:0 0 8px;color:#4dc97a;">PremPick240 Prediction League</h2>
    <p style="margin:0 0 20px;color:#6b7a99;font-size:14px;">Password reset request</p>
    <p style="margin:0 0 16px;">Hi <strong>${name}</strong>,</p>
    <p style="margin:0 0 24px;color:#a0aec0;">We received a request to reset your password. Click the button below — the link expires in <strong>1 hour</strong>.</p>
    <a href="${resetLink}" style="display:inline-block;padding:12px 28px;background:#4dc97a;color:#0b0f1a;text-decoration:none;border-radius:8px;font-weight:700;font-size:15px;">Reset my password →</a>
    <p style="margin:24px 0 0;font-size:12px;color:#6b7a99;">If you didn't request this, you can safely ignore this email. Your password won't change.</p>
  </div>`;

async function sendPasswordResetEmail(to, name, resetLink) {
  if (!emailEnabled) throw new Error('Email is not configured on this server.');

  // ── Resend HTTP API (bypasses SMTP — works on Railway) ───────────────────
  if (process.env.RESEND_API_KEY) {
    const r = await fetch('https://api.resend.com/emails', {
      method:  'POST',
      headers: {
        'Content-Type':  'application/json',
        'Authorization': `Bearer ${process.env.RESEND_API_KEY}`
      },
      body: JSON.stringify({
        from:    getFromAddress(),
        to:      [to],
        subject: 'PremPick240 — Reset your password',
        text:    EMAIL_TEXT(name, resetLink),
        html:    EMAIL_HTML(name, resetLink)
      })
    });
    if (!r.ok) {
      const err = await r.json().catch(() => ({}));
      throw new Error(err.message || `Resend API error ${r.status}`);
    }
    return;
  }

  // ── Gmail fallback (nodemailer) ───────────────────────────────────────────
  if (gmailMailer) {
    await gmailMailer.sendMail({
      from: getFromAddress(), to,
      subject: 'PremPick240 — Reset your password',
      text:    EMAIL_TEXT(name, resetLink),
      html:    EMAIL_HTML(name, resetLink)
    });
    return;
  }

  throw new Error('No email provider configured.');
}

// ── JSON helpers ───────────────────────────────────────────────────────────────

function readJSON(filePath, defaultValue = {}) {
  if (!fs.existsSync(filePath)) return defaultValue;
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); }
  catch { return defaultValue; }
}

function writeJSON(filePath, data) {
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2));
}

// ── Input sanitisation ────────────────────────────────────────────────────────

function sanitise(str, maxLen) {
  if (typeof str !== 'string') return '';
  return str.replace(/[<>]/g, '').trim().slice(0, maxLen);
}

// A fixture's display `date` is derived from its `kickoff`, not entered
// separately — this returns the UK calendar day (YYYY-MM-DD) a UTC instant
// falls on, so a late kick-off near midnight still shows the date fans
// actually call it, not whatever day UTC happens to be on.
function ukDateOnly(isoUtc) {
  const d = new Date(isoUtc);
  if (isNaN(d.getTime())) return null;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(d);
  const get = t => parts.find(p => p.type === t)?.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

// ── Password hashing (PBKDF2 via Node built-in crypto) ────────────────────────

function hashStr(value, salt) {
  return crypto.pbkdf2Sync(String(value), salt, 100_000, 32, 'sha256').toString('hex');
}

// Checks a submitted password against a user record.
function checkPassword(input, user) {
  if (user.passwordSalt && user.passwordHash)
    return hashStr(input, user.passwordSalt) === user.passwordHash;
  return false;
}

// Writes a new hashed password onto a user record.
// Caller must persist the data file.
function setPassword(user, password) {
  const salt = crypto.randomBytes(16).toString('hex');
  user.passwordSalt = salt;
  user.passwordHash = hashStr(password, salt);
}

// ── Rate limiting (in-memory, per IP) ─────────────────────────────────────────

const loginAttempts = new Map();
const RATE_MAX    = 10;
const RATE_WINDOW = 15 * 60 * 1000;

function getIP(req) {
  return (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.ip || 'unknown';
}

function isRateLimited(req) {
  const key   = getIP(req);
  const entry = loginAttempts.get(key);
  if (!entry) return false;
  if (Date.now() - entry.firstAt > RATE_WINDOW) { loginAttempts.delete(key); return false; }
  return entry.count >= RATE_MAX;
}

function recordFailure(req) {
  const key  = getIP(req);
  const now  = Date.now();
  const prev = loginAttempts.get(key);
  if (!prev || now - prev.firstAt > RATE_WINDOW) {
    loginAttempts.set(key, { count: 1, firstAt: now });
  } else {
    loginAttempts.set(key, { count: prev.count + 1, firstAt: prev.firstAt });
  }
}

function clearFailures(req) { loginAttempts.delete(getIP(req)); }

// ── Session tokens (persisted to disk, 30-day TTL) ────────────────────────────

const sessions = new Map();
const SESSION_TTL = 30 * 24 * 60 * 60 * 1000;

function saveSessions() {
  try {
    const obj = {};
    for (const [token, s] of sessions) obj[token] = s;
    writeJSON(SESSIONS_FILE, obj);
  } catch {}
}

function loadSessions() {
  const saved = readJSON(SESSIONS_FILE, {});
  const now   = Date.now();
  for (const [token, s] of Object.entries(saved)) {
    if (s.expiresAt > now) sessions.set(token, s);   // skip expired
  }
  if (sessions.size > 0) console.log(`✅  Restored ${sessions.size} session(s) from disk`);
}

function createSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, { userId, expiresAt: Date.now() + SESSION_TTL });
  saveSessions();
  return token;
}

function validateSession(token, userId) {
  if (!token) return false;
  const s = sessions.get(token);
  if (!s) return false;
  if (Date.now() > s.expiresAt) { sessions.delete(token); saveSessions(); return false; }
  return s.userId === userId;
}

function destroySession(token) {
  if (token) { sessions.delete(token); saveSessions(); }
}

function destroyAllSessions(userId) {
  for (const [t, s] of sessions) if (s.userId === userId) sessions.delete(t);
  saveSessions();
}

// Sweep expired sessions hourly.
setInterval(() => {
  const now = Date.now();
  let changed = false;
  for (const [t, s] of sessions) if (now > s.expiresAt) { sessions.delete(t); changed = true; }
  if (changed) saveSessions();
}, 60 * 60 * 1000);

// ── Gameweek helpers ──────────────────────────────────────────────────────────

// Fixtures are always listed first kick-off first. Match ids are stored on
// each match, not derived from position, so sorting can't detach predictions.
// A week with any kick-off still blank is left in entry order.
function sortByKickoff(matches) {
  if (!matches.length || !matches.every(m => m.kickoff)) return matches;
  return [...matches].sort((a, b) => new Date(a.kickoff) - new Date(b.kickoff));
}

function readGameweeks() {
  const gws = readJSON(GAMEWEEKS_FILE, { gameweeks: [], praise: {} });
  for (const gw of gws.gameweeks || []) {
    if (Array.isArray(gw.matches)) gw.matches = sortByKickoff(gw.matches);
  }
  return gws;
}

function findGameweek(gwId, gws) {
  return (gws.gameweeks || []).find(g => g.id === gwId) || null;
}

// Returns { match, gameweek } or null.
function findMatch(matchId, gws) {
  for (const gw of gws.gameweeks || []) {
    const match = (gw.matches || []).find(m => m.id === matchId);
    if (match) return { match, gameweek: gw };
  }
  return null;
}

function isGameweekLocked(gw) {
  if (!gw || !gw.lockTime) return false;
  return new Date() >= new Date(gw.lockTime);
}

// A match's own lockTime (if set) overrides its gameweek's — lets a single
// fixture that kicks off earlier than the rest lock on its own schedule.
function isMatchLocked(matchId, gws) {
  const found = findMatch(matchId, gws);
  if (!found) return false;
  if (found.match.lockTime) return new Date() >= new Date(found.match.lockTime);
  return isGameweekLocked(found.gameweek);
}

// The active gameweek: the first one whose window has not yet closed (see
// gameweekResetTime). It stays put through its own lock and games — publishing
// next week's fixtures early does NOT advance it — and only rolls over once
// this week closes (last kick-off + 2h15m). That roll-over is what reveals the
// next week to players and resets the weekly tally. Falls back to the most
// recent gameweek once every week has closed.
function currentGameweek(gws) {
  const list = gws.gameweeks || [];
  return list.find(gw => Date.now() < gameweekResetTime(gw)) || list[list.length - 1] || null;
}

// Whether a week feeds the praise jackpot. Only the jackpot cares: scoring,
// the ranking table, Cup and International all still count every fixture.
// An explicit `jackpot` boolean on the gameweek wins (that's how the early
// international weeks stay in); otherwise a week is in if every fixture is
// PL or CH, so an INTL/CUP fixture takes the whole week out.
function gwInJackpot(gw) {
  if (!gw) return false;
  if (typeof gw.jackpot === 'boolean') return gw.jackpot;
  const ms = gw.matches || [];
  return ms.length > 0 && ms.every(m => (m.comp || 'PL') === 'PL' || m.comp === 'CH');
}

function gameweekComplete(gw, results) {
  const matches = gw.matches || [];
  return matches.length > 0 && matches.every(m => results[m.id] && results[m.id].played);
}

// A week can be counted for the praise jackpot before every result is in, once
// it's mathematically certain nobody can still call all six — i.e. every
// player already has at least one wrong (or unpredicted) result among the
// fixtures played so far. That can't change once a fixture's result is in, so
// there's no need to wait for the rest of the week to kick off. Full
// completion always resolves too (a real winner needs every result in).
function gameweekPraiseResolved(gw, results, board) {
  if (gameweekComplete(gw, results)) return true;
  const played = (gw.matches || []).filter(m => results[m.id]?.played);
  if (!played.length) return false;
  return !board.some(p => played.every(m => p.matchPoints[m.id]?.result === 1));
}

// When a gameweek's window closes: 2 hours 15 minutes after the last game
// kicks off (roughly final whistle + 30 min). This one instant drives two
// things — the weekly prediction count on the ranking table resets to 0, and
// the *next* week becomes the active one (revealed to players, see
// currentGameweek). The last kick-off is the latest per-match `kickoff` time,
// falling back to the gameweek deadline when none are set. Returns Infinity if
// the week carries no timing at all, so it never closes by accident.
const WEEK_RESET_OFFSET_MS = 135 * 60 * 1000;
function gameweekResetTime(gw) {
  if (!gw) return Infinity;
  const times = [];
  for (const m of gw.matches || []) {
    if (m.kickoff) { const t = new Date(m.kickoff).getTime(); if (!isNaN(t)) times.push(t); }
  }
  if (gw.lockTime) { const t = new Date(gw.lockTime).getTime(); if (!isNaN(t)) times.push(t); }
  if (!times.length) return Infinity;
  return Math.max(...times) + WEEK_RESET_OFFSET_MS;
}
// ── Admin middleware ───────────────────────────────────────────────────────────

function requireAdmin(req, res, next) {
  // Accept legacy admin-password header
  if (req.headers['x-admin-password'] === ADMIN_PASSWORD) return next();
  // Accept session token from an admin user (auto-admin)
  const token = req.headers['x-session-token'];
  if (token) {
    const s = sessions.get(token);
    if (s && Date.now() <= s.expiresAt) {
      const data = readJSON(PREDICTIONS_FILE, { users: [] });
      const user = data.users.find(u => u.id === s.userId);
      if (user?.isAdmin) return next();
    }
  }
  return res.status(401).json({ error: 'Unauthorized' });
}

// Non-blocking form of the same check — returns true/false instead of gating a
// route. Used to decide whether a request may see future (not-yet-revealed)
// gameweeks: admins always can, players only up to the active week.
function isAdminRequest(req) {
  if (req.headers['x-admin-password'] === ADMIN_PASSWORD) return true;
  const token = req.headers['x-session-token'];
  if (token) {
    const s = sessions.get(token);
    if (s && Date.now() <= s.expiresAt) {
      const data = readJSON(PREDICTIONS_FILE, { users: [] });
      const user = data.users.find(u => u.id === s.userId);
      if (user?.isAdmin) return true;
    }
  }
  return false;
}

// Gameweeks a caller may see. Admins see everything; players see up to and
// including the active week — future weeks stay hidden until the active week
// closes and rolls over to them.
function visibleGameweeks(gws, isAdmin) {
  const list = gws.gameweeks || [];
  if (isAdmin) return list;
  const active = currentGameweek(gws);
  const activeIdx = active ? list.findIndex(g => g.id === active.id) : -1;
  if (activeIdx < 0) return list;
  return list.filter((_, i) => i <= activeIdx);
}

// ── Admin routes ───────────────────────────────────────────────────────────────

app.get('/api/admin/verify', requireAdmin, (req, res) => res.json({ ok: true }));

app.get('/api/admin/user-lookup', requireAdmin, (req, res) => {
  const tokens = (req.query.q || '').toLowerCase().trim().split(/\s+/).filter(Boolean);
  const data = readJSON(PREDICTIONS_FILE, { users: [] });
  const results = data.users
    .filter(u => !u.isAdmin)
    .filter(u => {
      if (!tokens.length) return true;
      const haystack = [u.name, u.displayName, u.email].filter(Boolean).join(' ').toLowerCase();
      return tokens.every(t => haystack.includes(t));
    })
    .map(u => ({ id: u.id, name: u.displayName || u.name, email: u.email || '—', joinedAt: u.createdAt || null }));
  res.json(results);
});

app.get('/api/admin/backup', requireAdmin, (req, res) => {
  const backup = {
    exportedAt:  new Date().toISOString(),
    predictions: readJSON(PREDICTIONS_FILE, { users: [] }),
    results:     readJSON(RESULTS_FILE,     { results: {} })
  };
  const date = new Date().toISOString().slice(0, 10);
  res.setHeader('Content-Disposition', `attachment; filename="wc2026-backup-${date}.json"`);
  res.setHeader('Content-Type', 'application/json');
  res.send(JSON.stringify(backup, null, 2));
});

app.post('/api/admin/restore', requireAdmin, (req, res) => {
  const { predictions, results } = req.body;
  if (!predictions || !results)
    return res.status(400).json({ error: 'Invalid backup — must contain predictions and results' });
  writeJSON(PREDICTIONS_FILE, predictions);
  writeJSON(RESULTS_FILE, results);
  res.json({ ok: true });
});

app.post('/api/admin/clear-results', requireAdmin, (req, res) => {
  writeJSON(RESULTS_FILE, { results: {} });
  res.json({ ok: true });
});

app.post('/api/admin/clear-match-predictions', requireAdmin, (req, res) => {
  const { matchIds } = req.body;
  if (!Array.isArray(matchIds) || matchIds.length === 0)
    return res.status(400).json({ error: 'matchIds array required' });
  const data = readJSON(PREDICTIONS_FILE, { users: [] });
  let cleared = 0;
  for (const user of data.users) {
    for (const matchId of matchIds) {
      if (user.predictions && user.predictions[matchId] !== undefined) {
        delete user.predictions[matchId];
        cleared++;
      }
    }
  }
  writeJSON(PREDICTIONS_FILE, data);
  res.json({ ok: true, cleared });
});

// Delete all non-admin accounts (keeps Gary's admin account)
app.post('/api/admin/reset-all-users', requireAdmin, (req, res) => {
  const data    = readJSON(PREDICTIONS_FILE, { users: [] });
  const toRemove = data.users.filter(u => !u.isAdmin);
  toRemove.forEach(u => destroyAllSessions(u.id));
  data.users = data.users.filter(u => u.isAdmin);
  writeJSON(PREDICTIONS_FILE, data);
  res.json({ ok: true, removed: toRemove.length });
});

// Return all access codes (admin only)
app.get('/api/access-codes', requireAdmin, (req, res) => {
  res.json(readJSON(ACCESS_CODES_FILE, { codes: [] }).codes);
});

// Reinstate (un-use) a specific access code (admin only)
app.post('/api/access-codes/reinstate', requireAdmin, (req, res) => {
  const code = sanitise(req.body.code || '', 100);
  if (!code) return res.status(400).json({ error: 'Code required.' });
  const codesData = readJSON(ACCESS_CODES_FILE, { codes: [] });
  const codesArr  = Array.isArray(codesData.codes) ? codesData.codes : [];
  const entry     = codesArr.find(c => c.code.toLowerCase() === code.toLowerCase());
  if (!entry) return res.status(404).json({ error: 'Code not found.' });
  entry.used   = false;
  entry.usedBy = null;
  entry.usedAt = null;
  writeJSON(ACCESS_CODES_FILE, codesData);
  res.json({ ok: true });
});

// ── Gameweeks ──────────────────────────────────────────────────────────────────

app.get('/api/gameweeks', (req, res) => {
  const gws     = readGameweeks();
  const results = readJSON(RESULTS_FILE, { results: {} }).results || {};
  const visible = visibleGameweeks(gws, isAdminRequest(req));
  const out = {
    season: gws.season || '',
    praise: gws.praise || {},
    currentGameweekId: currentGameweek(gws)?.id || null,
    gameweeks: visible.map(gw => ({
      ...gw,
      inJackpot: gwInJackpot(gw),
      locked:   isGameweekLocked(gw),
      complete: gameweekComplete(gw, results),
      matches:  (gw.matches || []).map(m => ({ ...m, locked: isMatchLocked(m.id, gws) }))
    }))
  };
  res.json(out);
});

// ── Lock status ────────────────────────────────────────────────────────────────

app.get('/api/lock-status', (req, res) => {
  const gws = readGameweeks();
  const status = {};
  for (const gw of gws.gameweeks || []) {
    status[gw.id] = { locked: isGameweekLocked(gw), lockTime: gw.lockTime || null };
  }
  res.json({ currentGameweekId: currentGameweek(gws)?.id || null, gameweeks: status });
});

// ── Admin: upcoming Premier League fixtures ────────────────────────────────────

// The Fantasy Premier League API: official, no key, and it tracks TV reschedules.
const FPL_API = 'https://fantasy.premierleague.com/api';
// FPL's short names → the ones this league already uses.
const FPL_NAMES = {
  "Nott'm Forest": 'Nottingham Forest',
  'Spurs': 'Tottenham', 'Coventry City': 'Coventry', 'Ipswich Town': 'Ipswich', 'Hull City': 'Hull'
};

app.get('/api/admin/upcoming-fixtures', requireAdmin, async (req, res) => {
  try {
    const get = async p => {
      const r = await fetch(FPL_API + p, { signal: AbortSignal.timeout(10000) });
      if (!r.ok) throw new Error(`fixture source returned ${r.status}`);
      return r.json();
    };
    const [boot, list] = await Promise.all([get('/bootstrap-static/'), get('/fixtures/?future=1')]);
    const names = Object.fromEntries(boot.teams.map(t => [t.id, FPL_NAMES[t.name] || t.name]));
    const fixtures = list
      .filter(f => f.kickoff_time && new Date(f.kickoff_time) > Date.now())
      .sort((a, b) => new Date(a.kickoff_time) - new Date(b.kickoff_time))
      .slice(0, 40)
      .map(f => ({
        matchweek: f.event, home: names[f.team_h], away: names[f.team_a],
        kickoff: new Date(f.kickoff_time).toISOString()
      }));
    res.json({ fixtures });
  } catch (e) {
    res.status(502).json({ error: `Couldn't fetch fixtures: ${e.message}` });
  }
});

// ── Admin: create / update / delete a gameweek ─────────────────────────────────

app.post('/api/admin/gameweeks', requireAdmin, (req, res) => {
  const { id, number, label, lockTime, praise, jackpot, matches, allowNumberClash } = req.body;
  if (!id || !Array.isArray(matches) || matches.length === 0)
    return res.status(400).json({ error: 'id and a non-empty matches array are required' });
  if (lockTime && isNaN(new Date(lockTime).getTime()))
    return res.status(400).json({ error: 'lockTime must be a valid ISO date' });

  if (matches.some(m => !m.home || !m.away))
    return res.status(400).json({ error: 'Every match needs a home and an away team' });

  if (matches.some(m => m.kickoff && isNaN(new Date(m.kickoff).getTime())))
    return res.status(400).json({ error: 'kickoff must be a valid ISO date' });

  const clean = matches.map((m, i) => {
    return {
      id:      sanitise(m.id || `${id}-m${i + 1}`, 40),
      comp:    sanitise(m.comp || 'PL', 4),
      home:    sanitise(m.home, 60),
      away:    sanitise(m.away, 60),
      // The admin form only collects `kickoff` — `date` (the fixture's
      // display date) is derived from it here, so there's one field to
      // enter, not two. A `date` submitted directly is preserved as-is
      // (kept for old callers / API scripts), else it's the UK calendar
      // day of `kickoff`, else dropped.
      ...(m.date    ? { date:     sanitise(m.date, 10) }
        : m.kickoff ? { date:     ukDateOnly(m.kickoff) } : {}),
      ...(m.kickoff ? { kickoff:  m.kickoff }            : {}),
      ...(m.lockTime ? { lockTime: m.lockTime } : {})
    };
  });

  const gws  = readGameweeks();
  if (!Array.isArray(gws.gameweeks)) gws.gameweeks = [];
  // Number.isInteger, not `|| fallback` — gameweek 0 is a legitimate number.
  const num   = Number.isInteger(parseInt(number)) ? parseInt(number) : gws.gameweeks.length + 1;
  const gwId  = sanitise(id, 40);

  // The deadline isn't a separate thing to set — it's always the earliest
  // kick-off across the week's fixtures, so predictions always close before
  // the first ball is kicked. A submitted `lockTime` is only a fallback for
  // a week whose fixtures don't have kick-off times yet.
  const kickoffs = clean.map(m => m.kickoff).filter(Boolean).map(k => new Date(k).getTime()).filter(t => !isNaN(t));
  const autoLockTime = kickoffs.length ? new Date(Math.min(...kickoffs)).toISOString() : null;

  // A second week saved with the same number as an existing (different) one
  // used to be indistinguishable from a legitimate overwrite — the admin UI
  // now confirms this with the admin first, and sets allowNumberClash once
  // they've agreed. Reject anything that skips that (e.g. a direct API
  // call) so two gameweeks can't silently collide.
  const clash = gws.gameweeks.find(g => g.number === num && g.id !== gwId);
  if (clash && !allowNumberClash)
    return res.status(409).json({ error: `Gameweek ${num} already exists ("${clash.label}", id ${clash.id}). Pass allowNumberClash to overwrite deliberately.` });

  const next = {
    id: gwId,
    number: num,
    label: sanitise(label || `Gameweek ${num}`, 60),
    lockTime: autoLockTime || lockTime || null,
    // Only persist an override when one was explicitly supplied. Storing a
    // value here (especially 0) would pin the week's allocation and stop it
    // tracking the registered-player count.
    ...(praise != null && !isNaN(Number(praise)) ? { praise: Number(praise) } : {}),
    matches: sortByKickoff(clean)
  };
  // Fields the admin form doesn't send must survive a save, or editing a
  // fixture would silently drop them. jackpot: undefined = keep, null = back
  // to automatic, boolean = set.
  const prev = gws.gameweeks.find(g => g.id === gwId);
  if (praise === undefined && prev?.praise != null) next.praise = prev.praise;
  const jp = jackpot === undefined ? prev?.jackpot : jackpot;
  if (typeof jp === 'boolean') next.jackpot = jp;

  const idx = gws.gameweeks.findIndex(g => g.id === next.id);
  if (idx >= 0) gws.gameweeks[idx] = next; else gws.gameweeks.push(next);
  gws.gameweeks.sort((a, b) => (a.number || 0) - (b.number || 0));
  writeJSON(GAMEWEEKS_FILE, gws);
  scheduleExcelSync();
  res.json({ success: true, gameweek: next });
});

app.delete('/api/admin/gameweeks/:gwId', requireAdmin, (req, res) => {
  const gws = readGameweeks();
  const before = (gws.gameweeks || []).length;
  gws.gameweeks = (gws.gameweeks || []).filter(g => g.id !== req.params.gwId);
  if (gws.gameweeks.length === before) return res.status(404).json({ error: 'Gameweek not found' });
  writeJSON(GAMEWEEKS_FILE, gws);
  scheduleExcelSync();
  res.json({ success: true });
});
// ── Users / registration ───────────────────────────────────────────────────────

app.get('/api/users', (req, res) => {
  const data   = readJSON(PREDICTIONS_FILE, { users: [] });
  const cutoff = cupEligibilityCutoff();
  res.json(data.users.map(u => ({ id: u.id, name: u.name, eligible: isCupEligible(u, cutoff) })));
});

app.post('/api/register', (req, res) => {
  if (isRateLimited(req))
    return res.status(429).json({ error: 'Too many sign-in attempts. Please wait 15 minutes and try again.' });

  const name      = sanitise(req.body.name, 30);
  // Login identifier: either an email address or a username (display name).
  // Signing up always still requires a real email, checked below.
  const identifier = sanitise(req.body.email || '', 254);
  const email       = identifier.toLowerCase();
  const password  = String(req.body.password || '').trim();

  if (!identifier)
    return res.status(400).json({ error: 'A valid email address or username is required.' });

  // Validate password
  if (!password || password.length < 8)
    return res.status(400).json({ error: 'Password must be at least 8 characters.' });

  const data = readJSON(PREDICTIONS_FILE, { users: [] });

  // ── Sign in to existing account, by email or by username ────────────────────
  const identifierLower = identifier.toLowerCase();
  const existing = data.users.find(u =>
    (u.email && u.email.toLowerCase() === email) ||
    (u.name && u.name.toLowerCase() === identifierLower) ||
    (u.displayName && u.displayName.toLowerCase() === identifierLower)
  );
  if (existing) {
    if (!checkPassword(password, existing)) {
      recordFailure(req);
      return res.status(401).json({ error: 'Email/username or password incorrect.' });
    }
    clearFailures(req);
    const token = createSession(existing.id);
    return res.json({ userId: existing.id, name: existing.displayName || existing.name, token });
  }

  // ── New account ──────────────────────────────────────────────────────────────
  if (!name)
    return res.status(400).json({ error: 'Please enter your display name to create an account.' });

  // New accounts must register with a real email (needed for password reset).
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
    return res.status(400).json({ error: 'A valid email address is required to create an account.' });

  // Validate invite code
  const accessCode = sanitise(req.body.accessCode || '', 100);
  const codesData  = readJSON(ACCESS_CODES_FILE, { codes: [] });
  const codesArr   = Array.isArray(codesData.codes) ? codesData.codes : [];
  const codeEntry  = codesArr.find(
    c => c.code.toLowerCase() === accessCode.toLowerCase()
  );
  if (!codeEntry)
    return res.status(400).json({ error: 'A valid invite code is required to create an account.' });
  if (codeEntry.used)
    return res.status(400).json({ error: 'This invite code has already been used.' });

  const userId = 'user_' + crypto.randomBytes(8).toString('hex');
  const salt   = crypto.randomBytes(16).toString('hex');
  data.users.push({
    id:           userId,
    name,
    email,
    passwordSalt: salt,
    passwordHash: hashStr(password, salt),
    predictions:  {},
    registeredAt: new Date().toISOString(),
    inviteCode:   accessCode
  });

  try {
    writeJSON(PREDICTIONS_FILE, data);
    // Mark code as used
    codeEntry.used   = true;
    codeEntry.usedBy = userId;
    codeEntry.usedAt = new Date().toISOString();
    writeJSON(ACCESS_CODES_FILE, codesData);
  } catch (err) {
    console.error('Registration write error:', err);
    return res.status(500).json({ error: 'Server error saving your account. Please try again.' });
  }

  scheduleExcelSync();   // ask #2: a new player is just another row next rebuild
  const token = createSession(userId);
  res.json({ userId, name, token });
});

// ── Logout ─────────────────────────────────────────────────────────────────────

app.post('/api/logout', (req, res) => {
  destroySession(req.headers['x-session-token']);
  res.json({ ok: true });
});

// ── Whoami ─────────────────────────────────────────────────────────────────────

app.get('/api/me', (req, res) => {
  const token = req.headers['x-session-token'];
  if (!token) return res.json({ userId: null, isAdmin: false });
  const s = sessions.get(token);
  if (!s) return res.json({ userId: null, isAdmin: false });
  if (Date.now() > s.expiresAt) { sessions.delete(token); return res.json({ userId: null, isAdmin: false }); }
  const data = readJSON(PREDICTIONS_FILE, { users: [] });
  const user = data.users.find(u => u.id === s.userId);
  if (!user) return res.json({ userId: null, isAdmin: false });
  res.json({ userId: user.id, name: user.displayName || user.name, isAdmin: !!user.isAdmin });
});

// ── Forgot password ────────────────────────────────────────────────────────────

app.post('/api/forgot-password', async (req, res) => {
  const email = sanitise(req.body.email || '', 254).toLowerCase();
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
    return res.status(400).json({ error: 'A valid email address is required.' });

  // Always return 200 so attackers can't enumerate registered emails.
  const data = readJSON(PREDICTIONS_FILE, { users: [] });
  const user = data.users.find(u => u.email && u.email.toLowerCase() === email);
  if (!user) return res.json({ ok: true });

  // Generate a 1-hour reset token
  const token = crypto.randomBytes(32).toString('hex');
  user.resetToken       = token;
  user.resetTokenExpiry = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  writeJSON(PREDICTIONS_FILE, data);

  const appUrl    = (process.env.APP_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
  const resetLink = `${appUrl}/reset.html?token=${token}`;

  try {
    await sendPasswordResetEmail(user.email, user.displayName || user.name, resetLink);
  } catch (err) {
    console.error('Password reset email failed:', err.message);
    // Use 422 (not 503) — Railway intercepts 5xx responses and returns HTML,
    // which breaks the frontend JSON error parsing.
    return res.status(422).json({ error: err.message || 'Could not send the reset email.' });
  }

  res.json({ ok: true });
});

// ── Reset password (via email token) ──────────────────────────────────────────

app.post('/api/reset-password', (req, res) => {
  const { token, password } = req.body;
  if (!token)
    return res.status(400).json({ error: 'Reset token required.' });
  if (!password || password.length < 8)
    return res.status(400).json({ error: 'Password must be at least 8 characters.' });

  const data = readJSON(PREDICTIONS_FILE, { users: [] });
  const user = data.users.find(u =>
    u.resetToken === token &&
    u.resetTokenExpiry &&
    new Date(u.resetTokenExpiry) > new Date()
  );

  if (!user)
    return res.status(400).json({ error: 'This reset link is invalid or has expired. Please request a new one.' });

  setPassword(user, password);
  delete user.resetToken;
  delete user.resetTokenExpiry;
  writeJSON(PREDICTIONS_FILE, data);

  // Invalidate all existing sessions so the user must sign in with new password
  destroyAllSessions(user.id);

  res.json({ ok: true });
});

// ── Predictions ────────────────────────────────────────────────────────────────

// Everyone's predictions, but only for gameweeks that have locked — before
// kick-off a player must not be able to see what anyone else has gone for.
app.get('/api/predictions', (req, res) => {
  const data = readJSON(PREDICTIONS_FILE, { users: [] });
  const gws  = readGameweeks();
  const visible = new Set();
  for (const gw of gws.gameweeks || [])
    for (const m of gw.matches || [])
      if (isMatchLocked(m.id, gws)) visible.add(m.id);

  res.json(data.users.map(u => {
    const preds = {};
    for (const [matchId, score] of Object.entries(u.predictions || {}))
      if (visible.has(matchId)) preds[matchId] = score;
    return { id: u.id, name: u.name, displayName: u.displayName || u.name, predictions: preds };
  }));
});

// A player's own predictions — always fully visible to them.
app.get('/api/predictions/:userId', (req, res) => {
  const data = readJSON(PREDICTIONS_FILE, { users: [] });
  const user = data.users.find(u => u.id === req.params.userId);
  if (!user) return res.status(404).json({ error: 'User not found' });
  res.json({ id: user.id, name: user.name, predictions: user.predictions || {} });
});

app.post('/api/predictions/:userId', (req, res) => {
  if (!validateSession(req.headers['x-session-token'], req.params.userId))
    return res.status(401).json({ error: 'Session invalid or expired. Please sign in again.' });

  const { predictions } = req.body;
  if (!predictions || typeof predictions !== 'object')
    return res.status(400).json({ error: 'predictions object required' });

  const gws  = readGameweeks();
  const data = readJSON(PREDICTIONS_FILE, { users: [] });
  const user = data.users.find(u => u.id === req.params.userId);
  if (!user) return res.status(404).json({ error: 'User not found' });

  // Start from everything the player already has. The client submits one
  // gameweek at a time, so a blind rebuild here would wipe every other week.
  const updated = { ...(user.predictions || {}) };

  // `scope` lists the gameweek ids this submission is authoritative for. Within
  // those (and only those) an omitted match means the player cleared it, so we
  // drop it first and let the loop below re-add whatever was actually sent.
  const scope = Array.isArray(req.body.scope) ? req.body.scope : [];
  for (const gwId of scope) {
    const gw = findGameweek(gwId, gws);
    if (!gw) continue;
    for (const m of gw.matches || []) {
      if (!isMatchLocked(m.id, gws)) delete updated[m.id];
    }
  }

  let rejected = 0;
  for (const [matchId, score] of Object.entries(predictions)) {
    if (!findMatch(matchId, gws)) { rejected++; continue; }
    if (isMatchLocked(matchId, gws)) { rejected++; continue; }
    const h = parseInt(score?.home);
    const a = parseInt(score?.away);
    // Cleared/empty inputs are skipped, which deletes the prediction.
    if (isNaN(h) || isNaN(a) || h < 0 || a < 0 || h > 99 || a > 99) continue;
    updated[matchId] = { home: h, away: a };
  }

  user.predictions  = updated;
  user.lastUpdated  = new Date().toISOString();
  writeJSON(PREDICTIONS_FILE, data);
  scheduleExcelSync();   // ask #1: predictions land in the workbook automatically
  res.json({ success: true, saved: Object.keys(updated).length, rejected });
});
// ── Admin: override any player's prediction ────────────────────────────────────

app.post('/api/admin/predictions/:userId/:matchId', requireAdmin, (req, res) => {
  const { home, away } = req.body;
  const h = parseInt(home);
  const a = parseInt(away);
  if (isNaN(h) || isNaN(a) || h < 0 || a < 0) return res.status(400).json({ error: 'Invalid scores' });
  const data = readJSON(PREDICTIONS_FILE, { users: [] });
  const user = data.users.find(u => u.id === req.params.userId);
  if (!user) return res.status(404).json({ error: 'User not found' });
  if (!user.predictions) user.predictions = {};
  user.predictions[req.params.matchId] = { home: h, away: a };
  user.lastUpdated = new Date().toISOString();
  writeJSON(PREDICTIONS_FILE, data);
  scheduleExcelSync();
  res.json({ success: true });
});

// ── Results (admin) ────────────────────────────────────────────────────────────

app.get('/api/results', (req, res) => {
  res.json(readJSON(RESULTS_FILE, { results: {} }));
});

function snapshotLeaderboard() {
  const board = calcLeaderboard();
  const positions = {};
  board.forEach((p, i) => { positions[p.id] = i + 1; });
  writeJSON(LEADERBOARD_PREV_FILE, { positions, snapshottedAt: new Date().toISOString() });
}

app.get('/api/leaderboard/previous', (req, res) => {
  res.json(readJSON(LEADERBOARD_PREV_FILE, { positions: {} }));
});

app.post('/api/results', requireAdmin, (req, res) => {
  const { matchId, homeGoals, awayGoals, winner, etHome, etAway } = req.body;
  if (!matchId || homeGoals === undefined || awayGoals === undefined)
    return res.status(400).json({ error: 'matchId, homeGoals, awayGoals required' });
  if (winner && winner !== 'home' && winner !== 'away')
    return res.status(400).json({ error: 'winner must be "home" or "away"' });
  snapshotLeaderboard();
  const data = readJSON(RESULTS_FILE, { results: {} });
  const entry = {
    home: parseInt(homeGoals), away: parseInt(awayGoals),
    played: true, recordedAt: new Date().toISOString()
  };
  if (winner) entry.winner = winner;
  if (etHome != null) entry.etHome = parseInt(etHome);
  if (etAway != null) entry.etAway = parseInt(etAway);
  data.results[matchId] = entry;
  writeJSON(RESULTS_FILE, data);
  recordPositionHistoryIfComplete(readGameweeks(), data.results);
  scheduleExcelSync();
  res.json({ success: true });
});

app.delete('/api/results/:matchId', requireAdmin, (req, res) => {
  snapshotLeaderboard();
  const data = readJSON(RESULTS_FILE, { results: {} });
  delete data.results[req.params.matchId];
  writeJSON(RESULTS_FILE, data);
  scheduleExcelSync();
  res.json({ success: true });
});

// ── Leaderboard ────────────────────────────────────────────────────────────────
//
// Two independent columns, never summed:
//   resultPoints — 1 per correct result (W/D/L), scoreline irrelevant
//   scorePoints  — 1 per exact scoreline
// An exact scoreline scores in BOTH columns (it is necessarily the right result).
// Ranking is by resultPoints, with scorePoints as the tie-breaker.

function calcLeaderboard() {
  const users   = readJSON(PREDICTIONS_FILE, { users: [] }).users;
  const results = readJSON(RESULTS_FILE,     { results: {} }).results || {};
  const gws     = readGameweeks();

  // The week whose prediction counts the ranking table shows: the one players
  // are currently predicting (or the most recent). Its counts stay visible
  // through lock and the games, then reset to 0 once its window closes.
  const current      = currentGameweek(gws);
  const currentOpen  = current && Date.now() < gameweekResetTime(current);
  const currentMatchIds = currentOpen ? (current.matches || []).map(m => m.id) : [];

  return users.map(user => {
    const preds = user.predictions || {};
    let resultPoints = 0, scorePoints = 0, played = 0;
    const matchPoints  = {};
    const perGameweek  = {};

    for (const gw of gws.gameweeks || []) {
      const matches = gw.matches || [];
      let gwResults = 0, gwScores = 0, gwPlayed = 0;

      for (const m of matches) {
        const result = results[m.id];
        if (!result || !result.played) continue;
        gwPlayed++; played++;

        const pred = preds[m.id];
        if (!pred) { matchPoints[m.id] = { result: 0, score: 0, predicted: false }; continue; }

        const correctResult = Math.sign(result.home - result.away) === Math.sign(pred.home - pred.away);
        const correctScore  = pred.home === result.home && pred.away === result.away;
        if (correctResult) { resultPoints++; gwResults++; }
        if (correctScore)  { scorePoints++;  gwScores++;  }
        matchPoints[m.id] = { result: correctResult ? 1 : 0, score: correctScore ? 1 : 0, predicted: true };
      }

      // "Perfect" = every fixture in the week played, and every result called right.
      perGameweek[gw.id] = {
        resultPoints: gwResults,
        scorePoints:  gwScores,
        played:       gwPlayed,
        total:        matches.length,
        perfect:      matches.length > 0 && gwPlayed === matches.length && gwResults === matches.length
      };
    }

    return {
      id: user.id,
      name: user.name,
      displayName: user.displayName || user.name,
      avatar: user.avatar || null,
      resultPoints, scorePoints,
      matchPoints, perGameweek,
      matchesScored: played,
      predictionsEntered: Object.keys(preds).length,
      weeklyPredictions: currentMatchIds.filter(id => preds[id]).length
    };
  }).sort((a, b) =>
    b.resultPoints - a.resultPoints ||
    b.scorePoints  - a.scorePoints  ||
    a.name.localeCompare(b.name)
  );
}

app.get('/api/leaderboard', (req, res) => res.json(calcLeaderboard()));

// Week Record — player × gameweek grid of results-correct counts. Same data
// excel.js's "Week Record" sheet used to show; now served live instead.
app.get('/api/week-record', (req, res) => {
  const board = calcLeaderboard();
  const results = readJSON(RESULTS_FILE, { results: {} }).results || {};
  const weeks = (readGameweeks().gameweeks || [])
    .filter(g => gameweekComplete(g, results))
    .sort((a, b) => a.number - b.number)
    .map(g => ({ id: g.id, number: g.number, label: g.label }));

  const rows = board.map(p => ({
    name: p.name,
    displayName: p.displayName || p.name,
    weeks: weeks.map(w => {
      const gwStats = p.perGameweek[w.id];
      return gwStats && gwStats.played > 0 ? gwStats.resultPoints : null;
    })
  }));

  res.json({ weeks, rows });
});

// ── Praise ─────────────────────────────────────────────────────────────────────
//
// Praise is a finite pot expressed in percent. Each completed gameweek puts its
// allocation up for grabs: anyone calling all 6 results correctly wins a share.
// Weeks nobody wins roll their allocation into the season-end pot, which is then
// split by the percentages in gameweeks.json → praise.seasonEnd.

// What happens to whatever the weekly jackpot never pays out. Fixed here, not
// read from gameweeks.json: that file is only a first-boot seed in
// production, so a change there would never reach the live site.
const SEASON_END_SPLIT = [
  { key: 'league1st', label: '1st in the table',      percent: 50 },
  { key: 'league2nd', label: '2nd in the table',      percent: 10 },
  { key: 'league3rd', label: '3rd in the table',      percent: 10 },
  { key: 'mostExact', label: 'Most correct scores',   percent: 20 },
  { key: 'cupWinner', label: 'PP Cup winner',         percent: 10 }
];

function calcPraise() {
  const gws     = readGameweeks();
  const results = readJSON(RESULTS_FILE, { results: {} }).results || {};
  const board   = calcLeaderboard();
  const users   = readJSON(PREDICTIONS_FILE, { users: [] }).users;

  // Praise is denominated in points, not percent. The season pot is one point
  // per registered player per week, so a single week is worth exactly the
  // number of players. The *current* week's value and the season total move
  // live as people join — see CLAUDE.md, this is deliberate. But a week that
  // has already happened is worth the number of players who were actually
  // registered for it, not today's headcount — otherwise a week played
  // before a new player joined gets inflated retroactively. We use each
  // gameweek's lockTime as the cutoff, same idea as cupEligibilityCutoff().
  // A registered account only counts toward the pot once it's actually
  // playing — someone who signed up but never entered a single prediction
  // (didn't pay, never intended to play) shouldn't inflate anyone's jackpot.
  // And a week only counts a player once they'd actually started: we use
  // the lockTime of the *first* gameweek they ever have a prediction in,
  // not registeredAt — someone can register early but only start paying
  // and predicting a few weeks later (e.g. Maghull).
  const gwList = gws.gameweeks || [];
  const firstPlayedLockTime = (user) => {
    const preds = user.predictions || {};
    let earliest = null;
    for (const gw of gwList) {
      const played = (gw.matches || []).some(m => preds[m.id]);
      if (!played) continue;
      const t = gw.lockTime ? new Date(gw.lockTime).getTime() : (gw.number ?? Infinity);
      if (earliest === null || t < earliest) earliest = t;
    }
    return earliest;   // null = never entered a single prediction
  };

  const activeUsers = users
    .map(u => ({ user: u, firstPlayed: firstPlayedLockTime(u) }))
    .filter(u => u.firstPlayed !== null);

  const seasonWeeks  = Number(gws.praise?.seasonWeeks ?? 40);
  const playerCount  = activeUsers.length;
  const weeklyBase   = playerCount;
  const totalPot     = playerCount * seasonWeeks;

  const firstPlayedById = {};
  activeUsers.forEach(u => { firstPlayedById[u.user.id] = u.firstPlayed; });

  const playersAsOf = (iso) => {
    if (!iso) return playerCount;
    const cutoff = new Date(iso).getTime();
    return activeUsers.filter(u => u.firstPlayed <= cutoff).length;
  };

  const weekly = [];
  let running = 0;   // banked by weeks nobody won; reset to 0 on every payout
  let runningWeeks = [];   // the weeks making up `running`, for per-player eligibility
  let claimed = 0;

  for (const gw of gws.gameweeks || []) {
    if (!gwInJackpot(gw)) continue;   // no allocation, no winners; scores still count elsewhere
    if (!gameweekPraiseResolved(gw, results, board)) continue;

    // A week's own allocation may be overridden per gameweek; otherwise it is
    // the number of players registered as of that week's lock time.
    const allocation = gw.praise != null ? Number(gw.praise) : playersAsOf(gw.lockTime);
    running += allocation;
    runningWeeks.push({ allocation, lockTime: gw.lockTime });

    const winners = board
      .filter(p => p.perGameweek[gw.id]?.perfect)
      .map(p => ({ id: p.id, name: p.name, displayName: p.displayName }));

    if (winners.length) {
      const pot = running;
      // A winner can only take the slice of the pot from weeks they'd started
      // playing in. Split equally, but cap each winner at their own slice and
      // hand what a capped winner can't take to the uncapped ones.
      const caps = winners.map(w => {
        const fp = firstPlayedById[w.id];
        return runningWeeks
          .filter(rw => !rw.lockTime || fp == null || fp <= new Date(rw.lockTime).getTime())
          .reduce((sum, rw) => sum + rw.allocation, 0);
      });
      const shares = new Array(winners.length).fill(0);
      let left = pot;
      let open = winners.map((_, i) => i);
      while (open.length && left > 1e-9) {
        const each = left / open.length;
        const capped = open.filter(i => caps[i] - shares[i] <= each + 1e-9);
        if (!capped.length) { open.forEach(i => { shares[i] += each; }); left = 0; break; }
        capped.forEach(i => { left -= caps[i] - shares[i]; shares[i] = caps[i]; });
        open = open.filter(i => !capped.includes(i));
      }
      winners.forEach((w, i) => { w.share = Math.round(shares[i] * 100) / 100; });
      let leftover = Math.round((pot - winners.reduce((sum, w) => sum + w.share, 0)) * 100) / 100;
      // Penny drift from splitting three ways isn't a real leftover.
      if (Math.abs(leftover) < 0.05) { winners[winners.length - 1].share = Math.round((winners[winners.length - 1].share + leftover) * 100) / 100; leftover = 0; }
      const paidOut  = winners.reduce((sum, w) => sum + w.share, 0);

      // The leftover is praise from specific weeks, so it stays tied to them:
      // someone who started playing after those weeks can never win it. Each
      // winner is paid out of the weeks they were actually in.
      const wk = runningWeeks.map(rw => ({ ...rw }));
      winners.forEach(w => {
        const fp = firstPlayedById[w.id];
        const mine = wk.filter(rw => !rw.lockTime || fp == null || fp <= new Date(rw.lockTime).getTime());
        const avail = mine.reduce((sum, rw) => sum + rw.allocation, 0);
        if (avail <= 0) return;
        const take = Math.min(w.share, avail);
        mine.forEach(rw => { rw.allocation -= take * (rw.allocation / avail); });
      });
      claimed += paidOut;
      runningWeeks = wk.filter(rw => rw.allocation > 0.005);
      running = runningWeeks.reduce((sum, rw) => sum + rw.allocation, 0);
      weekly.push({
        gameweekId: gw.id, number: gw.number, label: gw.label,
        allocation, pot, winners,
        sharePerWinner: paidOut / winners.length,
        leftover,
        rolledOver: false
      });
    } else {
      weekly.push({
        gameweekId: gw.id, number: gw.number, label: gw.label,
        allocation, pot: running, winners: [],
        sharePerWinner: 0,
        rolledOver: true
      });
    }
  }

  // The jackpot on offer at the next jackpot week: everything banked by
  // previous winnerless weeks plus one week's allocation. If the active week
  // isn't a jackpot week (international, cup) nothing can be won right now,
  // but this is still the figure players are playing towards.
  const offReason = (gw) => {
    const c = new Set((gw?.matches || []).map(m => m.comp));
    return c.has('INTL') ? 'international week' : c.has('CUP') ? 'cup week' : 'not a jackpot week';
  };
  const activeGw          = currentGameweek(gws);
  const jackpotThisWeek   = gwInJackpot(activeGw);
  const offWeekReason     = jackpotThisWeek ? null : offReason(activeGw);

  // Finished weeks that sit outside the jackpot: listed on the Stats page so
  // it's clear they were played, nobody's praise was at stake, and nothing rolled.
  const offWeeks = (gws.gameweeks || [])
    .filter(gw => !gwInJackpot(gw) && gameweekComplete(gw, results))
    .map(gw => ({
      gameweekId: gw.id, number: gw.number, label: gw.label, reason: offReason(gw),
      perfect: board.filter(p => p.perGameweek[gw.id]?.perfect)
        .map(p => ({ id: p.id, name: p.name, displayName: p.displayName }))
    }));
  const currentPot = running + weeklyBase;
  const remaining  = Math.max(0, totalPot - claimed);

  // A player can only win the slice of the pot from weeks they'd started
  // playing in; after a payout the pot restarts and everyone joined is in full.
  const eligibility = activeUsers.map(({ user, firstPlayed }) => {
    const banked = runningWeeks
      .filter(w => !w.lockTime || firstPlayed <= new Date(w.lockTime).getTime())
      .reduce((sum, w) => sum + w.allocation, 0);
    return { id: user.id, name: user.name, displayName: user.displayName,
             amount: banked + weeklyBase };
  });

  // Whatever is never won weekly is split at the end of the season.
  const splits    = SEASON_END_SPLIT;
  const finalRound = (calcCup().rounds || []).filter(r => (r.ties || []).length).at(-1);
  const finalTie   = finalRound && finalRound.ties.length === 1 ? finalRound.ties[0] : null;
  const mostExact = board.length ? Math.max(...board.map(p => p.scorePoints)) : 0;

  const seasonEnd = splits.map(s => {
    let candidates = [];
    if      (s.key === 'league1st' && board[0]) candidates = [board[0]];
    else if (s.key === 'league2nd' && board[1]) candidates = [board[1]];
    else if (s.key === 'league3rd' && board[2]) candidates = [board[2]];
    else if (s.key === 'mostExact') candidates = board.filter(p => p.scorePoints === mostExact && mostExact > 0);
    else if (s.key === 'cupWinner' && finalTie?.winner) candidates = board.filter(p => p.id === finalTie.winner);
    return {
      ...s,
      praise: Math.round(remaining * (s.percent / 100)),
      leaders: candidates.map(p => ({ id: p.id, name: p.name, displayName: p.displayName }))
    };
  });

  return {
    seasonWeeks, playerCount, weeklyBase,
    totalPot, claimed, remaining,
    currentPot, jackpotThisWeek, offWeekReason, offWeeks,
    eligibility,
    weekly,
    seasonEnd
  };
}

app.get('/api/praise', (req, res) => res.json(calcPraise()));

// ── Finances (admin) ───────────────────────────────────────────────────────────
// Praise paid in is a ledger the admin keeps by hand; everything else is
// derived from calcPraise() so it can't drift from the real results. Only
// two things are stored: payments received, and which weekly wins have been
// paid out.

function readFinance() {
  const f = readJSON(FINANCE_FILE, {});
  return { payments: f.payments || [], payouts: f.payouts || {}, plans: f.plans || {} };
}

function calcFinance() {
  const praise  = calcPraise();
  const fin     = readFinance();
  const users   = readJSON(PREDICTIONS_FILE, { users: [] }).users;
  const entry   = praise.seasonWeeks;
  const nameOf  = (u) => u.displayName || u.name;

  const paidBy = {};
  fin.payments.forEach(p => { paidBy[p.userId] = (paidBy[p.userId] || 0) + p.amount; });

  // Weekly payers owe 1 praise per gameweek from their first one through the
  // active one, so their fee grows each week without anyone editing it.
  const gwList = (readGameweeks().gameweeks || []).slice().sort((a, b) => a.number - b.number);
  const cur = currentGameweek({ gameweeks: gwList });
  const weeksJoined = (u) => {
    const first = gwList.find(g => (g.matches || []).some(m => (u.predictions || {})[m.id]));
    if (!first || !cur) return 0;
    return gwList.filter(g => g.number >= first.number && g.number <= cur.number).length;
  };

  const activeIds = new Set(praise.eligibility.map(e => e.id));
  const players = users
    .filter(u => activeIds.has(u.id) || paidBy[u.id])
    .map(u => {
      const plan = fin.plans[u.id] || {};
      const weekly = plan.mode === 'weekly';
      const weeks = weekly ? weeksJoined(u) : null;
      const fee = weekly ? weeks : (Number.isFinite(plan.fee) ? plan.fee : entry);
      const paid = paidBy[u.id] || 0;
      return { id: u.id, name: nameOf(u), mode: weekly ? 'weekly' : 'season', weeks, fee, paid, owing: Math.max(0, fee - paid) };
    })
    .sort((a, b) => a.name.localeCompare(b.name));

  const paidIn = players.reduce((s, p) => s + p.paid, 0);

  const payoutsDue = [];
  praise.weekly.filter(w => w.winners.length).forEach(w =>
    w.winners.forEach(wn => {
      const key = `${w.gameweekId}:${wn.id}`;
      payoutsDue.push({
        key, gameweekId: w.gameweekId, number: w.number, userId: wn.id,
        name: wn.displayName || wn.name, amount: wn.share,
        paid: !!fin.payouts[key], paidAt: fin.payouts[key]?.paidAt || null
      });
    }));
  const paidOut = payoutsDue.filter(p => p.paid).reduce((s, p) => s + p.amount, 0);
  const awarded = payoutsDue.reduce((s, p) => s + p.amount, 0);

  const lateJoiners = praise.eligibility
    .filter(e => e.amount < praise.currentPot)
    .map(e => ({ id: e.id, name: e.displayName || e.name, amount: e.amount }));

  return {
    entryFee: entry, players, paidIn,
    owingTotal: players.reduce((s, p) => s + p.owing, 0),
    potAvailable: paidIn,
    currentPot: praise.currentPot,
    jackpotThisWeek: praise.jackpotThisWeek, offWeekReason: praise.offWeekReason,
    lateJoiners,
    payoutsDue, paidOut, awarded,
    remaining: paidIn - paidOut,
    payments: fin.payments.map(p => ({ ...p, name: nameOf(users.find(u => u.id === p.userId) || { name: '?' }) }))
  };
}

app.get('/api/admin/finance', requireAdmin, (req, res) => res.json(calcFinance()));

app.post('/api/admin/finance/payments', requireAdmin, (req, res) => {
  const { userId, note } = req.body;
  const amount = Number(req.body.amount);
  const users = readJSON(PREDICTIONS_FILE, { users: [] }).users;
  if (!users.some(u => u.id === userId)) return res.status(400).json({ error: 'Unknown player' });
  if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: 'Amount must be above 0' });
  const fin = readFinance();
  fin.payments.push({
    id: crypto.randomUUID(), userId, amount,
    note: String(note || '').slice(0, 120), date: new Date().toISOString()
  });
  writeJSON(FINANCE_FILE, fin);
  res.json(calcFinance());
});

app.post('/api/admin/finance/plan', requireAdmin, (req, res) => {
  const { userId, mode } = req.body;
  const fee = req.body.fee === '' || req.body.fee == null ? null : Number(req.body.fee);
  const users = readJSON(PREDICTIONS_FILE, { users: [] }).users;
  if (!users.some(u => u.id === userId)) return res.status(400).json({ error: 'Unknown player' });
  if (fee !== null && (!Number.isFinite(fee) || fee < 0)) return res.status(400).json({ error: 'Bad fee' });
  const fin = readFinance();
  fin.plans[userId] = { mode: mode === 'weekly' ? 'weekly' : 'season', fee: mode === 'weekly' ? null : fee };
  writeJSON(FINANCE_FILE, fin);
  res.json(calcFinance());
});

app.post('/api/admin/finance/payments/:id', requireAdmin, (req, res) => {
  const amount = Number(req.body.amount);
  if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: 'Amount must be above 0' });
  const fin = readFinance();
  const p = fin.payments.find(x => x.id === req.params.id);
  if (!p) return res.status(404).json({ error: 'No such payment' });
  p.amount = amount;
  writeJSON(FINANCE_FILE, fin);
  res.json(calcFinance());
});

app.delete('/api/admin/finance/payments/:id', requireAdmin, (req, res) => {
  const fin = readFinance();
  fin.payments = fin.payments.filter(p => p.id !== req.params.id);
  writeJSON(FINANCE_FILE, fin);
  res.json(calcFinance());
});

app.post('/api/admin/finance/payouts', requireAdmin, (req, res) => {
  const { gameweekId, userId, paid } = req.body;
  const key = `${gameweekId}:${userId}`;
  if (!calcFinance().payoutsDue.some(p => p.key === key)) return res.status(400).json({ error: 'No such win' });
  const fin = readFinance();
  if (paid) fin.payouts[key] = { paidAt: new Date().toISOString() };
  else delete fin.payouts[key];
  writeJSON(FINANCE_FILE, fin);
  res.json(calcFinance());
});

// ── Position History ───────────────────────────────────────────────────────────
//
// One position snapshot per completed gameweek, recorded the moment that
// week's last result lands — never overwritten afterwards, so this is real
// history rather than "current minus one edit" (which is all the older
// leaderboard-prev.json single snapshot gave us).

function readPositionHistory() {
  return readJSON(POSITION_HISTORY_FILE, { weeks: {} });
}

// Called right after any result is saved/deleted. Records the current
// standings against every gameweek that has just become complete and has no
// snapshot yet. Weeks are assumed to be played in order, so "standings right
// now" is a fair reading of "standings after this week".
function recordPositionHistoryIfComplete(gws, results) {
  const posData = readPositionHistory();
  let changed = false;
  for (const gw of gws.gameweeks || []) {
    if (posData.weeks[gw.id]) continue;
    if (!gameweekComplete(gw, results)) continue;
    const board = calcLeaderboard();
    const positions = {};
    board.forEach((p, i) => { positions[p.id] = i + 1; });
    posData.weeks[gw.id] = positions;
    changed = true;
  }
  if (changed) writeJSON(POSITION_HISTORY_FILE, posData);
}

function calcPositionHistory() {
  const gws   = readGameweeks();
  const board = calcLeaderboard();
  const posData = readPositionHistory();

  const completedIds = (gws.gameweeks || [])
    .slice().sort((a, b) => a.number - b.number)
    .map(g => g.id)
    .filter(id => posData.weeks[id]);
  const lastCompletedId = completedIds[completedIds.length - 1];
  const lastPositions = lastCompletedId ? posData.weeks[lastCompletedId] : null;

  const currentPos = {};
  board.forEach((p, i) => { currentPos[p.id] = i + 1; });

  return board.map(p => {
    const history = completedIds.map(gameweekId => ({
      gameweekId, position: posData.weeks[gameweekId][p.id] ?? null
    }));
    const known = [currentPos[p.id], ...history.map(h => h.position)].filter(x => x != null);
    // Positive movement = moved UP the table (fewer = better), matching the
    // original workbook's up=red/down=blue convention on the frontend.
    const movement = lastPositions && lastPositions[p.id] != null
      ? lastPositions[p.id] - currentPos[p.id]
      : 0;
    return {
      id: p.id, name: p.name, displayName: p.displayName,
      position: currentPos[p.id],
      best: Math.min(...known), worst: Math.max(...known),
      movement, history
    };
  });
}

app.get('/api/position-history', (req, res) => res.json(calcPositionHistory()));

// ── PP Cup ─────────────────────────────────────────────────────────────────────
//
// A cup tie needs no fixture of its own: the "score" is simply each player's
// resultPoints in whichever gameweek the tie is assigned to. A draw is
// resolved by adding a replay gameweek to the tie (see admin Cup tab); until
// then it's flagged needsReplay so admin knows to act on it.

// PP Cup entry cuts off at the first kick-off of the first CUP- or
// INTL-tagged gameweek (chronologically, across every gameweek — past or
// future). Whoever's registered by then is in for good; anyone registering
// after that instant is never eligible, so latecomers can't dodge a tough
// early-round draw by waiting. No such gameweek yet ⇒ no cutoff yet ⇒
// everyone eligible. (International itself has no roster/eligibility —
// this only gates the Cup — but an INTL match still counts toward when
// that cutoff instant fires, same as a CUP one.)
function cupEligibilityCutoff() {
  let earliest = null;
  for (const gw of readGameweeks().gameweeks || []) {
    for (const m of gw.matches || []) {
      if ((m.comp === 'CUP' || m.comp === 'INTL') && m.kickoff) {
        const t = new Date(m.kickoff).getTime();
        if (!isNaN(t) && (earliest === null || t < earliest)) earliest = t;
      }
    }
  }
  return earliest === null ? null : new Date(earliest).toISOString();
}

function isCupEligible(user, cutoffIso) {
  if (!cutoffIso || !user.registeredAt) return true;
  return new Date(user.registeredAt).getTime() < new Date(cutoffIso).getTime();
}

// Byes exist only in Round 1, never again — every round after has to land
// on a clean power of two, or a later round would need a bye too. That
// means the *minority* plays Round 1, not the majority: only enough ties
// to trim the excess above the largest power of two ≤ N, everyone else
// gets a bye. (Round 2 total = ties won + byes = target, always exact —
// see the admin/user discussion this was worked out in.) When byes
// outnumber ties, admin calls this round "PP Cup Qualifier" instead of
// "Round 1" — named after the real FA Cup's qualifying rounds, which thin
// the field the same way before the "first round proper". The PP Cup
// itself starts in January.
function largestPow2LE(n) {
  let p = 1;
  while (p * 2 <= n) p *= 2;
  return p;
}
function round1Shape(n) {
  if (n < 2) return { tieCount: 0, byeCount: 0, name: 'Round 1' };
  const target = largestPow2LE(n);
  const excess = n - target;
  const tieCount = excess === 0 ? Math.floor(n / 2) : excess;
  const byeCount = n - tieCount * 2;
  return { tieCount, byeCount, name: byeCount > tieCount ? 'PP Cup Qualifier' : 'Round 1' };
}

function readCup() { return readJSON(CUP_FILE, { rounds: [] }); }

function calcCup() {
  const cup   = readCup();
  const board = calcLeaderboard();
  const byId  = {};
  board.forEach(p => { byId[p.id] = p; });
  const label = id => id ? (byId[id] ? (byId[id].displayName || byId[id].name) : 'Unknown player') : 'BYE';

  const gwsById = {};
  (readGameweeks().gameweeks || []).forEach(g => { gwsById[g.id] = g; });
  const gwSummary = gwId => {
    const g = gwsById[gwId];
    if (!g) return null;
    const dates = (g.matches || []).map(m => m.date).filter(Boolean).sort();
    return { number: g.number, label: g.label, date: dates[0] || null };
  };

  const rounds = (cup.rounds || []).map(round => {
    const gameweek = gwSummary(round.gameweekId);
    const ties = (round.ties || []).map(tie => {
      if (!tie.playerB) {
        return { ...tie, playerAName: label(tie.playerA), playerBName: 'BYE', bye: true, winner: tie.playerA, winnerName: label(tie.playerA) };
      }
      const weeks = [round.gameweekId, ...(tie.replayGameweekIds || [])];
      let scoreA = null, scoreB = null, winner = null, pending = false, needsReplay = false;
      for (const wk of weeks) {
        const a = byId[tie.playerA]?.perGameweek[wk];
        const b = byId[tie.playerB]?.perGameweek[wk];
        if (!a || !b || a.played === 0 || b.played === 0) { pending = true; scoreA = scoreB = null; break; }
        scoreA = a.resultPoints; scoreB = b.resultPoints;
        if (scoreA !== scoreB) { winner = scoreA > scoreB ? tie.playerA : tie.playerB; break; }
      }
      if (!pending && winner === null && scoreA !== null) needsReplay = true;
      return {
        ...tie,
        playerAName: label(tie.playerA), playerBName: label(tie.playerB),
        scoreA, scoreB, winner, winnerName: winner ? label(winner) : null,
        pending, needsReplay
      };
    });
    return { ...round, gameweek, ties };
  });

  // Lets the public Cup page draw a placeholder bracket (Player 1 v Player 2,
  // …) sized to however many eligible players there are right now, before
  // admin has drawn — let alone entered — a real Round 1. Shape (tie/bye
  // counts, and whether it's a normal Round 1 or a PP Cup Qualifier) comes
  // from round1Shape() so the preview always matches what the draw wheel would
  // actually produce.
  const cutoff = cupEligibilityCutoff();
  const eligibleCount = (readJSON(PREDICTIONS_FILE, { users: [] }).users || [])
    .filter(u => isCupEligible(u, cutoff)).length;
  const preview = round1Shape(eligibleCount);

  return {
    rounds, eligibleCount,
    previewRoundName: preview.name,
    previewTieCount: preview.tieCount,
    previewByeCount: preview.byeCount
  };
}

app.get('/api/cup', (req, res) => res.json(calcCup()));

// The raw, editable structure (ids only, no computed scores) — what the
// admin Cup tab loads into its form.
app.get('/api/admin/cup', requireAdmin, (req, res) => res.json(readCup()));

app.post('/api/admin/cup', requireAdmin, (req, res) => {
  const rounds = req.body.rounds;
  if (!Array.isArray(rounds)) return res.status(400).json({ error: 'rounds array required' });
  writeJSON(CUP_FILE, { rounds });
  scheduleExcelSync();
  res.json({ success: true });
});

// ── International League ────────────────────────────────────────────────────────
//
// A simple side league, not a knockout and not groups — same accrual as the
// main Rankings table (1 point per correct result, a separate point per
// exact scoreline), just totalled over international-tagged gameweeks only.
// Nothing to configure: admin tags a gameweek's matches comp:"INTL" (same
// Fixtures panel as any other week) and this table picks it up automatically,
// same as the main leaderboard needs no setup beyond publishing gameweeks.
function calcInternationalLeague() {
  const users   = readJSON(PREDICTIONS_FILE, { users: [] }).users;
  const results = readJSON(RESULTS_FILE,     { results: {} }).results || {};
  const gws     = readGameweeks();

  // Which gameweeks fed the table — just enough to show players when each
  // batch of INTL fixtures counted, since the table itself has no dates.
  const fixtureWeeks = [];
  for (const gw of gws.gameweeks || []) {
    const intlMatches = (gw.matches || []).filter(m => m.comp === 'INTL');
    if (!intlMatches.length) continue;
    fixtureWeeks.push({
      id: gw.id, number: gw.number, label: gw.label,
      dates: [...new Set(intlMatches.map(m => m.date).filter(Boolean))].sort()
    });
  }
  fixtureWeeks.sort((a, b) => a.number - b.number);

  const table = users.map(user => {
    const preds = user.predictions || {};
    let resultPoints = 0, scorePoints = 0, played = 0;

    for (const gw of gws.gameweeks || []) {
      for (const m of gw.matches || []) {
        if (m.comp !== 'INTL') continue;
        const result = results[m.id];
        if (!result || !result.played) continue;
        played++;
        const pred = preds[m.id];
        if (!pred) continue;
        if (Math.sign(result.home - result.away) === Math.sign(pred.home - pred.away)) resultPoints++;
        if (pred.home === result.home && pred.away === result.away) scorePoints++;
      }
    }

    return {
      id: user.id, name: user.name, displayName: user.displayName || user.name,
      resultPoints, scorePoints, played
    };
  }).sort((a, b) =>
    b.resultPoints - a.resultPoints || b.scorePoints - a.scorePoints || a.name.localeCompare(b.name)
  );

  return { table, fixtureWeeks };
}

app.get('/api/international-league', (req, res) => res.json(calcInternationalLeague()));

// ── Excel mirror ───────────────────────────────────────────────────────────────
//
// The website is the calculation engine; this workbook is a generated,
// always-current mirror of what it already computes — see excel.js and
// CLAUDE.md for why the cells are values rather than formulas.

function buildExcelState() {
  const gws     = readGameweeks();
  const results = readJSON(RESULTS_FILE, { results: {} }).results || {};
  const resolvedGws = {
    ...gws,
    gameweeks: (gws.gameweeks || []).map(gw => ({ ...gw, complete: gameweekComplete(gw, results) }))
  };
  return {
    users: readJSON(PREDICTIONS_FILE, { users: [] }).users,
    gws: resolvedGws,
    board: calcLeaderboard(),
    positionHistory: calcPositionHistory(),
    cup: calcCup(),
    intl: calcInternationalLeague()
  };
}

initExcelSync(buildExcelState, EXCEL_FILE);

app.get('/api/admin/export-xlsx', requireAdmin, (req, res) => {
  if (!fs.existsSync(EXCEL_FILE)) {
    scheduleExcelSync();
    return res.status(202).json({ error: 'Workbook is being generated for the first time — try again in a few seconds.' });
  }
  res.download(EXCEL_FILE, 'PremPick240-League.xlsx');
});

// ── Profile ────────────────────────────────────────────────────────────────────

app.get('/api/profile/:userId', (req, res) => {
  const data  = readJSON(PREDICTIONS_FILE, { users: [] });
  const user  = data.users.find(u => u.id === req.params.userId);
  if (!user) return res.status(404).json({ error: 'User not found' });
  const board = calcLeaderboard();
  const rank  = board.findIndex(u => u.id === req.params.userId) + 1;
  const entry = board.find(u => u.id === req.params.userId) || {};
  const posHistory = calcPositionHistory().find(p => p.id === req.params.userId);
  res.json({
    id: user.id, name: user.name,
    displayName: user.displayName || user.name,
    bio: user.bio || '', avatar: user.avatar || null,
    isAdmin: !!user.isAdmin,
    joinedAt: user.registeredAt,
    inviteCode: user.inviteCode || null,
    stats: {
      totalPoints:        entry.resultPoints       || 0,
      rank, totalPlayers: board.length,
      correctResults:     entry.resultPoints       || 0,
      correctScores:      entry.scorePoints        || 0,
      predictionsEntered: entry.predictionsEntered || 0,
      bestPosition:       posHistory?.best  ?? rank,
      worstPosition:      posHistory?.worst ?? rank
    },
    matchPoints: entry.matchPoints || {}
  });
});

app.post('/api/profile/:userId/update', (req, res) => {
  const { password, displayName, bio } = req.body;
  const data = readJSON(PREDICTIONS_FILE, { users: [] });
  const user = data.users.find(u => u.id === req.params.userId);
  if (!user) return res.status(404).json({ error: 'User not found' });
  if (!checkPassword(password, user)) return res.status(401).json({ error: 'Incorrect password.' });
  const cleanName = sanitise(displayName, 30);
  if (!cleanName) return res.status(400).json({ error: 'Display name required.' });
  user.displayName = cleanName;
  if (bio !== undefined) user.bio = sanitise(String(bio), 200);
  writeJSON(PREDICTIONS_FILE, data);
  res.json({ success: true });
});

app.post('/api/profile/:userId/avatar', (req, res) => {
  const { password, avatar } = req.body;
  const data = readJSON(PREDICTIONS_FILE, { users: [] });
  const user = data.users.find(u => u.id === req.params.userId);
  if (!user) return res.status(404).json({ error: 'User not found' });
  if (!checkPassword(password, user)) return res.status(401).json({ error: 'Incorrect password.' });
  if (!avatar || !/^data:image\/(jpeg|png|gif|webp);base64,/.test(avatar))
    return res.status(400).json({ error: 'Invalid image format. Please use JPEG, PNG, GIF or WebP.' });
  if (avatar.length > 250_000)
    return res.status(400).json({ error: 'Image too large — please use a smaller photo.' });
  user.avatar = avatar;
  writeJSON(PREDICTIONS_FILE, data);
  res.json({ success: true });
});

// ── Change password ────────────────────────────────────────────────────────────

app.post('/api/users/:userId/change-password', (req, res) => {
  const { currentPassword, newPassword } = req.body;
  const data = readJSON(PREDICTIONS_FILE, { users: [] });
  const user = data.users.find(u => u.id === req.params.userId);
  if (!user) return res.status(404).json({ error: 'User not found' });
  if (!checkPassword(currentPassword, user)) return res.status(401).json({ error: 'Current password incorrect.' });
  if (!newPassword || newPassword.length < 8) return res.status(400).json({ error: 'New password must be at least 8 characters.' });
  setPassword(user, newPassword);
  writeJSON(PREDICTIONS_FILE, data);
  res.json({ success: true });
});

// ── Reset predictions ──────────────────────────────────────────────────────────

app.post('/api/predictions/:userId/reset', (req, res) => {
  const { password } = req.body;
  const data = readJSON(PREDICTIONS_FILE, { users: [] });
  const user = data.users.find(u => u.id === req.params.userId);
  if (!user) return res.status(404).json({ error: 'User not found' });
  if (!checkPassword(password, user)) return res.status(401).json({ error: 'Incorrect password.' });
  user.predictions = {};
  user.lastUpdated = new Date().toISOString();
  writeJSON(PREDICTIONS_FILE, data);
  res.json({ success: true });
});

// ── Delete user ────────────────────────────────────────────────────────────────

app.delete('/api/users/:userId', (req, res) => {
  const { password } = req.body;
  const data = readJSON(PREDICTIONS_FILE, { users: [] });
  const idx  = data.users.findIndex(u => u.id === req.params.userId);
  if (idx === -1) return res.status(404).json({ error: 'User not found' });
  if (!checkPassword(password, data.users[idx])) return res.status(401).json({ error: 'Incorrect password.' });
  destroyAllSessions(data.users[idx].id);
  data.users.splice(idx, 1);
  writeJSON(PREDICTIONS_FILE, data);
  res.json({ success: true });
});

// ── Admin: delete any user ──────────────────────────────────────────────────────

app.delete('/api/admin/users/:userId', requireAdmin, (req, res) => {
  const data = readJSON(PREDICTIONS_FILE, { users: [] });
  const idx  = data.users.findIndex(u => u.id === req.params.userId);
  if (idx === -1) return res.status(404).json({ error: 'User not found' });
  if (data.users[idx].isAdmin) return res.status(403).json({ error: 'Cannot remove the admin account.' });
  destroyAllSessions(data.users[idx].id);
  data.users.splice(idx, 1);
  writeJSON(PREDICTIONS_FILE, data);
  res.json({ success: true });
});

// ── Global error handler (returns JSON for all unhandled route errors) ─────────

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error('Unhandled server error:', err);
  res.status(500).json({ error: 'An unexpected server error occurred. Please try again.' });
});

// ── Start ──────────────────────────────────────────────────────────────────────

app.listen(PORT, () => {
  console.log(`⚽  PremPick240 running at http://localhost:${PORT}`);
  if (!emailEnabled) console.log('⚠️   Email not configured — set RESEND_API_KEY (recommended) or GMAIL_USER + GMAIL_APP_PASSWORD to enable password reset.');
  loadSessions();
  seedGameweeks();
  seedAdminAccount();
  seedAccessCodes();
});
