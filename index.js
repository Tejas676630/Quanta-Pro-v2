/**
 * QuantaPro v2 — Full-Stack Server
 * Node.js + Express backend
 */

'use strict';

// ── Load .env file when running locally ──────────────────────────────────────
try {
  const _fs = require('fs'), _path = require('path');
  const envPath = _path.join(__dirname, '../.env');
  if (_fs.existsSync(envPath)) require('dotenv').config({ path: envPath });
} catch (_) { /* dotenv not installed — fine in prod */ }

const express = require('express');
const cors    = require('cors');
const path    = require('path');
const crypto  = require('crypto');
const https   = require('https');
const fs      = require('fs');

// ── ENV — ALL vars defined first, before any helper references them ───────────
const GEMINI_API_KEY        = process.env.GEMINI_API_KEY        || '';
const STRIPE_SECRET_KEY     = process.env.STRIPE_SECRET_KEY     || '';
const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || '';
const STRIPE_PRO_PRICE      = process.env.STRIPE_PRO_PRICE      || 'price_XXXXXX';
const STRIPE_ELITE_PRICE    = process.env.STRIPE_ELITE_PRICE    || 'price_YYYYYY';
const JWT_SECRET            = process.env.JWT_SECRET            || 'change-me-in-prod-' + crypto.randomBytes(8).toString('hex');
const PORT                  = parseInt(process.env.PORT || '3000', 10);
const BASE_URL              = process.env.BASE_URL              || `http://localhost:${PORT}`;
const ADMIN_KEY             = process.env.ADMIN_KEY             || '';

// ── DB shim ───────────────────────────────────────────────────────────────────
const DB_PATH = process.env.DB_PATH ||
  (process.env.RAILWAY_ENVIRONMENT || process.env.RENDER
    ? '/tmp/qp_db.json'
    : path.join(__dirname, 'db.json'));

let _db = { users: {}, sessions: {}, usage: {} };
if (fs.existsSync(DB_PATH)) {
  try { _db = JSON.parse(fs.readFileSync(DB_PATH, 'utf8')); } catch (_) {}
}
function saveDB() {
  try { fs.writeFileSync(DB_PATH, JSON.stringify(_db, null, 2)); }
  catch (e) { console.warn('DB write failed:', e.message); }
}

// ── helpers ───────────────────────────────────────────────────────────────────
function sha256(str) { return crypto.createHash('sha256').update(str).digest('hex'); }

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.pbkdf2Sync(password, salt + JWT_SECRET, 100000, 64, 'sha512').toString('hex');
  return `pbkdf2:${salt}:${hash}`;
}
function verifyPassword(password, stored) {
  if (stored.startsWith('pbkdf2:')) {
    const [, salt, hash] = stored.split(':');
    return crypto.pbkdf2Sync(password, salt + JWT_SECRET, 100000, 64, 'sha512').toString('hex') === hash;
  }
  return stored === sha256(password + JWT_SECRET);
}
function randToken(n = 32) { return crypto.randomBytes(n).toString('hex'); }
function todayKey()        { return new Date().toISOString().slice(0, 10); }

const TIER_LIMITS = { free: 5, pro: 200, elite: 99999 };

// ── Express app ───────────────────────────────────────────────────────────────
const app = express();

// CORS — allow all origins
app.use(cors({ origin: '*', methods: ['GET','POST','PUT','DELETE','OPTIONS'], allowedHeaders: ['Content-Type','Authorization','X-Admin-Key'] }));
app.options('*', cors());

// Stripe webhook MUST get raw body — mount before express.json()
app.use('/api/billing/webhook', express.raw({ type: 'application/json' }));

// All other routes: generous JSON limit for large AI payloads
app.use(express.json({ limit: '2mb' }));

// Static frontend
app.use(express.static(path.join(__dirname, '../public')));

// ── health ────────────────────────────────────────────────────────────────────
app.get('/api/health', (_req, res) => {
  res.json({ ok: true, gemini: !!GEMINI_API_KEY, ts: Date.now() });
});

// ── auth middleware ───────────────────────────────────────────────────────────
function authMiddleware(req, res, next) {
  const token = (req.headers.authorization || '').replace('Bearer ', '').trim();
  if (!token) return res.status(401).json({ error: 'Missing token' });
  const session = _db.sessions[token];
  if (!session) return res.status(401).json({ error: 'Invalid or expired token' });
  req.user = _db.users[session.email];
  if (!req.user) return res.status(401).json({ error: 'User not found' });
  next();
}

