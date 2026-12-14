'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const helmet = require('helmet');
const { rateLimit } = require('express-rate-limit');
const multer = require('multer');
const { v2: cloudinary } = require('cloudinary');
const axios = require('axios');
const { Telegraf } = require('telegraf');
const { z } = require('zod');
const cron = require('node-cron');
const notifications = require('./notificationService');

const app = express();
const DATA_FILE = path.join(__dirname, 'data.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
const BACKUP_DIR = path.join(__dirname, 'backups');
const PORT = Number(process.env.PORT || 10000);
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const AUTH_MAX_AGE = Number(process.env.TELEGRAM_AUTH_MAX_AGE_SECONDS || 900);
const allowedMediaHosts = new Set((process.env.ALLOWED_MEDIA_HOSTS || 'res.cloudinary.com').split(',').map(v => v.trim()).filter(Boolean));
const completedRequests = new Map();
const processingRequests = new Set();
const adminSessions = new Map();
const ADMIN_SESSION_AGE = 60 * 60 * 1000;
let writeQueue = Promise.resolve();

function logSafeError(context, error) {
  console.error(context, {
    name: error?.name,
    code: error?.code,
    status: error?.response?.status,
    description: error?.response?.data?.description,
    message: error?.response?.data?.description || error?.message || 'Erreur inconnue'
  });
}

if (process.env.TRUST_PROXY) app.set('trust proxy', Number(process.env.TRUST_PROXY));

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET
});

app.disable('x-powered-by');
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", 'https://telegram.org'],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:', 'https://res.cloudinary.com'],
      mediaSrc: ["'self'", 'https://res.cloudinary.com'],
      connectSrc: ["'self'"],
      objectSrc: ["'none'"],
      baseUri: ["'none'"],
      formAction: ["'self'"],
      frameAncestors: ['https://web.telegram.org', 'https://*.telegram.org']
    }
  },
  referrerPolicy: { policy: 'no-referrer' },
  hsts: { maxAge: 31_536_000, includeSubDomains: true }
}));
app.use(express.json({ limit: '100kb', strict: true }));
app.use((req, res, next) => {
  if (/^\/admin(?:-[a-z]+)?\.(?:html|js|css)$/.test(req.path) && !/^\/admin-login\.(?:html|js|css)$/.test(req.path)) return requireAdmin(req, res, next);
  next();
});
app.use(express.static(PUBLIC_DIR, { index: false, etag: true, maxAge: '1h', dotfiles: 'deny' }));

const apiLimiter = rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: 'draft-8', legacyHeaders: false });
const orderLimiter = rateLimit({ windowMs: 10 * 60_000, limit: 8, standardHeaders: 'draft-8', legacyHeaders: false });
const adminLimiter = rateLimit({ windowMs: 15 * 60_000, limit: 30, standardHeaders: 'draft-8', legacyHeaders: false });
const loginLimiter = rateLimit({ windowMs: 15 * 60_000, limit: 8, standardHeaders: 'draft-8', legacyHeaders: false });
app.use('/api', apiLimiter);

const holidayContestRules = `Les fêtes arrivent bientôt, nous vous avons organisé un petit concours de fin d’année 🎅🎁

Les règles sont simples :

🥇 La première place sera donnée à la personne qui a dépensé le plus ce mois-ci.
👉 Valeur : 80

🥈 La seconde place sera donnée à la personne qui aura passé le plus de commandes ce mois-ci.
👉 Valeur : 50

🥉 La troisième personne sera tirée au sort parmi toutes les commandes effectuées entre le 1/12 et le 25/12.
👉 Valeur : 30

Le concours prend effet le 1er décembre et le tirage au sort aura lieu le 25/12 👀

Les lots seront à récupérer au plus tard en janvier.

Bonne chance 🍀`;

function loadData() {
  const parsed = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  return {
    products: Array.isArray(parsed.products) ? parsed.products : [],
    shop_settings: parsed.shop_settings || {},
    concours: {
      active: parsed.concours?.active ?? true,
      description: parsed.concours?.description || holidayContestRules
    },
    orderCounter: Number.isSafeInteger(parsed.orderCounter) ? parsed.orderCounter : 1000,
    scheduledMessages: parsed.scheduledMessages || { opening: null, closing: null },
    orders: Array.isArray(parsed.orders) ? parsed.orders : [],
    financeEntries: Array.isArray(parsed.financeEntries) ? parsed.financeEntries : [],
    activityLog: Array.isArray(parsed.activityLog) ? parsed.activityLog : [],
    adminSettings: {
      minimumDelivery: Number(parsed.adminSettings?.minimumDelivery ?? 50),
      shopEnabled: parsed.adminSettings?.shopEnabled !== false,
      maintenanceMessage: String(parsed.adminSettings?.maintenanceMessage || 'La boutique est momentanément indisponible.'),
      openingMessage: String(parsed.adminSettings?.openingMessage || `LA BOUTIQUE EST OUVERTE! 🛍️\n\nTu peux passer ta commande de 2 manières :\n\n1️⃣ En validant ton panier sur le site @svrshop_bot\n2️⃣ Directement avec nous sur @SVR_TOV\n\n⏰ Horaires: 14:00 - 00:00`),
      closingMessage: String(parsed.adminSettings?.closingMessage || `LA BOUTIQUE EST FERMÉE! 🌙\n\n⏰ Horaires: 14:00 - 00:00\n\nMerci à tous et bonne soirée! 💙`)
    }
  };
}

function addActivity(data, action, detail) {
  data.activityLog ||= [];
  data.activityLog.push({ id: crypto.randomUUID(), createdAt: new Date().toISOString(), action, detail });
  if (data.activityLog.length > 2000) data.activityLog = data.activityLog.slice(-2000);
}

function saveDataAtomic(data) {
  writeQueue = writeQueue.then(async () => {
    const temp = `${DATA_FILE}.${process.pid}.${crypto.randomUUID()}.tmp`;
    await fs.promises.writeFile(temp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    await fs.promises.rename(temp, DATA_FILE);
  });
  return writeQueue;
}

function safeEqualText(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function parseCookies(req) {
  const decode = value => { try { return decodeURIComponent(value); } catch { return ''; } };
  return Object.fromEntries(String(req.get('cookie') || '').split(';').map(part => part.trim()).filter(Boolean).map(part => { const index = part.indexOf('='); return [decode(index < 0 ? part : part.slice(0, index)), decode(index < 0 ? '' : part.slice(index + 1))]; }));
}

function secureCookie(req) {
  return req.secure || req.get('x-forwarded-proto') === 'https' || process.env.NODE_ENV === 'production';
}

function cookieHeader(name, value, req, options = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`, 'Path=/', `Max-Age=${Math.floor(ADMIN_SESSION_AGE / 1000)}`, 'SameSite=Strict'];
  if (options.httpOnly) parts.push('HttpOnly');
  if (secureCookie(req)) parts.push('Secure');
  return parts.join('; ');
}

function requireAdmin(req, res, next) {
  const token = parseCookies(req).svr_admin_session;
  const session = token ? adminSessions.get(token) : null;
  if (!session || session.expiresAt <= Date.now()) {
    if (token) adminSessions.delete(token);
    if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Session administrateur expirée' });
    return res.redirect(302, `/admin/login?next=${encodeURIComponent(req.originalUrl)}`);
  }
  session.expiresAt = Date.now() + ADMIN_SESSION_AGE;
  req.adminSession = session;
  res.append('Set-Cookie', cookieHeader('svr_admin_session', token, req, { httpOnly: true }));
  res.append('Set-Cookie', cookieHeader('svr_admin_csrf', session.csrfToken, req));
  res.set('Cache-Control', 'no-store');
  next();
}

function requireAdminCsrf(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const cookieToken = parseCookies(req).svr_admin_csrf;
  const headerToken = req.get('x-csrf-token');
  if (!cookieToken || !headerToken || !req.adminSession || !safeEqualText(cookieToken, headerToken) || !safeEqualText(headerToken, req.adminSession.csrfToken)) return res.status(403).json({ error: 'Protection CSRF invalide' });
  next();
}

function verifyTelegramInitData(initData) {
  if (!BOT_TOKEN || typeof initData !== 'string' || initData.length > 8192) throw new Error('Authentification Telegram absente');
  const params = new URLSearchParams(initData);
  const receivedHash = params.get('hash');
  const authDate = Number(params.get('auth_date'));
  if (!receivedHash || !Number.isSafeInteger(authDate)) throw new Error('Authentification Telegram invalide');
  params.delete('hash');
  const dataCheckString = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  const expectedHash = crypto.createHmac('sha256', secret).update(dataCheckString).digest('hex');
  if (!safeEqualText(receivedHash, expectedHash)) throw new Error('Signature Telegram invalide');
  const age = Math.floor(Date.now() / 1000) - authDate;
  if (age < -30 || age > AUTH_MAX_AGE) throw new Error('Authentification Telegram expirée');
  let user;
  try { user = JSON.parse(params.get('user') || 'null'); } catch { user = null; }
  if (!user || !Number.isSafeInteger(user.id)) throw new Error('Utilisateur Telegram invalide');
  return user;
}

function requireTelegram(req, res, next) {
  try {
    req.telegramUser = verifyTelegramInitData(req.get('x-telegram-init-data') || '');
    next();
  } catch (error) {
    res.status(401).json({ success: false, error: error.message });
  }
}

async function isChannelMember(userId) {
  if (!process.env.CHANNEL_ID) return true;
  const response = await axios.post(
    `https://api.telegram.org/bot${BOT_TOKEN}/getChatMember`,
    { chat_id: process.env.CHANNEL_ID, user_id: userId },
    { timeout: 10_000 }
  );
  return ['member', 'administrator', 'creator'].includes(response.data?.result?.status);
}

function scheduleDailyMessages() {
  const chatId = process.env.SCHEDULED_CHAT_ID;
  if (!chatId) {
    console.warn('Messages programmés désactivés : SCHEDULED_CHAT_ID absent');
    return;
  }

  async function deletePreviousMessage(data, key) {
    const messageId = data.scheduledMessages?.[key];
    if (!messageId) return;

    try {
      await notifications.deleteTelegramMessage(chatId, messageId);
      console.log(`Ancien message supprimé : ${key}`);
    } catch (error) {
      logSafeError(`Suppression impossible : ${key}`, error);
    }

    data.scheduledMessages[key] = null;
  }

  async function publishMessage({ message, name, deleteKey, saveKey }) {
    try {
      const data = loadData();
      data.scheduledMessages ||= { opening: null, closing: null };

      await deletePreviousMessage(data, deleteKey);
      const sentMessage = await notifications.sendTelegramMessage(chatId, message);
      data.scheduledMessages[saveKey] = sentMessage.message_id;
      await saveDataAtomic(data);
      console.log(`Message programmé envoyé : ${name}`);
    } catch (error) {
      logSafeError(`Échec du message programmé : ${name}`, error);
    }
  }

  cron.schedule('0 14 * * *', async () => {
    await publishMessage({
      name: 'ouverture-14h',
      deleteKey: 'closing',
      saveKey: 'opening',
      message: loadData().adminSettings.openingMessage
    });
  }, {
    timezone: 'Europe/Paris',
    noOverlap: true,
    name: 'ouverture-14h'
  });

  cron.schedule('0 0 * * *', async () => {
    await publishMessage({
      name: 'fermeture-minuit',
      deleteKey: 'opening',
      saveKey: 'closing',
      message: loadData().adminSettings.closingMessage
    });
  }, {
    timezone: 'Europe/Paris',
    noOverlap: true,
    name: 'fermeture-minuit'
  });

  console.log('Messages quotidiens programmés avec suppression automatique');
}

function isAllowedMediaUrl(value) {
  if (value === '' || value == null) return true;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && allowedMediaHosts.has(url.hostname);
  } catch { return false; }
}