// ── auth routes ───────────────────────────────────────────────────────────────
app.post('/api/auth/register', (req, res) => {
  const { email, password, name } = req.body;
  if (!email || !password) return res.status(400).json({ error: 'email and password required' });
  if (_db.users[email]) return res.status(409).json({ error: 'Email already registered' });

  const user = {
    email, name: name || email.split('@')[0],
    passwordHash: hashPassword(password),
    tier: ['palecha.tejas@gmail.com'].includes(email) ? 'elite' : 'free',
    stripeCustomerId: null, createdAt: new Date().toISOString(),
  };
  _db.users[email] = user;
  const token = randToken();
  _db.sessions[token] = { email, createdAt: Date.now() };
  saveDB();
  res.json({ token, user: publicUser(user) });
});

app.post('/api/auth/login', (req, res) => {
  const { email, password } = req.body;
  const user = _db.users[email];
  if (!user || !verifyPassword(password, user.passwordHash))
    return res.status(401).json({ error: 'Invalid credentials' });
  const token = randToken();
  _db.sessions[token] = { email, createdAt: Date.now() };
  saveDB();
  res.json({ token, user: publicUser(user) });
});

app.get('/api/auth/me', authMiddleware, (req, res) => {
  const usageKey = `${req.user.email}:${todayKey()}`;
  const used = _db.usage[usageKey] || 0;
  const limit = TIER_LIMITS[req.user.tier] || 5;
  res.json({ user: publicUser(req.user), used, limit, remaining: Math.max(0, limit - used) });
});

app.post('/api/auth/logout', authMiddleware, (req, res) => {
  const token = (req.headers.authorization || '').replace('Bearer ', '').trim();
  delete _db.sessions[token];
  saveDB();
  res.json({ ok: true });
});

function publicUser(u) {
  return { email: u.email, name: u.name, tier: u.tier, createdAt: u.createdAt };
}

// ── usage tracking ────────────────────────────────────────────────────────────
const OWNER_EMAILS = ['palecha.tejas@gmail.com'];

function checkAndIncrementUsage(user) {
  const key = `${user.email}:${todayKey()}`;
  if (OWNER_EMAILS.includes(user.email)) {
    _db.usage[key] = (_db.usage[key] || 0) + 1; saveDB();
    return { allowed: true, used: _db.usage[key], limit: 999999 };
  }
  const used = _db.usage[key] || 0, limit = TIER_LIMITS[user.tier] || 5;
  if (used >= limit) return { allowed: false, used, limit };
  _db.usage[key] = used + 1; saveDB();
  return { allowed: true, used: used + 1, limit };
}

// ── Gemini proxy ──────────────────────────────────────────────────────────────
app.post('/api/gemini/chat', authMiddleware, async (req, res) => {
  const usage = checkAndIncrementUsage(req.user);
  if (!usage.allowed)
    return res.status(429).json({ error: 'daily_limit_reached',
      message: `You've used all ${usage.limit} reports today on the ${req.user.tier} plan.`,
      used: usage.used, limit: usage.limit, upgrade: `${BASE_URL}/upgrade` });

  if (!GEMINI_API_KEY)
    return res.status(500).json({ error: 'GEMINI_API_KEY not configured on server.' });

  const { messages, system, maxTokens = 5000 } = req.body;
  if (!messages) return res.status(400).json({ error: 'messages required' });

  const safeTokens = Math.min(maxTokens, req.user.tier === 'elite' ? 8192 : 5500);
  const geminiBody = {
    contents: messages.map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
    generationConfig: { maxOutputTokens: safeTokens, temperature: 0.3 },
  };
  if (system) geminiBody.systemInstruction = { parts: [{ text: system }] };

  const model = 'gemini-2.0-flash';
  try {
    const r = await proxyPost('generativelanguage.googleapis.com',
      `/v1beta/models/${model}:generateContent?key=${GEMINI_API_KEY}`, geminiBody);

    if (r.error) return res.status(502).json({ error: 'Gemini API error', detail: r.error.message });

    const cand = r.candidates?.[0];
    const text = cand?.content?.parts?.map(p => p.text).join('') || '';
    const pTok = r.usageMetadata?.promptTokenCount || 0;
    const oTok = r.usageMetadata?.candidatesTokenCount || 0;

    res.json({
      id: `gemini-${Date.now()}`, object: 'chat.completion', model,
      choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: cand?.finishReason?.toLowerCase() || 'stop' }],
      usage: { prompt_tokens: pTok, completion_tokens: oTok, total_tokens: pTok + oTok },
      _usage: { used: usage.used, limit: usage.limit },
    });
  } catch (err) {
    console.error('Gemini proxy error:', err);
    res.status(502).json({ error: 'Gemini upstream error', detail: err.message });
  }
});