const productSchema = z.object({
  id: z.union([z.string().min(1).max(80), z.number().int().nonnegative()]),
  name: z.string().trim().min(1).max(120),
  category: z.enum(['WEED', 'HASH', 'EXTRA']),
  micron: z.enum(['', '73u', '90u', '120u']).optional(),
  texture: z.enum(['', 'CASSANT', 'GRAS']).optional(),
  description: z.string().max(5000).default(''),
  tariffs: z.string().trim().min(3).max(1000),
  costTariffs: z.string().max(1000).optional().default(''),
  promoTariffs: z.string().max(1000).optional().default(''),
  stock: z.union([z.enum(['En stock', 'Stock limité', 'Rupture de stock']), z.number().int().nonnegative()]),
  stockUnit: z.enum(['grams', 'units']).optional().default('units'),
  stockQuantity: z.number().nonnegative().max(1_000_000).optional(),
  image: z.string().refine(isAllowedMediaUrl, 'URL image interdite'),
  gallery: z.array(z.string().refine(isAllowedMediaUrl, 'URL galerie interdite')).max(20).default([]),
  videos: z.array(z.string().refine(isAllowedMediaUrl, 'URL vidéo interdite')).max(10).default([]),
  createdAt: z.string().max(60).optional(),
  tariffsLabel: z.string().max(20).optional(),
  allowCustomPrice: z.boolean().optional(),
  isNew: z.boolean().optional(),
  newUntil: z.string().max(20).optional()
}).strict();

const saveSchema = z.object({
  products: z.array(productSchema).max(500),
  shop_settings: z.object({
    opening_time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
    closing_time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
    closed_days: z.array(z.string().max(20)).max(7),
    timezone: z.string().max(80)
  }).strict(),
  concours: z.object({
    active: z.boolean(),
    description: z.string().max(10_000)
  }).strict().optional()
}).strict();

const orderSchema = z.object({
  items: z.array(z.object({
    productId: z.union([z.string().min(1).max(80), z.number().int().nonnegative()]),
    mode: z.literal('tariff'),
    size: z.number().positive().max(10_000),
    quantity: z.number().int().min(1).max(20)
  }).strict()).min(1).max(30),
  deliveryOption: z.enum(['sur_place', 'livraison']),
  timeSlot: z.enum(['14:00 - 15:00','15:00 - 16:00','16:00 - 17:00','17:00 - 18:00','18:00 - 19:00','19:00 - 20:00','20:00 - 21:00','21:00 - 22:00','22:00 - 23:00','23:00 - 00:00'])
}).strict();

const manualOrderSchema = z.object({
  customerName: z.string().trim().min(1).max(120),
  telegramUsername: z.string().trim().max(64).optional().default(''),
  items: orderSchema.shape.items,
  deliveryOption: orderSchema.shape.deliveryOption,
  timeSlot: orderSchema.shape.timeSlot,
  finalTotal: z.number().positive().max(100_000).optional()
}).strict();

const financeEntrySchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('recharge'),
    productName: z.string().trim().min(1).max(120),
    costPrice: z.number().positive().max(100_000),
    salePrice: z.number().positive().max(100_000)
  }).strict(),
  z.object({
    type: z.literal('salary'),
    label: z.string().trim().min(1).max(120),
    amount: z.number().positive().max(100_000)
  }).strict()
]);

const stockUpdateSchema = z.object({
  products: z.array(z.object({
    id: z.union([z.string().min(1).max(80), z.number().int().nonnegative()]),
    stockUnit: z.enum(['grams', 'units']),
    stockQuantity: z.number().nonnegative().max(1_000_000)
  }).strict()).min(1).max(500)
}).strict();

const managementSettingsSchema = z.object({
  minimumDelivery: z.number().nonnegative().max(10_000),
  shopEnabled: z.boolean(),
  maintenanceMessage: z.string().trim().min(1).max(500),
  openingMessage: z.string().trim().min(1).max(4000),
  closingMessage: z.string().trim().min(1).max(4000)
}).strict();

const orderManagementSchema = z.object({
  status: z.enum(['new', 'confirmed', 'preparing', 'ready', 'completed', 'cancelled']),
  internalNote: z.string().max(1000).default('')
}).strict();