// ── Yahoo Finance proxy ───────────────────────────────────────────────────────
app.get('/api/yf/quote', authMiddleware, async (req, res) => {
  const { symbol } = req.query;
  if (!symbol) return res.status(400).json({ error: 'symbol required' });
  try {
    res.json(await proxyGet('query1.finance.yahoo.com', `/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=6mo`));
  } catch (err) { res.status(502).json({ error: 'Yahoo Finance error', detail: err.message }); }
});

app.get('/api/yf/summary', authMiddleware, async (req, res) => {
  const { symbol } = req.query;
  if (!symbol) return res.status(400).json({ error: 'symbol required' });
  try {
    res.json(await proxyGet('query2.finance.yahoo.com',
      `/v10/finance/quoteSummary/${encodeURIComponent(symbol)}?modules=summaryDetail,defaultKeyStatistics,financialData,assetProfile`));
  } catch (err) { res.status(502).json({ error: 'Yahoo Finance error', detail: err.message }); }
});

// ── Billing plans ─────────────────────────────────────────────────────────────
app.get('/api/billing/plans', (_req, res) => {
  res.json([
    { id: 'free',  name: 'Free',  price: 0,    currency: 'INR', period: null,    reports: 5,
      features: ['5 reports/day','Full analysis modes','Chat follow-up','Yahoo Finance data'] },
    { id: 'pro',   name: 'Pro',   price: 999,  currency: 'INR', period: 'month', stripePrice: STRIPE_PRO_PRICE, reports: 200,
      features: ['200 reports/day','All Free features','Portfolio watchlist','Email PDF export','Priority support'] },
    { id: 'elite', name: 'Elite', price: 3999, currency: 'INR', period: 'month', stripePrice: STRIPE_ELITE_PRICE, reports: 'Unlimited',
      features: ['Unlimited reports','All Pro features','API access (coming soon)','Custom branding','Dedicated support'] },
  ]);
});

app.post('/api/billing/checkout', authMiddleware, async (req, res) => {
  if (!STRIPE_SECRET_KEY) return res.status(503).json({ error: 'Stripe not configured.' });
  const priceId = { pro: STRIPE_PRO_PRICE, elite: STRIPE_ELITE_PRICE }[req.body.planId];
  if (!priceId) return res.status(400).json({ error: 'Invalid plan' });
  try {
    const s = await stripePost('/v1/checkout/sessions', {
      mode: 'subscription', payment_method_types: ['card'],
      line_items: [{ price: priceId, quantity: 1 }],
      customer_email: req.user.email,
      success_url: `${BASE_URL}/upgrade-success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${BASE_URL}/upgrade`,
      metadata: { userEmail: req.user.email, plan: req.body.planId },
    });
    res.json({ url: s.url });
  } catch (err) { res.status(502).json({ error: 'Stripe error', detail: err.message }); }
});

app.post('/api/billing/portal', authMiddleware, async (req, res) => {
  if (!STRIPE_SECRET_KEY) return res.status(503).json({ error: 'Stripe not configured' });
  if (!req.user.stripeCustomerId) return res.status(400).json({ error: 'No active subscription found' });
  try {
    const p = await stripePost('/v1/billing_portal/sessions', { customer: req.user.stripeCustomerId, return_url: `${BASE_URL}/` });
    res.json({ url: p.url });
  } catch (err) { res.status(502).json({ error: 'Stripe portal error', detail: err.message }); }
});

app.post('/api/billing/webhook', (req, res) => {
  if (!STRIPE_WEBHOOK_SECRET) return res.status(503).json({ error: 'Stripe webhook secret not configured.' });
  let event;
  try { event = stripeConstructEvent(req.body, req.headers['stripe-signature'], STRIPE_WEBHOOK_SECRET); }
  catch (err) { return res.status(400).send(`Webhook Error: ${err.message}`); }

  if (event.type === 'checkout.session.completed') {
    const { metadata, customer_email, customer } = event.data.object;
    const email = metadata?.userEmail || customer_email;
    if (email && metadata?.plan && _db.users[email]) {
      _db.users[email].tier = metadata.plan;
      _db.users[email].stripeCustomerId = customer;
      saveDB(); console.log(`✅ Upgraded ${email} → ${metadata.plan}`);
    }
  }
  if (event.type === 'customer.subscription.deleted') {
    const user = Object.values(_db.users).find(u => u.stripeCustomerId === event.data.object.customer);
    if (user) { user.tier = 'free'; saveDB(); console.log(`⬇️  Downgraded ${user.email} → free`); }
  }
  res.json({ received: true });
});