function parseTariffs(product) {
  const parseNumericValue = value => Number.parseFloat(String(value ?? '').trim().replace(',', '.'));
  const promo = new Map();
  for (const entry of String(product.promoTariffs || '').split('|').filter(Boolean)) {
    const [rawSize, rawPrice] = entry.split('=');
    const size = parseNumericValue(rawSize);
    const price = parseNumericValue(rawPrice);
    if (size > 0 && price > 0) promo.set(size, price);
  }
  return String(product.tariffs).split('|').map(entry => {
    const [rawSize, rawPrice] = entry.split('=');
    const size = parseNumericValue(rawSize);
    const normalPrice = parseNumericValue(rawPrice);
    if (!(size > 0 && normalPrice > 0)) throw new Error(`Tarif invalide pour ${product.name}`);
    return { size, price: promo.get(size) || normalPrice };
  }).sort((a, b) => a.size - b.size);
}

function buildTrustedOrder(input, products, adminSettings = {}) {
  const items = input.items.map(requested => {
    const product = products.find(p => String(p.id) === String(requested.productId));
    if (!product || product.stock === 'Rupture de stock' || product.stock === 0) throw new Error('Produit indisponible');
    const tariffs = parseTariffs(product);
    const tariff = tariffs.find(t => Math.abs(t.size - requested.size) < 0.0001);
    if (!tariff) throw new Error('Tarif inexistant');
    const price = tariff.price;
    const grams = tariff.size;
    const requestedStock = tariff.size * requested.quantity;
    if (Number.isFinite(product.stockQuantity) && requestedStock > product.stockQuantity) throw new Error('Stock insuffisant');
    return { id: product.id, name: product.name, category: product.category, price, grams, quantity: requested.quantity };
  });
  const total = items.reduce((sum, item) => sum + item.price * item.quantity, 0);
  if (input.deliveryOption === 'livraison' && total < Number(adminSettings.minimumDelivery ?? 50)) throw new Error('Minimum de livraison non atteint');
  return { items, total: Math.round(total * 100) / 100, deliveryOption: input.deliveryOption, timeSlot: input.timeSlot };
}

function refreshProductStockStatus(product) {
  if (!Number.isFinite(product.stockQuantity)) return;
  if (product.stockQuantity <= 0) product.stock = 'Rupture de stock';
  else if (product.stockUnit === 'grams' && product.stockQuantity < 50) product.stock = 'Stock limité';
  else product.stock = 'En stock';
}

function applyStockMovement(products, items) {
  for (const item of items) {
    const product = products.find(value => String(value.id) === String(item.id));
    if (!product || !Number.isFinite(product.stockQuantity)) continue;
    product.stockQuantity = Math.max(0, Math.round((product.stockQuantity - item.grams * item.quantity) * 100) / 100);
    refreshProductStockStatus(product);
  }
}

function restoreStockMovement(products, items) {
  for (const item of items) {
    const product = products.find(value => String(value.id) === String(item.id));
    if (!product || !Number.isFinite(product.stockQuantity)) continue;
    product.stockQuantity = Math.round((product.stockQuantity + Number(item.grams) * Number(item.quantity)) * 100) / 100;
    refreshProductStockStatus(product);
  }
}

const parisDayFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit'
});
const parisMonthFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit'
});

function dayKey(value) { return parisDayFormatter.format(new Date(value)); }
function monthKey(value) { return parisMonthFormatter.format(new Date(value)); }
function startOfRollingDays(days) { return new Date(Date.now() - (days - 1) * 86_400_000); }
function sumOrders(orders) { return Math.round(orders.reduce((sum, order) => sum + Number(order.total || 0), 0) * 100) / 100; }

function sumFinance(entries, type) {
  return Math.round(entries.filter(entry => entry.type === type).reduce((sum, entry) => sum + Number(entry.type === 'recharge' ? entry.costPrice : entry.amount), 0) * 100) / 100;
}

function financialTotals(orders, entries) {
  const revenue = sumOrders(orders);
  const materials = sumFinance(entries, 'recharge');
  const salaries = sumFinance(entries, 'salary');
  return { revenue, materials, salaries, netProfit: Math.round((revenue - materials - salaries) * 100) / 100 };
}

function buildStatistics(orders, financeEntries, period) {
  const now = new Date();
  const today = dayKey(now);
  const periods = { week: 7, month: 30, year: 365 };
  const days = periods[period] || periods.week;
  const selected = orders.filter(order => new Date(order.createdAt) >= startOfRollingDays(days));
  const selectedFinance = financeEntries.filter(entry => new Date(entry.createdAt) >= startOfRollingDays(days));
  const labels = [];
  const revenue = [], materials = [], salaries = [], profit = [];

  function addChartPoint(periodOrders, periodFinance) {
    const totals = financialTotals(periodOrders, periodFinance);
    revenue.push(totals.revenue); materials.push(totals.materials); salaries.push(totals.salaries); profit.push(totals.netProfit);
  }

  if (period === 'year') {
    for (let offset = 11; offset >= 0; offset -= 1) {
      const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - offset, 1));
      const key = monthKey(date);
      labels.push(new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', month: 'short' }).format(date));
      addChartPoint(orders.filter(order => monthKey(order.createdAt) === key), financeEntries.filter(entry => monthKey(entry.createdAt) === key));
    }
  } else {
    const points = period === 'month' ? 30 : 7;
    for (let offset = points - 1; offset >= 0; offset -= 1) {
      const date = new Date(now.getTime() - offset * 86_400_000);
      const key = dayKey(date);
      labels.push(new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', day: '2-digit', month: 'short' }).format(date));
      addChartPoint(orders.filter(order => dayKey(order.createdAt) === key), financeEntries.filter(entry => dayKey(entry.createdAt) === key));
    }
  }

  return {
    summary: {
      today: sumOrders(orders.filter(order => dayKey(order.createdAt) === today)),
      week: sumOrders(orders.filter(order => new Date(order.createdAt) >= startOfRollingDays(7))),
      month: sumOrders(orders.filter(order => new Date(order.createdAt) >= startOfRollingDays(30))),
      year: sumOrders(orders.filter(order => new Date(order.createdAt) >= startOfRollingDays(365)))
    },
    selectedSummary: financialTotals(selected, selectedFinance),
    chart: { labels, revenue, materials, salaries, profit },
    orders: selected.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)),
    financeEntries: selectedFinance.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
  };
}

app.post('/api/admin/login', loginLimiter, (req, res) => {
  const username = typeof req.body?.username === 'string' ? req.body.username : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  const expectedUser = process.env.ADMIN_USERNAME || '';
  const expectedPassword = process.env.ADMIN_PASSWORD || '';
  if (!expectedUser || !expectedPassword || !safeEqualText(username, expectedUser) || !safeEqualText(password, expectedPassword)) return res.status(401).json({ error: 'Identifiants invalides' });
  const sessionToken = crypto.randomBytes(32).toString('base64url');
  const csrfToken = crypto.randomBytes(32).toString('base64url');
  adminSessions.set(sessionToken, { username, csrfToken, expiresAt: Date.now() + ADMIN_SESSION_AGE });
  res.set('Set-Cookie', [cookieHeader('svr_admin_session', sessionToken, req, { httpOnly: true }), cookieHeader('svr_admin_csrf', csrfToken, req)]);
  res.json({ success: true, expiresIn: ADMIN_SESSION_AGE / 1000 });
});

app.use('/api/admin', requireAdmin, requireAdminCsrf);

app.post('/api/admin/logout', (req, res) => {
  const token = parseCookies(req).svr_admin_session;
  if (token) adminSessions.delete(token);
  const expired = `Path=/; Max-Age=0; SameSite=Strict${secureCookie(req) ? '; Secure' : ''}`;
  res.set('Set-Cookie', [`svr_admin_session=; HttpOnly; ${expired}`, `svr_admin_csrf=; ${expired}`]);
  res.json({ success: true });
});

setInterval(() => {
  const now = Date.now();
  for (const [token, session] of adminSessions) if (session.expiresAt <= now) adminSessions.delete(token);
}, 15 * 60_000).unref();

app.get('/', (_req, res) => res.sendFile(path.join(PUBLIC_DIR, 'index.html')));
app.get('/admin/login', (_req, res) => res.sendFile(path.join(PUBLIC_DIR, 'admin-login.html')));
app.get('/admin', adminLimiter, requireAdmin, (_req, res) => res.sendFile(path.join(PUBLIC_DIR, 'admin.html')));
app.get('/admin/statistics', adminLimiter, requireAdmin, (_req, res) => res.sendFile(path.join(PUBLIC_DIR, 'admin-stats.html')));
app.get('/admin/stocks', adminLimiter, requireAdmin, (_req, res) => res.sendFile(path.join(PUBLIC_DIR, 'admin-stocks.html')));
app.get('/admin/management', adminLimiter, requireAdmin, (_req, res) => res.sendFile(path.join(PUBLIC_DIR, 'admin-management.html')));

app.get('/api/catalog', requireTelegram, (_req, res) => {
  const data = loadData();
  res.set('Cache-Control', 'private, no-store');
  res.json({ products: data.products, shop_settings: { ...data.shop_settings, minimum_delivery: data.adminSettings.minimumDelivery, shop_enabled: data.adminSettings.shopEnabled, maintenance_message: data.adminSettings.maintenanceMessage }, concours: data.concours });
});

app.get('/api/admin/data', adminLimiter, requireAdmin, (_req, res) => res.json(loadData()));
app.get('/api/admin/stats', adminLimiter, requireAdmin, (req, res) => {
  const period = ['week', 'month', 'year'].includes(req.query.period) ? req.query.period : 'week';
  const data = loadData();
  res.json(buildStatistics(data.orders, data.financeEntries, period));
});