// ── Admin ─────────────────────────────────────────────────────────────────────
app.get('/api/admin/stats', (req, res) => {
  if (!ADMIN_KEY || req.headers['x-admin-key'] !== ADMIN_KEY) return res.status(403).json({ error: 'Forbidden' });
  const users = Object.values(_db.users);
  const byTier = users.reduce((a, u) => { a[u.tier] = (a[u.tier] || 0) + 1; return a; }, {});
  const today = todayKey();
  const todayUse = Object.entries(_db.usage).filter(([k]) => k.endsWith(today)).reduce((s, [, v]) => s + v, 0);
  res.json({ totalUsers: users.length, byTier, totalReportsToday: todayUse,
    recentUsers: users.slice(-10).map(u => ({ email: u.email, tier: u.tier, createdAt: u.createdAt })) });
});

// SPA fallback
app.get('*', (_req, res) => res.sendFile(path.join(__dirname, '../public/index.html')));

// ── HTTP helpers ──────────────────────────────────────────────────────────────
function proxyPost(host, urlPath, body, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = https.request(
      { hostname: host, path: urlPath, method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), ...extraHeaders } },
      r => { let d = ''; r.on('data', c => d += c); r.on('end', () => { try { resolve(JSON.parse(d)); } catch (_) { reject(new Error(`Non-JSON from ${host}: ${d.slice(0,200)}`)); } }); }
    );
    req.on('error', reject); req.write(payload); req.end();
  });
}

function proxyGet(host, urlPath) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      { hostname: host, path: urlPath, method: 'GET', headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' } },
      r => { let d = ''; r.on('data', c => d += c); r.on('end', () => { try { resolve(JSON.parse(d)); } catch (_) { reject(new Error(`Non-JSON from ${host}`)); } }); }
    );
    req.on('error', reject); req.end();
  });
}

function stripePost(urlPath, params) {
  const body = new URLSearchParams(flattenParams(params)).toString();
  return new Promise((resolve, reject) => {
    const req = https.request(
      { hostname: 'api.stripe.com', path: urlPath, method: 'POST',
        headers: { Authorization: `Bearer ${STRIPE_SECRET_KEY}`, 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) } },
      r => { let d = ''; r.on('data', c => d += c); r.on('end', () => { const j = JSON.parse(d); if (j.error) reject(new Error(j.error.message)); else resolve(j); }); }
    );
    req.on('error', reject); req.write(body); req.end();
  });
}

function flattenParams(obj, prefix = '') {
  return Object.entries(obj).reduce((acc, [key, val]) => {
    const k = prefix ? `${prefix}[${key}]` : key;
    if (val && typeof val === 'object' && !Array.isArray(val)) Object.assign(acc, flattenParams(val, k));
    else if (Array.isArray(val)) val.forEach((item, i) => typeof item === 'object' ? Object.assign(acc, flattenParams(item, `${k}[${i}]`)) : (acc[`${k}[${i}]`] = item));
    else acc[k] = val;
    return acc;
  }, {});
}

function stripeConstructEvent(payload, sig, secret) {
  const p = sig.split(',').reduce((a, s) => { const [k,v] = s.split('='); a[k]=v; return a; }, {});
  const expected = crypto.createHmac('sha256', secret).update(`${p.t}.${payload}`).digest('hex');
  if (expected !== p.v1) throw new Error('Webhook signature mismatch');
  return JSON.parse(payload);
}

// ── Global error handlers — keep the process alive ────────────────────────────
process.on('unhandledRejection', reason => console.error('Unhandled rejection:', reason));
process.on('uncaughtException',  err    => console.error('Uncaught exception:', err));

// Express error middleware
// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  console.error('Express error:', err);
  res.status(500).json({ error: 'Internal server error', detail: err.message });
});

// ── Start ─────────────────────────────────────────────────────────────────────
app.listen(PORT, '0.0.0.0', () => {
  console.log(`
  ╔══════════════════════════════════════════╗
  ║   QuantaPro v2 running on port ${PORT}      ║
  ╠══════════════════════════════════════════╣
  ║   GEMINI_API_KEY    : ${GEMINI_API_KEY     ? '✅ configured'            : '❌ MISSING'}                  ║
  ║   STRIPE_SECRET_KEY : ${STRIPE_SECRET_KEY  ? '✅ set'                   : '⚠️  not set (payments off)'  } ║
  ║   JWT_SECRET        : ${process.env.JWT_SECRET ? '✅ from env'          : '⚠️  random (set in prod!)'   } ║
  ╚══════════════════════════════════════════╝
  `);
});