app.get('/api/admin/stocks', adminLimiter, requireAdmin, (_req, res) => {
  const data = loadData();
  const since = startOfRollingDays(30);
  const recentOrders = data.orders.filter(order => new Date(order.createdAt) >= since);
  const products = data.products.map(product => {
    let sold30d = 0;
    let revenue30d = 0;
    let orderCount30d = 0;
    for (const order of recentOrders) {
      const matching = order.items.filter(item => String(item.id) === String(product.id));
      if (!matching.length) continue;
      orderCount30d += 1;
      for (const item of matching) {
        sold30d += Number(item.grams) * Number(item.quantity);
        revenue30d += Number(item.price) * Number(item.quantity);
      }
    }
    const configured = Number.isFinite(product.stockQuantity);
    const low = configured && product.stockUnit === 'grams' && product.stockQuantity > 0 && product.stockQuantity < 50;
    const out = configured && product.stockQuantity <= 0;
    const daysCover = configured && sold30d > 0 ? Math.round((product.stockQuantity / sold30d) * 30) : null;
    let recommendation = 'Stock stable';
    let priority = 10;
    if (!configured) { recommendation = 'Stock à configurer'; priority = 95; }
    else if (out) { recommendation = 'Racheter immédiatement'; priority = 100; }
    else if (low) { recommendation = 'Presque à sec'; priority = 90; }
    else if (sold30d === 0) { recommendation = 'Aucune vente récente'; priority = 0; }
    else if (daysCover != null && daysCover <= 14) { recommendation = 'Réapprovisionnement prioritaire'; priority = 75; }
    else if (daysCover != null && daysCover <= 30) { recommendation = 'Réapprovisionnement à prévoir'; priority = 55; }
    return { id: product.id, name: product.name, image: product.image, category: product.category, stockUnit: product.stockUnit || 'units', stockQuantity: configured ? product.stockQuantity : null, stock: product.stock, sold30d: Math.round(sold30d * 100) / 100, revenue30d: Math.round(revenue30d * 100) / 100, orderCount30d, daysCover, low, out, recommendation, priority };
  });
  res.json({ products, summary: { configured: products.filter(p => p.stockQuantity != null).length, low: products.filter(p => p.low).length, out: products.filter(p => p.out).length, noSales: products.filter(p => p.sold30d === 0).length } });
});

app.put('/api/admin/stocks', adminLimiter, requireAdmin, async (req, res, next) => {
  try {
    const input = stockUpdateSchema.parse(req.body);
    const data = loadData();
    for (const update of input.products) {
      const product = data.products.find(item => String(item.id) === String(update.id));
      if (!product) continue;
      product.stockUnit = update.stockUnit;
      product.stockQuantity = Math.round(update.stockQuantity * 100) / 100;
      refreshProductStockStatus(product);
    }
    addActivity(data, 'Stocks mis à jour', `${input.products.length} produit(s)`);
    await saveDataAtomic(data);
    res.json({ success: true });
  } catch (error) { next(error); }
});

app.get('/api/admin/management', adminLimiter, requireAdmin, async (_req, res, next) => {
  try {
    const data = loadData();
    const clientMap = new Map();
    for (const order of data.orders) {
      const user = order.telegramUser || {};
      const key = user.id ? `id:${user.id}` : `name:${user.username || user.firstName || 'inconnu'}`;
      const client = clientMap.get(key) || { id: user.id || null, username: user.username || null, name: user.firstName || null, orders: 0, totalSpent: 0, lastOrderAt: null, favoriteProducts: new Map() };
      client.orders += 1;
      client.totalSpent += Number(order.total || 0);
      if (!client.lastOrderAt || new Date(order.createdAt) > new Date(client.lastOrderAt)) client.lastOrderAt = order.createdAt;
      for (const item of order.items || []) client.favoriteProducts.set(item.name, (client.favoriteProducts.get(item.name) || 0) + Number(item.quantity || 0));
      clientMap.set(key, client);
    }
    const clients = [...clientMap.values()].map(client => ({ ...client, totalSpent: Math.round(client.totalSpent * 100) / 100, favoriteProduct: [...client.favoriteProducts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || '—', favoriteProducts: undefined })).sort((a, b) => b.totalSpent - a.totalSpent);
    await fs.promises.mkdir(BACKUP_DIR, { recursive: true, mode: 0o700 });
    const backups = (await fs.promises.readdir(BACKUP_DIR)).filter(name => /^backup-\d{8}-\d{6}\.json$/.test(name)).sort().reverse();
    res.json({ orders: [...data.orders].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)), clients, settings: data.adminSettings, activity: [...data.activityLog].reverse().slice(0, 300), backups });
  } catch (error) { next(error); }
});

app.patch('/api/admin/orders/:id', adminLimiter, requireAdmin, async (req, res, next) => {
  try {
    const input = orderManagementSchema.parse(req.body);
    const data = loadData();
    const order = data.orders.find(item => String(item.id) === String(req.params.id));
    if (!order) return res.status(404).json({ error: 'Commande introuvable' });
    const previous = order.status || 'new';
    if (previous === 'cancelled' && input.status !== 'cancelled') return res.status(400).json({ error: 'Une commande annulée ne peut pas être réactivée' });
    if (input.status === 'cancelled' && previous !== 'cancelled') restoreStockMovement(data.products, order.items || []);
    order.status = input.status;
    order.internalNote = input.internalNote;
    order.updatedAt = new Date().toISOString();
    addActivity(data, 'Commande modifiée', `#${order.id} : ${previous} → ${input.status}`);
    await saveDataAtomic(data);
    res.json({ success: true, order });
  } catch (error) { next(error); }
});

app.put('/api/admin/settings', adminLimiter, requireAdmin, async (req, res, next) => {
  try {
    const settings = managementSettingsSchema.parse(req.body);
    const data = loadData();
    data.adminSettings = settings;
    addActivity(data, 'Paramètres modifiés', `Boutique ${settings.shopEnabled ? 'ouverte' : 'désactivée'}, livraison minimum ${settings.minimumDelivery}€`);
    await saveDataAtomic(data);
    res.json({ success: true });
  } catch (error) { next(error); }
});

function csvCell(value) { const text = String(value ?? ''); return `"${text.replaceAll('"', '""')}"`; }
app.get('/api/admin/export', adminLimiter, requireAdmin, (req, res) => {
  const data = loadData();
  let rows;
  if (req.query.type === 'finance') rows = [['Date','Type','Détail','Montant'], ...data.financeEntries.map(entry => [entry.createdAt, entry.type, entry.productName || entry.label, entry.costPrice || entry.amount])];
  else if (req.query.type === 'stocks') rows = [['Produit','Unité','Quantité','État'], ...data.products.map(product => [product.name, product.stockUnit || '', product.stockQuantity ?? '', product.stock])];
  else rows = [['Commande','Date','Client','Produits','Total','Statut'], ...data.orders.map(order => [order.id, order.createdAt, order.telegramUser?.username || order.telegramUser?.firstName || '', (order.items || []).map(item => item.name).join(' | '), order.total, order.status || 'new'])];
  res.type('text/csv').set('Content-Disposition', `attachment; filename="svr-${req.query.type || 'orders'}.csv"`).send(`\uFEFF${rows.map(row => row.map(csvCell).join(';')).join('\n')}`);
});

app.post('/api/admin/backups', adminLimiter, requireAdmin, async (_req, res, next) => {
  try {
    await fs.promises.mkdir(BACKUP_DIR, { recursive: true, mode: 0o700 });
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    const filename = `backup-${stamp}.json`;
    await fs.promises.copyFile(DATA_FILE, path.join(BACKUP_DIR, filename));
    const data = loadData(); addActivity(data, 'Sauvegarde créée', filename); await saveDataAtomic(data);
    res.status(201).json({ success: true, filename });
  } catch (error) { next(error); }
});

app.get('/api/admin/backups/:name', adminLimiter, requireAdmin, (req, res) => {
  if (!/^backup-\d{8}-\d{6}\.json$/.test(req.params.name)) return res.status(400).json({ error: 'Sauvegarde invalide' });
  res.download(path.join(BACKUP_DIR, req.params.name));
});

app.post('/api/admin/finance', adminLimiter, requireAdmin, async (req, res, next) => {
  try {
    const input = financeEntrySchema.parse(req.body);
    const data = loadData();
    const entry = { id: crypto.randomUUID(), createdAt: new Date().toISOString(), ...input };
    if (entry.type === 'recharge') {
      entry.netMargin = Math.round((entry.salePrice - entry.costPrice) * 100) / 100;
      entry.growthPercentage = Math.round(((entry.salePrice - entry.costPrice) / entry.costPrice) * 10_000) / 100;
    }
    data.financeEntries.push(entry);
    addActivity(data, entry.type === 'recharge' ? 'Recharge ajoutée' : 'Salaire ajouté', entry.type === 'recharge' ? `${entry.productName} — ${entry.costPrice}€` : `${entry.label} — ${entry.amount}€`);
    if (data.financeEntries.length > 5000) data.financeEntries = data.financeEntries.slice(-5000);
    await saveDataAtomic(data);
    res.status(201).json({ success: true, entry });
  } catch (error) { next(error); }
});

app.post('/api/admin/orders', adminLimiter, requireAdmin, async (req, res, next) => {
  try {
    const input = manualOrderSchema.parse(req.body);
    const data = loadData();
    const trusted = buildTrustedOrder(input, data.products, data.adminSettings);
    data.orderCounter += 1;
    const order = {
      id: data.orderCounter,
      createdAt: new Date().toISOString(),
      source: 'manual',
      status: 'new',
      telegramUser: { id: null, username: input.telegramUsername.replace(/^@/, '') || null, firstName: input.customerName },
      items: trusted.items,
      total: input.finalTotal ?? trusted.total,
      deliveryOption: trusted.deliveryOption,
      timeSlot: trusted.timeSlot
    };
    data.orders.push(order);
    applyStockMovement(data.products, trusted.items);
    addActivity(data, 'Commande manuelle ajoutée', `#${order.id} — ${input.customerName} — ${order.total}€`);
    if (data.orders.length > 5000) data.orders = data.orders.slice(-5000);
    await saveDataAtomic(data);
    res.status(201).json({ success: true, order });
  } catch (error) { next(error); }
});

app.put('/api/admin/data', adminLimiter, requireAdmin, async (req, res, next) => {
  try {
    const input = saveSchema.parse(req.body);
    const oldData = loadData();
    const nextData = { ...oldData, ...input };
    nextData.products.forEach(refreshProductStockStatus);
    addActivity(nextData, 'Catalogue mis à jour', `${nextData.products.length} produit(s)`);
    await saveDataAtomic(nextData);
    res.json({ success: true });
  } catch (error) { next(error); }
});

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024, files: 1, fields: 5 },
  fileFilter: (_req, file, cb) => cb(null, ['image/jpeg','image/png','image/webp','video/mp4','video/quicktime'].includes(file.mimetype))
});

app.post('/api/admin/upload', adminLimiter, requireAdmin, upload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Fichier absent ou type interdit' });
    const result = await new Promise((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream({ folder: 'svr-shop', resource_type: 'auto' }, (error, value) => error ? reject(error) : resolve(value));
      stream.end(req.file.buffer);
    });
    res.json({ success: true, url: result.secure_url });
  } catch (error) { next(error); }
});

app.post('/api/order', orderLimiter, requireTelegram, async (req, res, next) => {
  let requestKey;
  try {
    const idempotencyKey = req.get('idempotency-key');
    if (!idempotencyKey || !/^[A-Za-z0-9_-]{16,100}$/.test(idempotencyKey)) return res.status(400).json({ error: 'Clé d’idempotence invalide' });
    requestKey = `${req.telegramUser.id}:${idempotencyKey}`;
    if (completedRequests.has(requestKey)) return res.json(completedRequests.get(requestKey));
    if (processingRequests.has(requestKey)) return res.status(409).json({ error: 'Commande déjà en cours' });
    processingRequests.add(requestKey);

    if (!await isChannelMember(req.telegramUser.id)) {
      processingRequests.delete(requestKey);
      return res.status(403).json({ error: 'Adhésion au canal requise' });
    }

    const input = orderSchema.parse(req.body);
    const data = loadData();
    if (!data.adminSettings.shopEnabled) throw new Error('Boutique fermée');
    const order = buildTrustedOrder(input, data.products, data.adminSettings);
    data.orderCounter += 1;
    const orderNumber = data.orderCounter;
    const e = notifications.escapeTelegramHtml;
    const itemsText = order.items.map(item => {
      const formattedQuantity = Number(item.grams).toString();
      const unit = item.category === 'WEED' || item.category === 'HASH' ? ' gr' : '';
      return `• <b>${e(item.name)}</b> — ${formattedQuantity}${unit} × ${item.quantity} = ${(item.price * item.quantity).toFixed(2)}€`;
    }).join('\n');
    const telegramId = req.telegramUser.id;
    const displayLabel = req.telegramUser.username
      ? `@${e(req.telegramUser.username)}`
      : e(req.telegramUser.first_name || `Utilisateur ${telegramId}`);
    const displayName = `<a href="tg://user?id=${telegramId}">${displayLabel}</a>`;
    const delivery = order.deliveryOption === 'sur_place' ? 'Sur place' : 'Livraison';
    const message = `<b>📦 Commande #${orderNumber}</b>\n\n<b>Client :</b> ${displayName}\n<b>ID Telegram :</b> <code>${telegramId}</code>\n<b>Articles :</b>\n${itemsText}\n\n<b>Total :</b> ${order.total.toFixed(2)}€\n<b>Créneau :</b> ${e(order.timeSlot)}\n<b>Type :</b> ${delivery}`;
    await notifications.sendTelegramMessage(process.env.OWNER_TELEGRAM_ID, message);
    if (process.env.MY_TELEGRAM_ID && process.env.MY_TELEGRAM_ID !== process.env.OWNER_TELEGRAM_ID) await notifications.sendTelegramMessage(process.env.MY_TELEGRAM_ID, message);
    data.orders.push({
      id: orderNumber,
      createdAt: new Date().toISOString(),
      status: 'new',
      telegramUser: {
        id: telegramId,
        username: req.telegramUser.username || null,
        firstName: req.telegramUser.first_name || null
      },
      items: order.items,
      total: order.total,
      deliveryOption: order.deliveryOption,
      timeSlot: order.timeSlot
    });
    applyStockMovement(data.products, order.items);
    if (data.orders.length > 5000) data.orders = data.orders.slice(-5000);
    await saveDataAtomic(data);
    const response = { success: true, orderNumber };
    completedRequests.set(requestKey, response);
    setTimeout(() => completedRequests.delete(requestKey), 30 * 60_000).unref();
    processingRequests.delete(requestKey);
    res.status(201).json(response);
  } catch (error) {
    if (requestKey) processingRequests.delete(requestKey);
    next(error);
  }
});

app.use((_req, res) => res.status(404).json({ error: 'Ressource introuvable' }));
app.use((error, _req, res, _next) => {
  logSafeError('Erreur HTTP', error);
  if (error instanceof z.ZodError) return res.status(400).json({ error: 'Données invalides', fields: error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message })) });
  if (error instanceof multer.MulterError) return res.status(400).json({ error: 'Upload invalide' });
  const safeErrors = new Set(['Boutique fermée','Produit indisponible','Stock insuffisant','Tarif inexistant','Tarif invalide','Montant personnalisé interdit','Montant personnalisé hors limites','Minimum de livraison non atteint']);
  res.status(safeErrors.has(error.message) ? 400 : 500).json({ error: safeErrors.has(error.message) ? error.message : 'Erreur interne' });
});

let bot;
if (BOT_TOKEN) {
  bot = new Telegraf(BOT_TOKEN);
  const shopButton = { reply_markup: { inline_keyboard: [[{ text: '🛍️ Ouvrir la boutique', web_app: { url: process.env.SITE_URL } }]] } };
  bot.start(ctx => ctx.reply('Bienvenue. Ouvre la boutique avec le bouton sécurisé ci-dessous.', shopButton));
  bot.command('id', ctx => ctx.reply(`Ton Telegram ID est : ${ctx.from.id}`));
  bot.command('shop', ctx => ctx.reply('Ouvre la boutique.', shopButton));
  bot.catch(error => logSafeError('Erreur bot Telegram', error));
  bot.launch({ dropPendingUpdates: true }).catch(error => logSafeError('Démarrage bot impossible', error));
}

scheduleDailyMessages();

const server = app.listen(PORT, () => console.log(`Serveur démarré sur le port ${PORT}`));
function shutdown(signal) {
  console.log(`${signal}: arrêt en cours`);
  if (bot) bot.stop(signal);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.once('SIGTERM', () => shutdown('SIGTERM'));
process.once('SIGINT', () => shutdown('SIGINT'));
