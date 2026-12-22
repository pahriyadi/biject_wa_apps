const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const config = require('./src/config');
const {
  initDb,
  closeDb,
  getPool,
  slugify,
  currentPeriodYM,
  getTenantWithPlan,
  isTenantActive,
  getUsage,
  logMessage,
  generateInvoiceCode,
  generateUniqueTenantSlug,
  getPlatformSetting,
  setPlatformSetting,
  getActiveShippingPartners,
  getAiConfig,
  getSiteSettings,
  getSystemSettings,
  getGoogleAuthConfig,
} = require('./src/db');
const { createIpRateLimiter } = require('./src/rateLimit');
const {
  hashPassword,
  verifyPassword,
  setSessionCookie,
  clearSessionCookie,
  getSessionFromReq,
  requireAuth,
  requireSuperAdmin,
  requireTenant,
} = require('./src/auth');
const {
  startTenantSession,
  stopTenantSession,
  getSessionStatus,
  getActiveSessionCount,
  sendManualMessage,
  restoreExistingSessions,
  shutdownAllSessions,
} = require('./src/tenantManager');
const {
  getAdminWaStatus,
  startAdminWaSession,
  stopAdminWaSession,
  sendAdminWaMessage,
  restoreAdminWaSession,
} = require('./src/adminWa');
const { handleIncomingMessage } = require('./src/aiEngine');
const { saveBase64Image, removeUploadedFile } = require('./src/uploads');

const app = express();
const router = express.Router();

app.disable('x-powered-by');
app.set('trust proxy', 1);

// Global HTTP security headers
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; font-src 'self' data:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
  );
  next();
});

// Lightweight same-origin CSRF protection for state-changing API requests
app.use((req, res, next) => {
  const isMutating = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method);
  if (!isMutating || !req.path.includes('/api/')) return next();
  const origin = req.headers.origin;
  if (origin) {
    try {
      const originHost = new URL(origin).host;
      const reqHost = req.headers['x-forwarded-host'] || req.headers.host;
      if (reqHost && originHost !== reqHost) {
        return res.status(403).json({ error: 'Permintaan lintas origin ditolak.' });
      }
    } catch {
      return res.status(403).json({ error: 'Origin tidak valid.' });
    }
  }
  return next();
});

app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));

function escHtmlAttr(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const INDEX_HTML_PATH = path.join(config.ROOT_DIR, 'public', 'index.html');
const LANDING_HTML_PATH = path.join(config.ROOT_DIR, 'public', 'landing.html');

async function renderHtmlWithSeo(filePath, res) {
  const site = await getSiteSettings();
  let html = fs.readFileSync(filePath, 'utf8');
  const title = site.seo_title || site.site_name || 'Biject WA';
  const base = config.BASE_PATH || '';
  const iconHref = site.site_favicon ? `${base}/uploads/${site.site_favicon}` : '';
  const ogImg = site.seo_og_image
    ? `${site.site_url ? site.site_url.replace(/\/$/, '') : ''}${base}/uploads/${site.seo_og_image}`
    : '';

  const metaTags = [
    `<title>${escHtmlAttr(title)}</title>`,
    site.seo_description ? `<meta name="description" content="${escHtmlAttr(site.seo_description)}">` : '',
    site.seo_keywords ? `<meta name="keywords" content="${escHtmlAttr(site.seo_keywords)}">` : '',
    site.seo_robots ? `<meta name="robots" content="${escHtmlAttr(site.seo_robots)}">` : '',
    site.site_url ? `<link rel="canonical" href="${escHtmlAttr(site.site_url)}">` : '',
    iconHref ? `<link rel="icon" href="${escHtmlAttr(iconHref)}">` : '',
    `<meta property="og:type" content="website">`,
    `<meta property="og:title" content="${escHtmlAttr(title)}">`,
    site.seo_description ? `<meta property="og:description" content="${escHtmlAttr(site.seo_description)}">` : '',
    site.site_url ? `<meta property="og:url" content="${escHtmlAttr(site.site_url)}">` : '',
    ogImg ? `<meta property="og:image" content="${escHtmlAttr(ogImg)}">` : '',
  ]
    .filter(Boolean)
    .join('\n  ');

  html = html.replace(/<title>[\s\S]*?<\/title>/i, metaTags);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
}

async function renderIndexWithSeo(res) {
  return renderHtmlWithSeo(INDEX_HTML_PATH, res);
}

async function renderLandingWithSeo(res) {
  return renderHtmlWithSeo(LANDING_HTML_PATH, res);
}

// Dynamic SEO routes
router.get('/robots.txt', async (req, res) => {
  const site = await getSiteSettings();
  const disallowAll = String(site.seo_robots || '').toLowerCase().includes('noindex');
  const lines = disallowAll
    ? ['User-agent: *', 'Disallow: /']
    : [
        'User-agent: *',
        'Allow: /',
        'Disallow: /api/',
        site.site_url ? `Sitemap: ${site.site_url.replace(/\/$/, '')}/sitemap.xml` : '',
      ].filter(Boolean);
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.send(lines.join('\n'));
});

router.get('/sitemap.xml', async (req, res) => {
  const site = await getSiteSettings();
  const baseUrl = (site.site_url || `${req.protocol}://${req.get('host')}${config.BASE_PATH}`).replace(/\/$/, '');
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url>
    <loc>${escHtmlAttr(baseUrl)}/</loc>
    <lastmod>${new Date().toISOString().slice(0, 10)}</lastmod>
    <changefreq>weekly</changefreq>
    <priority>1.0</priority>
  </url>
</urlset>`;
  res.setHeader('Content-Type', 'application/xml; charset=utf-8');
  res.send(xml);
});

// Serve Landing Page on root '/' and Auth/Dashboard app on '/app', '/login', '/register'
router.get('/', async (req, res, next) => {
  try {
    await renderLandingWithSeo(res);
  } catch (err) {
    next(err);
  }
});

router.get(['/app', '/login', '/register'], async (req, res, next) => {
  try {
    await renderIndexWithSeo(res);
  } catch (err) {
    next(err);
  }
});

// Public pricing plans for Landing Page (real data from MySQL)
router.get('/api/public/plans', async (req, res, next) => {
  try {
    const db = getPool();
    const [plans] = await db.query(
      `SELECT id, name, slug, description, price, duration_days, max_products, max_ai_replies,
              allow_ai, allow_checkout, allow_broadcast, allow_reports, allow_variants_discount,
              allow_local_shipping, allow_custom_persona, allow_manual_reply
       FROM plans
       WHERE is_active = 1
       ORDER BY price ASC, id ASC`
    );
    res.json({ plans });
  } catch (err) {
    return next(err);
  }
});

// Static assets & uploaded files
router.use(
  '/uploads',
  express.static(config.UPLOADS_DIR, {
    fallthrough: false,
    setHeaders: (res) => {
      res.setHeader('X-Content-Type-Options', 'nosniff');
    },
  })
);
router.use(express.static(path.join(config.ROOT_DIR, 'public'), { index: false }));

// Runtime config for frontend (handles cPanel BASE_PATH cleanly)
router.get('/api/config', async (req, res) => {
  const [aiCfg, site, googleCfg] = await Promise.all([
    getAiConfig(),
    getSiteSettings(),
    getGoogleAuthConfig(),
  ]);
  res.json({
    basePath: config.BASE_PATH,
    aiConfigured: aiCfg.configured,
    googleAuthEnabled: googleCfg.enabled,
    maxActiveTenants: config.MAX_ACTIVE_TENANTS,
    site,
  });
});

function buildGoogleRedirectUri(req, site) {
  const basePath = config.BASE_PATH || '';
  if (site?.site_url && /^https?:\/\//i.test(site.site_url)) {
    return `${site.site_url.replace(/\/$/, '')}${basePath}/api/auth/google/callback`;
  }
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
  const host = req.headers['x-forwarded-host'] || req.get('host');
  return `${proto}://${host}${basePath}/api/auth/google/callback`;
}

function parseSingleCookie(req, name) {
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return '';
}

router.get('/api/auth/google', async (req, res) => {
  try {
    const [googleCfg, site] = await Promise.all([getGoogleAuthConfig(), getSiteSettings()]);
    if (!googleCfg.enabled) {
      return res.redirect(`${config.BASE_PATH || ''}/login?error=google_disabled`);
    }
    const state = crypto.randomBytes(24).toString('hex');
    const redirectUri = buildGoogleRedirectUri(req, site);
    const isHttps = req.secure || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
    res.setHeader(
      'Set-Cookie',
      `biject_google_state=${state}; HttpOnly; SameSite=Lax; Path=${config.BASE_PATH || '/'}; Max-Age=600${isHttps ? '; Secure' : ''}`
    );

    const params = new URLSearchParams({
      client_id: googleCfg.clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: 'openid email profile',
      state,
      prompt: 'select_account',
    });
    return res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`);
  } catch {
    return res.redirect(`${config.BASE_PATH || ''}/login?error=google_init_failed`);
  }
});

router.get('/api/auth/google/callback', async (req, res) => {
  const basePath = config.BASE_PATH || '';
  try {
    const code = String(req.query?.code || '');
    const returnedState = String(req.query?.state || '');
    const cookieState = parseSingleCookie(req, 'biject_google_state');

    if (!code || !returnedState || !cookieState || returnedState.length !== cookieState.length) {
      return res.redirect(`${basePath}/login?error=google_invalid_state`);
    }
    if (!crypto.timingSafeEqual(Buffer.from(returnedState), Buffer.from(cookieState))) {
      return res.redirect(`${basePath}/login?error=google_invalid_state`);
    }

    const [googleCfg, site, sys] = await Promise.all([
      getGoogleAuthConfig(),
      getSiteSettings(),
      getSystemSettings(),
    ]);
    if (!googleCfg.enabled) {
      return res.redirect(`${basePath}/login?error=google_disabled`);
    }

    const redirectUri = buildGoogleRedirectUri(req, site);
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: googleCfg.clientId,
        client_secret: googleCfg.clientSecret,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code',
      }).toString(),
    });
    if (!tokenRes.ok) {
      return res.redirect(`${basePath}/login?error=google_token_failed`);
    }
    const tokenData = await tokenRes.json();
    const userInfoRes = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
    });
    if (!userInfoRes.ok) {
      return res.redirect(`${basePath}/login?error=google_profile_failed`);
    }
    const profile = await userInfoRes.json();
    const email = String(profile?.email || '').trim().toLowerCase();
    const displayName = String(profile?.name || email.split('@')[0] || 'Pengguna').trim();
    if (!email || !profile?.email_verified) {
      return res.redirect(`${basePath}/login?error=google_email_unverified`);
    }

    const db = getPool();
    const [existingRows] = await db.query(
      'SELECT id, role, name, email, tenant_id, is_active FROM users WHERE email = ? LIMIT 1',
      [email]
    );

    let sessionPayload;
    if (existingRows.length > 0) {
      const user = existingRows[0];
      if (Number(user.is_active) !== 1) {
        return res.redirect(`${basePath}/login?error=account_disabled`);
      }
      sessionPayload = {
        id: user.id,
        role: user.role,
        name: user.name,
        email: user.email,
        tenant_id: user.tenant_id,
      };
    } else {
      if (!sys.allow_public_register) {
        return res.redirect(`${basePath}/login?error=register_closed`);
      }
      let chosenPlanId = null;
      if (sys.trial_plan_id) {
        const [tp] = await db.query('SELECT id FROM plans WHERE id = ? AND is_active = 1 LIMIT 1', [sys.trial_plan_id]);
        if (tp.length) chosenPlanId = tp[0].id;
      }
      if (!chosenPlanId) {
        const [planRows] = await db.query(
          "SELECT id FROM plans WHERE is_active = 1 ORDER BY (slug = 'trial') DESC, price ASC, id ASC LIMIT 1"
        );
        if (!planRows.length) return res.redirect(`${basePath}/login?error=no_plan`);
        chosenPlanId = planRows[0].id;
      }

      const storeName = `Toko ${displayName}`;
      const slug = await generateUniqueTenantSlug(storeName);
      const expiredAt = new Date(Date.now() + sys.trial_days * 24 * 60 * 60 * 1000);
      const [tRes] = await db.query(
        `INSERT INTO tenants (name, slug, plan_id, expired_at, welcome_message)
         VALUES (?, ?, ?, ?, ?)`,
        [storeName, slug, chosenPlanId, expiredAt, `Halo! Selamat datang di *${storeName}*. Ada yang bisa kami bantu?`]
      );
      const randomPassHash = hashPassword(crypto.randomBytes(24).toString('hex'));
      const [uRes] = await db.query(
        `INSERT INTO users (role, name, email, password_hash, tenant_id, is_active)
         VALUES ('tenant', ?, ?, ?, ?, 1)`,
        [displayName, email, randomPassHash, tRes.insertId]
      );
      sessionPayload = {
        id: uRes.insertId,
        role: 'tenant',
        name: displayName,
        email,
        tenant_id: tRes.insertId,
      };
    }

    // Clear state cookie and set session cookie
    setSessionCookie(res, sessionPayload, req);
    return res.redirect(`${basePath}/app`);
  } catch (err) {
    console.error('[GOOGLE AUTH]', err.message);
    return res.redirect(`${basePath}/login?error=google_callback_error`);
  }
});

const loginLimiter = createIpRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxAttempts: 12,
  message: 'Terlalu banyak percobaan login. Tunggu beberapa menit lalu coba lagi.',
});

const registerLimiter = createIpRateLimiter({
  windowMs: 60 * 60 * 1000,
  maxAttempts: 8,
  message: 'Terlalu banyak pendaftaran dari IP ini. Coba lagi nanti.',
});

// ========================
// AUTH ROUTES
// ========================
router.post('/api/auth/login', loginLimiter, async (req, res, next) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    if (!email || !password) {
      return res.status(400).json({ error: 'Email dan kata sandi wajib diisi.' });
    }

    const db = getPool();
    const [rows] = await db.query(
      'SELECT id, role, name, email, password_hash, tenant_id, is_active FROM users WHERE email = ? LIMIT 1',
      [email]
    );
    const user = rows[0];
    if (!user || !verifyPassword(password, user.password_hash)) {
      return res.status(401).json({ error: 'Email atau kata sandi salah.' });
    }
    if (Number(user.is_active) !== 1) {
      return res.status(403).json({ error: 'Akun Anda sedang dinonaktifkan.' });
    }

    const sessionPayload = {
      id: user.id,
      role: user.role,
      name: user.name,
      email: user.email,
      tenant_id: user.tenant_id,
    };
    setSessionCookie(res, sessionPayload, req);

    let tenant = null;
    if (user.tenant_id) {
      tenant = await getTenantWithPlan(user.tenant_id);
    }

    return res.json({ user: sessionPayload, tenant });
  } catch (err) {
    return next(err);
  }
});

router.post('/api/auth/register', registerLimiter, async (req, res, next) => {
  try {
    const sys = await getSystemSettings();
    if (!sys.allow_public_register) {
      return res.status(403).json({ error: 'Pendaftaran mandiri sedang ditutup oleh Super Admin.' });
    }
    const storeName = String(req.body?.store_name || '').trim();
    const ownerName = String(req.body?.name || storeName).trim();
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const phone = String(req.body?.phone || '').trim();

    if (!storeName || !email || !password) {
      return res.status(400).json({ error: 'Nama toko, email, dan kata sandi wajib diisi.' });
    }
    if (password.length < 6) {
      return res.status(400).json({ error: 'Kata sandi minimal 6 karakter.' });
    }

    const db = getPool();
    const [existing] = await db.query('SELECT id FROM users WHERE email = ? LIMIT 1', [email]);
    if (existing.length > 0) {
      return res.status(409).json({ error: 'Email sudah terdaftar. Silakan login.' });
    }

    let chosenPlanId = null;
    if (sys.trial_plan_id) {
      const [tp] = await db.query('SELECT id FROM plans WHERE id = ? AND is_active = 1 LIMIT 1', [sys.trial_plan_id]);
      if (tp.length) chosenPlanId = tp[0].id;
    }
    if (!chosenPlanId) {
      const [planRows] = await db.query(
        "SELECT id FROM plans WHERE is_active = 1 ORDER BY (slug = 'trial') DESC, price ASC, id ASC LIMIT 1"
      );
      if (!planRows.length) {
        return res.status(500).json({ error: 'Paket default belum tersedia.' });
      }
      chosenPlanId = planRows[0].id;
    }

    const slug = await generateUniqueTenantSlug(storeName);
    const expiredAt = new Date(Date.now() + sys.trial_days * 24 * 60 * 60 * 1000);

    const [tenantResult] = await db.query(
      `INSERT INTO tenants (name, slug, plan_id, expired_at, store_phone, welcome_message)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        storeName,
        slug,
        chosenPlanId,
        expiredAt,
        phone || null,
        `Halo! Selamat datang di *${storeName}*. Ada yang bisa kami bantu hari ini?`,
      ]
    );
    const tenantId = tenantResult.insertId;

    const passHash = hashPassword(password);
    const [userResult] = await db.query(
      `INSERT INTO users (role, name, email, password_hash, tenant_id, is_active)
       VALUES ('tenant', ?, ?, ?, ?, 1)`,
      [ownerName, email, passHash, tenantId]
    );

    const sessionPayload = {
      id: userResult.insertId,
      role: 'tenant',
      name: ownerName,
      email,
      tenant_id: tenantId,
    };
    setSessionCookie(res, sessionPayload, req);

    const tenant = await getTenantWithPlan(tenantId);
    return res.status(201).json({ user: sessionPayload, tenant });
  } catch (err) {
    return next(err);
  }
});

router.post('/api/auth/logout', (req, res) => {
  clearSessionCookie(res);
  res.json({ ok: true });
});

router.get('/api/auth/me', async (req, res, next) => {
  try {
    const session = getSessionFromReq(req);
    if (!session) {
      return res.status(401).json({ error: 'Belum login.' });
    }
    let tenant = null;
    if (session.tenant_id) {
      tenant = await getTenantWithPlan(session.tenant_id);
      if (tenant) {
        tenant.is_active_subscription = isTenantActive(tenant);
        tenant.live_wa = getSessionStatus(tenant.id);
      }
    }
    return res.json({ user: session, tenant });
  } catch (err) {
    return next(err);
  }
});

router.post('/api/auth/change-password', requireAuth, async (req, res, next) => {
  try {
    const oldPassword = String(req.body?.old_password || '');
    const newPassword = String(req.body?.new_password || '');
    if (!oldPassword || !newPassword) {
      return res.status(400).json({ error: 'Kata sandi lama dan baru wajib diisi.' });
    }
    if (newPassword.length < 6) {
      return res.status(400).json({ error: 'Kata sandi baru minimal 6 karakter.' });
    }
    const db = getPool();
    const [rows] = await db.query('SELECT id, password_hash FROM users WHERE id = ? LIMIT 1', [req.user.id]);
    const user = rows[0];
    if (!user || !verifyPassword(oldPassword, user.password_hash)) {
      return res.status(400).json({ error: 'Kata sandi lama tidak sesuai.' });
    }
    await db.query('UPDATE users SET password_hash = ? WHERE id = ?', [hashPassword(newPassword), user.id]);
    return res.json({ ok: true });
  } catch (err) {
    return next(err);
  }
});

// ========================
// SUPER ADMIN ROUTES
// ========================
router.get('/api/admin/overview', requireSuperAdmin, async (req, res, next) => {
  try {
    const db = getPool();
    const ym = currentPeriodYM();

    const [[tenantStats]] = await db.query(`
      SELECT
        COUNT(*) AS total_tenants,
        SUM(CASE WHEN is_suspended = 0 AND expired_at > NOW() THEN 1 ELSE 0 END) AS active_tenants,
        SUM(CASE WHEN is_suspended = 1 OR expired_at <= NOW() OR expired_at IS NULL THEN 1 ELSE 0 END) AS inactive_tenants
      FROM tenants
    `);

    const [[orderStats]] = await db.query('SELECT COUNT(*) AS total_orders, COALESCE(SUM(total_amount),0) AS gross_amount FROM orders');
    const [[productStats]] = await db.query('SELECT COUNT(*) AS total_products FROM products');
    const [[usageStats]] = await db.query(
      'SELECT COALESCE(SUM(ai_replies),0) AS ai_replies, COALESCE(SUM(non_ai_replies),0) AS non_ai_replies FROM usage_logs WHERE period_ym = ?',
      [ym]
    );

    const mem = process.memoryUsage();
    const aiCfg = await getAiConfig();
    res.json({
      total_tenants: Number(tenantStats?.total_tenants || 0),
      active_tenants: Number(tenantStats?.active_tenants || 0),
      inactive_tenants: Number(tenantStats?.inactive_tenants || 0),
      active_wa_sessions: getActiveSessionCount(),
      max_active_tenants: config.MAX_ACTIVE_TENANTS,
      total_orders: Number(orderStats?.total_orders || 0),
      gross_amount: Number(orderStats?.gross_amount || 0),
      total_products: Number(productStats?.total_products || 0),
      ai_replies_month: Number(usageStats?.ai_replies || 0),
      non_ai_replies_month: Number(usageStats?.non_ai_replies || 0),
      period_ym: ym,
      memory_rss_mb: Math.round(mem.rss / 1024 / 1024),
      ai_configured: aiCfg.configured,
      ai_model: aiCfg.model,
      ai_source: aiCfg.source,
    });
  } catch (err) {
    return next(err);
  }
});

router.get('/api/admin/plans', requireSuperAdmin, async (req, res, next) => {
  try {
    const db = getPool();
    const [rows] = await db.query('SELECT * FROM plans ORDER BY price ASC, id ASC');
    res.json({ plans: rows });
  } catch (err) {
    return next(err);
  }
});

router.post('/api/admin/plans', requireSuperAdmin, async (req, res, next) => {
  try {
    const name = String(req.body?.name || '').trim();
    if (!name) return res.status(400).json({ error: 'Nama paket wajib diisi.' });
    const slug = slugify(req.body?.slug || name);
    const description = req.body?.description ? String(req.body.description).trim() : null;
    const price = Math.max(0, parseInt(req.body?.price, 10) || 0);
    const durationDays = Math.max(1, parseInt(req.body?.duration_days, 10) || 30);
    const maxProducts = Math.max(1, parseInt(req.body?.max_products, 10) || 25);
    const maxAiReplies = Math.max(0, parseInt(req.body?.max_ai_replies, 10) || 0);
    const allowAi = req.body?.allow_ai ? 1 : 0;
    const allowCheckout = req.body?.allow_checkout ? 1 : 0;
    const allowBroadcast = req.body?.allow_broadcast ? 1 : 0;
    const allowReports = req.body?.allow_reports === false || req.body?.allow_reports === 0 ? 0 : 1;
    const allowVariantsDiscount = req.body?.allow_variants_discount === false || req.body?.allow_variants_discount === 0 ? 0 : 1;
    const allowLocalShipping = req.body?.allow_local_shipping === false || req.body?.allow_local_shipping === 0 ? 0 : 1;
    const allowCustomPersona = req.body?.allow_custom_persona === false || req.body?.allow_custom_persona === 0 ? 0 : 1;
    const allowManualReply = req.body?.allow_manual_reply === false || req.body?.allow_manual_reply === 0 ? 0 : 1;

    const db = getPool();
    const [result] = await db.query(
      `INSERT INTO plans
        (name, slug, description, price, duration_days, max_products, max_ai_replies,
         allow_ai, allow_checkout, allow_broadcast, allow_reports, allow_variants_discount,
         allow_local_shipping, allow_custom_persona, allow_manual_reply)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        name, slug, description, price, durationDays, maxProducts, maxAiReplies,
        allowAi, allowCheckout, allowBroadcast, allowReports, allowVariantsDiscount,
        allowLocalShipping, allowCustomPersona, allowManualReply,
      ]
    );
    const [rows] = await db.query('SELECT * FROM plans WHERE id = ?', [result.insertId]);
    res.status(201).json({ plan: rows[0] });
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ error: 'Slug paket sudah dipakai.' });
    }
    return next(err);
  }
});

router.put('/api/admin/plans/:id', requireSuperAdmin, async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const db = getPool();
    const [existing] = await db.query('SELECT * FROM plans WHERE id = ?', [id]);
    if (!existing.length) return res.status(404).json({ error: 'Paket tidak ditemukan.' });
    const curr = existing[0];

    await db.query(
      `UPDATE plans
       SET name = ?, description = ?, price = ?, duration_days = ?, max_products = ?, max_ai_replies = ?,
           allow_ai = ?, allow_checkout = ?, allow_broadcast = ?,
           allow_reports = ?, allow_variants_discount = ?, allow_local_shipping = ?,
           allow_custom_persona = ?, allow_manual_reply = ?, is_active = ?
       WHERE id = ?`,
      [
        req.body?.name !== undefined ? String(req.body.name).trim() : curr.name,
        req.body?.description !== undefined ? String(req.body.description).trim() || null : curr.description,
        req.body?.price !== undefined ? Math.max(0, parseInt(req.body.price, 10) || 0) : curr.price,
        req.body?.duration_days !== undefined ? Math.max(1, parseInt(req.body.duration_days, 10) || 30) : curr.duration_days,
        req.body?.max_products !== undefined ? Math.max(1, parseInt(req.body.max_products, 10) || 1) : curr.max_products,
        req.body?.max_ai_replies !== undefined ? Math.max(0, parseInt(req.body.max_ai_replies, 10) || 0) : curr.max_ai_replies,
        req.body?.allow_ai !== undefined ? (req.body.allow_ai ? 1 : 0) : curr.allow_ai,
        req.body?.allow_checkout !== undefined ? (req.body.allow_checkout ? 1 : 0) : curr.allow_checkout,
        req.body?.allow_broadcast !== undefined ? (req.body.allow_broadcast ? 1 : 0) : curr.allow_broadcast,
        req.body?.allow_reports !== undefined ? (req.body.allow_reports ? 1 : 0) : (curr.allow_reports ?? 1),
        req.body?.allow_variants_discount !== undefined ? (req.body.allow_variants_discount ? 1 : 0) : (curr.allow_variants_discount ?? 1),
        req.body?.allow_local_shipping !== undefined ? (req.body.allow_local_shipping ? 1 : 0) : (curr.allow_local_shipping ?? 1),
        req.body?.allow_custom_persona !== undefined ? (req.body.allow_custom_persona ? 1 : 0) : (curr.allow_custom_persona ?? 1),
        req.body?.allow_manual_reply !== undefined ? (req.body.allow_manual_reply ? 1 : 0) : (curr.allow_manual_reply ?? 1),
        req.body?.is_active !== undefined ? (req.body.is_active ? 1 : 0) : curr.is_active,
        id,
      ]
    );
    const [rows] = await db.query('SELECT * FROM plans WHERE id = ?', [id]);
    res.json({ plan: rows[0] });
  } catch (err) {
    return next(err);
  }
});

router.get('/api/admin/tenants', requireSuperAdmin, async (req, res, next) => {
  try {
    const db = getPool();
    const ym = currentPeriodYM();
    const [rows] = await db.query(
      `SELECT t.*,
              p.name AS plan_name,
              p.max_products,
              p.max_ai_replies,
              u.email AS owner_email,
              u.name AS owner_name,
              (SELECT COUNT(*) FROM products pr WHERE pr.tenant_id = t.id) AS product_count,
              (SELECT COUNT(*) FROM orders o WHERE o.tenant_id = t.id) AS order_count,
              COALESCE(ul.ai_replies, 0) AS ai_replies_month,
              COALESCE(ul.non_ai_replies, 0) AS non_ai_replies_month
       FROM tenants t
       JOIN plans p ON p.id = t.plan_id
       LEFT JOIN users u ON u.tenant_id = t.id AND u.role = 'tenant'
       LEFT JOIN usage_logs ul ON ul.tenant_id = t.id AND ul.period_ym = ?
       ORDER BY t.created_at DESC`,
      [ym]
    );

    const enriched = rows.map((row) => ({
      ...row,
      is_active_subscription: isTenantActive(row),
      live_wa_status: getSessionStatus(row.id).status,
    }));

    res.json({ tenants: enriched });
  } catch (err) {
    return next(err);
  }
});

router.post('/api/admin/tenants', requireSuperAdmin, async (req, res, next) => {
  try {
    const name = String(req.body?.name || '').trim();
    const ownerName = String(req.body?.owner_name || name).trim();
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '123456');
    const planId = parseInt(req.body?.plan_id, 10);
    const durationDays = Math.max(1, parseInt(req.body?.duration_days, 10) || 30);

    if (!name || !email || !planId) {
      return res.status(400).json({ error: 'Nama toko, email, dan paket wajib diisi.' });
    }

    const db = getPool();
    const [existingUser] = await db.query('SELECT id FROM users WHERE email = ? LIMIT 1', [email]);
    if (existingUser.length) {
      return res.status(409).json({ error: 'Email akun UMKM sudah terdaftar.' });
    }

    const slug = await generateUniqueTenantSlug(name);
    const expiredAt = new Date(Date.now() + durationDays * 24 * 60 * 60 * 1000);

    const [tRes] = await db.query(
      `INSERT INTO tenants (name, slug, plan_id, expired_at, store_phone, welcome_message)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        name,
        slug,
        planId,
        expiredAt,
        req.body?.phone || null,
        `Halo! Selamat datang di *${name}*. Ada yang bisa kami bantu?`,
      ]
    );
    const tenantId = tRes.insertId;

    await db.query(
      `INSERT INTO users (role, name, email, password_hash, tenant_id, is_active)
       VALUES ('tenant', ?, ?, ?, ?, 1)`,
      [ownerName, email, hashPassword(password), tenantId]
    );

    const tenant = await getTenantWithPlan(tenantId);
    res.status(201).json({ tenant });
  } catch (err) {
    return next(err);
  }
});

router.put('/api/admin/tenants/:id', requireSuperAdmin, async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const db = getPool();
    const curr = await getTenantWithPlan(id);
    if (!curr) return res.status(404).json({ error: 'Tenant tidak ditemukan.' });

    const planId = req.body?.plan_id !== undefined ? parseInt(req.body.plan_id, 10) : curr.plan_id;
    const isSuspended = req.body?.is_suspended !== undefined ? (req.body.is_suspended ? 1 : 0) : curr.is_suspended;
    let expiredAt = curr.expired_at ? new Date(curr.expired_at) : new Date();

    if (req.body?.extend_days) {
      const days = parseInt(req.body.extend_days, 10);
      if (days > 0) {
        const baseTime = Math.max(Date.now(), expiredAt.getTime());
        expiredAt = new Date(baseTime + days * 24 * 60 * 60 * 1000);
      }
    } else if (req.body?.expired_at) {
      const parsed = new Date(req.body.expired_at);
      if (!Number.isNaN(parsed.getTime())) {
        expiredAt = parsed;
      }
    }

    await db.query(
      `UPDATE tenants SET name = ?, plan_id = ?, is_suspended = ?, expired_at = ? WHERE id = ?`,
      [
        req.body?.name ? String(req.body.name).trim() : curr.name,
        planId,
        isSuspended,
        expiredAt,
        id,
      ]
    );

    if (req.body?.new_password && String(req.body.new_password).length >= 6) {
      await db.query(
        `UPDATE users SET password_hash = ? WHERE tenant_id = ? AND role = 'tenant'`,
        [hashPassword(req.body.new_password), id]
      );
    }

    const updated = await getTenantWithPlan(id);
    if (!isTenantActive(updated)) {
      await stopTenantSession(id, false);
    }

    res.json({
      tenant: {
        ...updated,
        is_active_subscription: isTenantActive(updated),
      },
    });
  } catch (err) {
    return next(err);
  }
});

router.post('/api/admin/tenants/:id/disconnect', requireSuperAdmin, async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const status = await stopTenantSession(id, Boolean(req.body?.logout));
    res.json({ wa: status });
  } catch (err) {
    return next(err);
  }
});

router.get('/api/admin/orders', requireSuperAdmin, async (req, res, next) => {
  try {
    const db = getPool();
    const [rows] = await db.query(
      `SELECT o.*, t.name AS tenant_name
       FROM orders o
       JOIN tenants t ON t.id = o.tenant_id
       ORDER BY o.created_at DESC
       LIMIT 100`
    );
    res.json({ orders: rows });
  } catch (err) {
    return next(err);
  }
});

// Super Admin: Invoices & Subscription History
router.get('/api/admin/invoices', requireSuperAdmin, async (req, res, next) => {
  try {
    const db = getPool();
    const [rows] = await db.query(
      `SELECT i.*, t.name AS tenant_name, p.name AS plan_name
       FROM invoices i
       JOIN tenants t ON t.id = i.tenant_id
       JOIN plans p ON p.id = i.plan_id
       ORDER BY i.created_at DESC
       LIMIT 150`
    );
    res.json({ invoices: rows });
  } catch (err) {
    return next(err);
  }
});

router.post('/api/admin/invoices', requireSuperAdmin, async (req, res, next) => {
  try {
    const tenantId = parseInt(req.body?.tenant_id, 10);
    const planId = parseInt(req.body?.plan_id, 10);
    const markPaid = Boolean(req.body?.mark_paid);
    if (!tenantId || !planId) {
      return res.status(400).json({ error: 'Tenant dan paket wajib dipilih.' });
    }
    const db = getPool();
    const [pRows] = await db.query('SELECT * FROM plans WHERE id = ? LIMIT 1', [planId]);
    if (!pRows.length) return res.status(404).json({ error: 'Paket tidak ditemukan.' });
    const plan = pRows[0];

    const amount = req.body?.amount !== undefined ? Math.max(0, parseInt(req.body.amount, 10) || 0) : Number(plan.price || 0);
    const durationDays = req.body?.duration_days !== undefined ? Math.max(1, parseInt(req.body.duration_days, 10) || 30) : Number(plan.duration_days || 30);
    const invoiceCode = await generateInvoiceCode();
    const status = markPaid ? 'paid' : 'unpaid';

    const [ins] = await db.query(
      `INSERT INTO invoices (invoice_code, tenant_id, plan_id, amount, duration_days, status, notes, paid_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [invoiceCode, tenantId, planId, amount, durationDays, status, req.body?.notes ? String(req.body.notes).trim() : null, markPaid ? new Date() : null]
    );

    if (markPaid) {
      const tenant = await getTenantWithPlan(tenantId);
      const baseTime = Math.max(Date.now(), tenant?.expired_at ? new Date(tenant.expired_at).getTime() : 0);
      const nextExp = new Date(baseTime + durationDays * 24 * 60 * 60 * 1000);
      await db.query('UPDATE tenants SET plan_id = ?, expired_at = ?, is_suspended = 0 WHERE id = ?', [planId, nextExp, tenantId]);
    }

    const [rows] = await db.query('SELECT * FROM invoices WHERE id = ?', [ins.insertId]);
    res.status(201).json({ invoice: rows[0] });
  } catch (err) {
    return next(err);
  }
});

router.put('/api/admin/invoices/:id/pay', requireSuperAdmin, async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const db = getPool();
    const [invRows] = await db.query('SELECT * FROM invoices WHERE id = ? LIMIT 1', [id]);
    if (!invRows.length) return res.status(404).json({ error: 'Invoice tidak ditemukan.' });
    const inv = invRows[0];
    if (inv.status === 'paid') {
      return res.json({ invoice: inv, already_paid: true });
    }

    await db.query("UPDATE invoices SET status = 'paid', paid_at = NOW() WHERE id = ?", [id]);
    const tenant = await getTenantWithPlan(inv.tenant_id);
    if (tenant) {
      const baseTime = Math.max(Date.now(), tenant.expired_at ? new Date(tenant.expired_at).getTime() : 0);
      const nextExp = new Date(baseTime + Number(inv.duration_days || 30) * 24 * 60 * 60 * 1000);
      await db.query('UPDATE tenants SET plan_id = ?, expired_at = ?, is_suspended = 0 WHERE id = ?', [inv.plan_id, nextExp, inv.tenant_id]);
    }
    const [updated] = await db.query('SELECT * FROM invoices WHERE id = ?', [id]);
    res.json({ invoice: updated[0] });
  } catch (err) {
    return next(err);
  }
});

// Super Admin: Platform Reports (revenue, orders 14d, top tenants, plan distribution)
router.get('/api/admin/reports', requireSuperAdmin, async (req, res, next) => {
  try {
    const db = getPool();
    const ym = currentPeriodYM();

    const [[invSummary]] = await db.query(`
      SELECT
        COALESCE(SUM(CASE WHEN status = 'paid' THEN amount ELSE 0 END), 0) AS paid_subscription_revenue,
        SUM(CASE WHEN status = 'paid' THEN 1 ELSE 0 END) AS paid_invoices,
        SUM(CASE WHEN status = 'unpaid' THEN 1 ELSE 0 END) AS unpaid_invoices
      FROM invoices
    `);

    const [planDist] = await db.query(`
      SELECT p.name, COUNT(t.id) AS tenant_count
      FROM plans p
      LEFT JOIN tenants t ON t.plan_id = p.id
      GROUP BY p.id, p.name
      ORDER BY p.price ASC
    `);

    const [topTenants] = await db.query(
      `SELECT t.id, t.name, p.name AS plan_name,
              COUNT(o.id) AS order_count,
              COALESCE(SUM(CASE WHEN o.status IN ('paid','shipped','completed') THEN o.total_amount ELSE 0 END), 0) AS revenue,
              COALESCE(ul.ai_replies, 0) AS ai_replies
       FROM tenants t
       JOIN plans p ON p.id = t.plan_id
       LEFT JOIN orders o ON o.tenant_id = t.id
       LEFT JOIN usage_logs ul ON ul.tenant_id = t.id AND ul.period_ym = ?
       GROUP BY t.id, t.name, p.name, ul.ai_replies
       ORDER BY revenue DESC, order_count DESC
       LIMIT 10`,
      [ym]
    );

    const [dailyRows] = await db.query(`
      SELECT DATE(created_at) AS d,
             COUNT(*) AS orders,
             COALESCE(SUM(CASE WHEN status IN ('paid','shipped','completed') THEN total_amount ELSE 0 END), 0) AS revenue
      FROM orders
      WHERE created_at >= DATE_SUB(CURDATE(), INTERVAL 13 DAY)
      GROUP BY DATE(created_at)
      ORDER BY d ASC
    `);

    const dailyMap = new Map(
      dailyRows.map((r) => [new Date(r.d).toISOString().slice(0, 10), { orders: Number(r.orders), revenue: Number(r.revenue) }])
    );
    const dailySeries = [];
    for (let i = 13; i >= 0; i--) {
      const dt = new Date(Date.now() - i * 24 * 60 * 60 * 1000);
      const key = dt.toISOString().slice(0, 10);
      const found = dailyMap.get(key) || { orders: 0, revenue: 0 };
      dailySeries.push({ date: key, label: key.slice(5), orders: found.orders, revenue: found.revenue });
    }

    res.json({
      period_ym: ym,
      subscriptions: {
        paid_revenue: Number(invSummary?.paid_subscription_revenue || 0),
        paid_invoices: Number(invSummary?.paid_invoices || 0),
        unpaid_invoices: Number(invSummary?.unpaid_invoices || 0),
      },
      plan_distribution: planDist.map((p) => ({ name: p.name, count: Number(p.tenant_count || 0) })),
      top_tenants: topTenants.map((t) => ({
        ...t,
        order_count: Number(t.order_count || 0),
        revenue: Number(t.revenue || 0),
        ai_replies: Number(t.ai_replies || 0),
      })),
      daily_series: dailySeries,
    });
  } catch (err) {
    return next(err);
  }
});

// Super Admin: Local Shipping Partners (Mitra Jasa Kirim Daerah) with global & per-partner ON/OFF
router.get('/api/admin/shipping-partners', requireSuperAdmin, async (req, res, next) => {
  try {
    const db = getPool();
    const enabled = (await getPlatformSetting('local_shipping_enabled', '0')) === '1';
    const [partners] = await db.query('SELECT * FROM shipping_partners ORDER BY is_active DESC, name ASC');
    res.json({ enabled, partners });
  } catch (err) {
    return next(err);
  }
});

router.put('/api/admin/settings/local-shipping', requireSuperAdmin, async (req, res, next) => {
  try {
    const enabled = Boolean(req.body?.enabled);
    await setPlatformSetting('local_shipping_enabled', enabled ? '1' : '0');
    res.json({ enabled });
  } catch (err) {
    return next(err);
  }
});

router.post('/api/admin/shipping-partners', requireSuperAdmin, async (req, res, next) => {
  try {
    const name = String(req.body?.name || '').trim();
    if (!name) return res.status(400).json({ error: 'Nama jasa kirim wajib diisi.' });
    const db = getPool();
    const [ins] = await db.query(
      `INSERT INTO shipping_partners (name, coverage_area, phone, base_fee, fee_note, is_active)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        name,
        req.body?.coverage_area ? String(req.body.coverage_area).trim() : null,
        req.body?.phone ? String(req.body.phone).trim() : null,
        Math.max(0, parseInt(req.body?.base_fee, 10) || 0),
        req.body?.fee_note ? String(req.body.fee_note).trim() : null,
        req.body?.is_active === false || req.body?.is_active === 0 ? 0 : 1,
      ]
    );
    const [rows] = await db.query('SELECT * FROM shipping_partners WHERE id = ?', [ins.insertId]);
    res.status(201).json({ partner: rows[0] });
  } catch (err) {
    return next(err);
  }
});

router.put('/api/admin/shipping-partners/:id', requireSuperAdmin, async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const db = getPool();
    const [existing] = await db.query('SELECT * FROM shipping_partners WHERE id = ? LIMIT 1', [id]);
    if (!existing.length) return res.status(404).json({ error: 'Mitra jasa kirim tidak ditemukan.' });
    const curr = existing[0];

    await db.query(
      `UPDATE shipping_partners
       SET name = ?, coverage_area = ?, phone = ?, base_fee = ?, fee_note = ?, is_active = ?
       WHERE id = ?`,
      [
        req.body?.name !== undefined ? String(req.body.name).trim() : curr.name,
        req.body?.coverage_area !== undefined ? String(req.body.coverage_area).trim() || null : curr.coverage_area,
        req.body?.phone !== undefined ? String(req.body.phone).trim() || null : curr.phone,
        req.body?.base_fee !== undefined ? Math.max(0, parseInt(req.body.base_fee, 10) || 0) : curr.base_fee,
        req.body?.fee_note !== undefined ? String(req.body.fee_note).trim() || null : curr.fee_note,
        req.body?.is_active !== undefined ? (req.body.is_active ? 1 : 0) : curr.is_active,
        id,
      ]
    );
    const [rows] = await db.query('SELECT * FROM shipping_partners WHERE id = ?', [id]);
    res.json({ partner: rows[0] });
  } catch (err) {
    return next(err);
  }
});

router.delete('/api/admin/shipping-partners/:id', requireSuperAdmin, async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const db = getPool();
    await db.query('DELETE FROM shipping_partners WHERE id = ?', [id]);
    res.json({ ok: true });
  } catch (err) {
    return next(err);
  }
});

// Super Admin: Dynamic Gemini AI Settings (overrides .env without restart)
function maskSecret(key) {
  const s = String(key || '').trim();
  if (!s) return '';
  if (s.length <= 10) return '********';
  return `${s.slice(0, 6)}...${s.slice(-4)}`;
}

router.get('/api/admin/settings/ai', requireSuperAdmin, async (req, res, next) => {
  try {
    const aiCfg = await getAiConfig();
    res.json({
      configured: aiCfg.configured,
      source: aiCfg.source,
      model: aiCfg.model,
      api_key_masked: maskSecret(aiCfg.apiKey),
      env_model: config.GEMINI_MODEL,
      has_env_key: Boolean(config.GEMINI_API_KEY),
    });
  } catch (err) {
    return next(err);
  }
});

router.put('/api/admin/settings/ai', requireSuperAdmin, async (req, res, next) => {
  try {
    if (req.body?.clear_db_key === true) {
      await setPlatformSetting('gemini_api_key', '');
    } else if (typeof req.body?.gemini_api_key === 'string' && req.body.gemini_api_key.trim()) {
      await setPlatformSetting('gemini_api_key', req.body.gemini_api_key.trim());
    }

    if (typeof req.body?.gemini_model === 'string') {
      await setPlatformSetting('gemini_model', req.body.gemini_model.trim());
    }

    const aiCfg = await getAiConfig();
    res.json({
      configured: aiCfg.configured,
      source: aiCfg.source,
      model: aiCfg.model,
      api_key_masked: maskSecret(aiCfg.apiKey),
    });
  } catch (err) {
    return next(err);
  }
});

router.post('/api/admin/settings/ai/test', requireSuperAdmin, async (req, res) => {
  try {
    const aiCfg = await getAiConfig();
    const apiKey = typeof req.body?.gemini_api_key === 'string' && req.body.gemini_api_key.trim()
      ? req.body.gemini_api_key.trim()
      : aiCfg.apiKey;
    const model = typeof req.body?.gemini_model === 'string' && req.body.gemini_model.trim()
      ? req.body.gemini_model.trim()
      : aiCfg.model;

    if (!apiKey) {
      return res.status(400).json({ ok: false, error: 'Gemini API Key belum diisi.' });
    }

    const t0 = Date.now();
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const r = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': apiKey,
      },
      body: JSON.stringify({
        contents: [{ parts: [{ text: 'Balas singkat tepat: KONEKSI_OK' }] }],
        generationConfig: { maxOutputTokens: 20, temperature: 0 },
      }),
    });
    const latencyMs = Date.now() - t0;
    const textBody = await r.text();
    let parsed = null;
    try { parsed = JSON.parse(textBody); } catch {}

    if (!r.ok) {
      const errMsg = parsed?.error?.message || textBody.slice(0, 200);
      return res.status(400).json({ ok: false, status: r.status, error: errMsg, latency_ms: latencyMs });
    }
    const reply = parsed?.candidates?.[0]?.content?.parts?.[0]?.text || 'OK';
    return res.json({ ok: true, model, latency_ms: latencyMs, reply: String(reply).trim() });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// Super Admin: Website Identity, Branding (Logo/Favicon) & SEO Settings
router.get('/api/admin/settings/website', requireSuperAdmin, async (req, res, next) => {
  try {
    const site = await getSiteSettings();
    res.json({ site });
  } catch (err) {
    return next(err);
  }
});

router.put('/api/admin/settings/website', requireSuperAdmin, async (req, res, next) => {
  try {
    const curr = await getSiteSettings();
    const textKeys = [
      'site_name',
      'site_tagline',
      'site_url',
      'contact_email',
      'contact_phone',
      'footer_text',
      'seo_title',
      'seo_description',
      'seo_keywords',
      'seo_robots',
    ];
    for (const k of textKeys) {
      if (req.body?.[k] !== undefined) {
        await setPlatformSetting(k, String(req.body[k]).trim());
      }
    }

    const fileMap = [
      ['logo_data_url', 'remove_logo', 'site_logo', 'logo'],
      ['favicon_data_url', 'remove_favicon', 'site_favicon', 'favicon'],
      ['og_image_data_url', 'remove_og_image', 'seo_og_image', 'og'],
    ];
    for (const [dataField, removeField, settingKey, prefix] of fileMap) {
      if (req.body?.[dataField]) {
        const saved = saveBase64Image(req.body[dataField], 'branding', prefix);
        if (curr[settingKey] && curr[settingKey] !== saved) {
          removeUploadedFile(curr[settingKey]);
        }
        await setPlatformSetting(settingKey, saved);
      } else if (req.body?.[removeField] === true && curr[settingKey]) {
        removeUploadedFile(curr[settingKey]);
        await setPlatformSetting(settingKey, '');
      }
    }

    const updated = await getSiteSettings();
    res.json({ site: updated });
  } catch (err) {
    return next(err);
  }
});

// Super Admin: Google OAuth 2.0 Settings (ready for custom domain)
router.get('/api/admin/settings/google', requireSuperAdmin, async (req, res, next) => {
  try {
    const [googleCfg, site] = await Promise.all([getGoogleAuthConfig(), getSiteSettings()]);
    res.json({
      enabled: googleCfg.rawEnabled,
      active: googleCfg.enabled,
      configured: googleCfg.configured,
      client_id: googleCfg.clientId,
      client_secret_masked: maskSecret(googleCfg.clientSecret),
      redirect_uri: buildGoogleRedirectUri(req, site),
    });
  } catch (err) {
    return next(err);
  }
});

router.put('/api/admin/settings/google', requireSuperAdmin, async (req, res, next) => {
  try {
    if (req.body?.enabled !== undefined) {
      await setPlatformSetting('google_auth_enabled', req.body.enabled ? '1' : '0');
    }
    if (typeof req.body?.client_id === 'string') {
      await setPlatformSetting('google_client_id', req.body.client_id.trim());
    }
    if (typeof req.body?.client_secret === 'string' && req.body.client_secret.trim()) {
      await setPlatformSetting('google_client_secret', req.body.client_secret.trim());
    }
    const [googleCfg, site] = await Promise.all([getGoogleAuthConfig(), getSiteSettings()]);
    res.json({
      enabled: googleCfg.rawEnabled,
      active: googleCfg.enabled,
      configured: googleCfg.configured,
      client_id: googleCfg.clientId,
      client_secret_masked: maskSecret(googleCfg.clientSecret),
      redirect_uri: buildGoogleRedirectUri(req, site),
    });
  } catch (err) {
    return next(err);
  }
});

// Super Admin: System Settings, Super Admin Account & Security Audit
router.get('/api/admin/settings/system', requireSuperAdmin, async (req, res, next) => {
  try {
    const sys = await getSystemSettings();
    const db = getPool();
    const [adminRows] = await db.query(
      'SELECT id, name, email, password_hash FROM users WHERE id = ? LIMIT 1',
      [req.user.id]
    );
    const adminUser = adminRows[0];
    const isDefaultWeakPass = adminUser ? verifyPassword('admin12345', adminUser.password_hash) : false;

    const secretStrong = Boolean(process.env.SESSION_SECRET && process.env.SESSION_SECRET.length >= 32);
    const audit = [
      { key: 'headers', label: 'HTTP Security Headers (CSP, X-Frame, nosniff, Permissions)', ok: true },
      { key: 'rate_limit', label: 'Brute-force Rate Limiter (Login, Register & WA Spam)', ok: true },
      { key: 'csrf', label: 'Same-Origin CSRF Check & Cookie HttpOnly/SameSite=Lax', ok: true },
      { key: 'upload_sig', label: 'Validasi Magic-Byte File Gambar Upload', ok: true },
      { key: 'csv_safe', label: 'Proteksi CSV Formula Injection', ok: true },
      { key: 'session_secret', label: 'SESSION_SECRET kuat (>= 32 karakter)', ok: secretStrong },
      { key: 'admin_password', label: 'Password Super Admin bukan default (admin12345)', ok: !isDefaultWeakPass },
      { key: 'https_cookie', label: 'Mode Produksi HTTPS (NODE_ENV=production & COOKIE_SECURE=1)', ok: process.env.NODE_ENV === 'production' && process.env.COOKIE_SECURE === '1' },
    ];

    const [planList] = await db.query('SELECT id, name, slug, price, max_products, max_ai_replies FROM plans WHERE is_active = 1 ORDER BY price ASC, id ASC');

    res.json({
      system: sys,
      plans: planList,
      account: { id: adminUser?.id, name: adminUser?.name || '', email: adminUser?.email || '' },
      env_summary: {
        node_version: process.version,
        port: config.PORT,
        base_path: config.BASE_PATH || '/',
        db_host: config.DB_HOST,
        db_name: config.DB_NAME,
        env_mode: process.env.NODE_ENV || 'development',
      },
      audit,
    });
  } catch (err) {
    return next(err);
  }
});

router.put('/api/admin/settings/system', requireSuperAdmin, async (req, res, next) => {
  try {
    if (req.body?.max_active_tenants !== undefined) {
      const val = Math.max(1, Math.min(100, parseInt(req.body.max_active_tenants, 10) || 5));
      await setPlatformSetting('max_active_tenants', String(val));
    }
    if (req.body?.trial_days !== undefined) {
      const val = Math.max(1, Math.min(365, parseInt(req.body.trial_days, 10) || 5));
      await setPlatformSetting('trial_days', String(val));
    }
    if (req.body?.trial_plan_id !== undefined) {
      const pid = parseInt(req.body.trial_plan_id, 10);
      await setPlatformSetting('trial_plan_id', pid > 0 ? String(pid) : '');
    }
    if (req.body?.allow_public_register !== undefined) {
      await setPlatformSetting('allow_public_register', req.body.allow_public_register ? '1' : '0');
    }

    const db = getPool();
    const newName = typeof req.body?.admin_name === 'string' ? req.body.admin_name.trim() : '';
    const newEmail = typeof req.body?.admin_email === 'string' ? req.body.admin_email.trim().toLowerCase() : '';
    const currentPassword = String(req.body?.current_password || '');
    const newPassword = String(req.body?.new_password || '');

    if (newName || newEmail || newPassword) {
      const [rows] = await db.query('SELECT id, name, email, password_hash FROM users WHERE id = ? LIMIT 1', [req.user.id]);
      const me = rows[0];
      if (!me) return res.status(404).json({ error: 'Akun tidak ditemukan.' });

      if (newPassword || (newEmail && newEmail !== me.email)) {
        if (!currentPassword || !verifyPassword(currentPassword, me.password_hash)) {
          return res.status(400).json({ error: 'Kata sandi saat ini wajib benar untuk mengubah email atau password Super Admin.' });
        }
      }
      if (newPassword && newPassword.length < 8) {
        return res.status(400).json({ error: 'Password baru Super Admin minimal 8 karakter.' });
      }
      if (newEmail && newEmail !== me.email) {
        const [dup] = await db.query('SELECT id FROM users WHERE email = ? AND id != ? LIMIT 1', [newEmail, me.id]);
        if (dup.length) return res.status(409).json({ error: 'Email tersebut sudah digunakan akun lain.' });
      }

      const finalName = newName || me.name;
      const finalEmail = newEmail || me.email;
      const finalHash = newPassword ? hashPassword(newPassword) : me.password_hash;
      await db.query(
        'UPDATE users SET name = ?, email = ?, password_hash = ? WHERE id = ?',
        [finalName, finalEmail, finalHash, me.id]
      );
      setSessionCookie(res, { id: me.id, role: 'super_admin', name: finalName, email: finalEmail, tenant_id: null }, req);
    }

    const updated = await getSystemSettings();
    res.json({ ok: true, system: updated });
  } catch (err) {
    return next(err);
  }
});

// Super Admin: Expiring Tenants Reminder (<= 3 days)
router.get('/api/admin/expiring-tenants', requireSuperAdmin, async (req, res, next) => {
  try {
    const db = getPool();
    const [rows] = await db.query(
      `SELECT t.id, t.name, t.store_phone, t.wa_number, t.expired_at, p.name AS plan_name, u.email AS owner_email
       FROM tenants t
       JOIN plans p ON p.id = t.plan_id
       LEFT JOIN users u ON u.tenant_id = t.id AND u.role = 'tenant'
       WHERE t.is_suspended = 0 AND t.expired_at IS NOT NULL AND t.expired_at <= DATE_ADD(NOW(), INTERVAL 3 DAY)
       ORDER BY t.expired_at ASC`
    );
    res.json({ tenants: rows });
  } catch (err) {
    return next(err);
  }
});

// Super Admin: Owner's own WhatsApp session
router.get('/api/admin/wa/status', requireSuperAdmin, (req, res) => {
  res.json({ wa: getAdminWaStatus() });
});

router.post('/api/admin/wa/connect', requireSuperAdmin, async (req, res) => {
  try {
    const wa = await startAdminWaSession();
    res.json({ wa });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post('/api/admin/wa/disconnect', requireSuperAdmin, async (req, res) => {
  const wa = await stopAdminWaSession(false);
  res.json({ wa });
});

router.post('/api/admin/wa/logout', requireSuperAdmin, async (req, res) => {
  const wa = await stopAdminWaSession(true);
  res.json({ wa });
});

router.post('/api/admin/wa/send-test', requireSuperAdmin, async (req, res) => {
  try {
    const phone = String(req.body?.phone || '').trim();
    const text = String(req.body?.text || '').trim();
    if (!phone || !text) {
      return res.status(400).json({ error: 'Nomor tujuan dan isi pesan wajib diisi.' });
    }
    await sendAdminWaMessage(phone, text);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post('/api/admin/tenants/:id/remind-expiry', requireSuperAdmin, async (req, res, next) => {
  try {
    const tenantId = parseInt(req.params.id, 10);
    const tenant = await getTenantWithPlan(tenantId);
    if (!tenant) return res.status(404).json({ error: 'Tenant tidak ditemukan.' });
    const targetPhone = String(tenant.store_phone || tenant.wa_number || '').replace(/[^\d]/g, '');
    const expStr = tenant.expired_at ? new Date(tenant.expired_at).toLocaleDateString('id-ID') : '-';
    const msg = `Halo Admin *${tenant.name}*, masa aktif paket *${tenant.plan_name}* Biject WA akan berakhir pada *${expStr}*. Segera hubungi Super Admin untuk perpanjangan agar layanan bot WhatsApp tidak terputus.`;

    let sent = false;
    let sentVia = 'none';
    if (targetPhone.length >= 8) {
      // Prefer sending from Super Admin's own WhatsApp session if connected
      if (getAdminWaStatus().status === 'connected') {
        try {
          await sendAdminWaMessage(targetPhone, msg);
          sent = true;
          sentVia = 'admin_wa';
        } catch {
          // fallback below
        }
      }
      const intl = targetPhone.startsWith('0') ? '62' + targetPhone.slice(1) : targetPhone;
      const jid = `${intl}@s.whatsapp.net`;
      if (!sent) {
        try {
          await sendManualMessage(tenantId, jid, msg);
          sent = true;
          sentVia = 'tenant_wa';
        } catch {
          await logMessage(tenantId, jid, tenant.name, 'out', msg, 'expiry_reminder');
        }
      } else {
        await logMessage(tenantId, jid, tenant.name, 'out', msg, 'expiry_reminder');
      }
    }
    res.json({ ok: true, sent, sent_via: sentVia, message: msg });
  } catch (err) {
    return next(err);
  }
});

// Super Admin: Lightweight JSON Database Backup (works on XAMPP & cPanel)
router.get('/api/admin/backup/json', requireSuperAdmin, async (req, res, next) => {
  try {
    const db = getPool();
    const tables = ['plans', 'tenants', 'products', 'orders', 'invoices', 'broadcasts', 'usage_logs'];
    const dump = { exported_at: new Date().toISOString(), tables: {} };
    for (const tbl of tables) {
      const [rows] = await db.query(`SELECT * FROM \`${tbl}\``);
      dump.tables[tbl] = rows;
    }
    const stamp = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="biject-wa-backup-${stamp}.json"`);
    res.send(JSON.stringify(dump, null, 2));
  } catch (err) {
    return next(err);
  }
});

// ========================
// TENANT (UMKM) ROUTES
// ========================
router.get('/api/tenant/dashboard', requireTenant, async (req, res, next) => {
  try {
    const tenantId = req.user.tenant_id;
    const db = getPool();
    const tenant = await getTenantWithPlan(tenantId);
    if (!tenant) return res.status(404).json({ error: 'Toko tidak ditemukan.' });

    const usage = await getUsage(tenantId);
    const [[prodCount]] = await db.query(
      'SELECT COUNT(*) AS total, SUM(CASE WHEN is_active = 1 THEN 1 ELSE 0 END) AS active FROM products WHERE tenant_id = ?',
      [tenantId]
    );
    const [[orderCounts]] = await db.query(
      `SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN status IN ('pending','awaiting_payment','awaiting_verification') THEN 1 ELSE 0 END) AS open_orders,
        SUM(CASE WHEN status = 'awaiting_verification' THEN 1 ELSE 0 END) AS need_verification,
        COALESCE(SUM(CASE WHEN status IN ('paid','shipped','completed') THEN total_amount ELSE 0 END), 0) AS paid_revenue
       FROM orders
       WHERE tenant_id = ?`,
      [tenantId]
    );

    res.json({
      tenant: {
        ...tenant,
        is_active_subscription: isTenantActive(tenant),
      },
      wa: getSessionStatus(tenantId),
      usage: {
        period_ym: currentPeriodYM(),
        ai_replies: Number(usage.ai_replies || 0),
        non_ai_replies: Number(usage.non_ai_replies || 0),
        max_ai_replies: Number(tenant.max_ai_replies || 0),
      },
      products: {
        total: Number(prodCount?.total || 0),
        active: Number(prodCount?.active || 0),
        max_products: Number(tenant.max_products || 0),
      },
      orders: {
        total: Number(orderCounts?.total || 0),
        open_orders: Number(orderCounts?.open_orders || 0),
        need_verification: Number(orderCounts?.need_verification || 0),
        paid_revenue: Number(orderCounts?.paid_revenue || 0),
      },
      ai_configured: (await getAiConfig()).configured,
    });
  } catch (err) {
    return next(err);
  }
});

// WA session control
router.get('/api/tenant/wa/status', requireTenant, async (req, res, next) => {
  try {
    const tenant = await getTenantWithPlan(req.user.tenant_id);
    res.json({
      wa: getSessionStatus(req.user.tenant_id),
      db_status: tenant?.wa_status || 'disconnected',
      wa_number: tenant?.wa_number || null,
      is_active_subscription: isTenantActive(tenant),
    });
  } catch (err) {
    return next(err);
  }
});

router.post('/api/tenant/wa/connect', requireTenant, async (req, res, next) => {
  try {
    const status = await startTenantSession(req.user.tenant_id);
    res.json({ wa: status });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

router.post('/api/tenant/wa/disconnect', requireTenant, async (req, res, next) => {
  try {
    const status = await stopTenantSession(req.user.tenant_id, false);
    res.json({ wa: status });
  } catch (err) {
    return next(err);
  }
});

router.post('/api/tenant/wa/logout', requireTenant, async (req, res, next) => {
  try {
    const status = await stopTenantSession(req.user.tenant_id, true);
    res.json({ wa: status });
  } catch (err) {
    return next(err);
  }
});

// Store & AI settings
router.get('/api/tenant/settings', requireTenant, async (req, res, next) => {
  try {
    const tenant = await getTenantWithPlan(req.user.tenant_id);
    if (!tenant) return res.status(404).json({ error: 'Toko tidak ditemukan.' });
    res.json({ tenant });
  } catch (err) {
    return next(err);
  }
});

router.put('/api/tenant/settings', requireTenant, async (req, res, next) => {
  try {
    const tenantId = req.user.tenant_id;
    const db = getPool();
    const curr = await getTenantWithPlan(tenantId);
    if (!curr) return res.status(404).json({ error: 'Toko tidak ditemukan.' });

    let qrisFile = curr.qris_file;
    if (req.body?.qris_data_url) {
      const saved = saveBase64Image(req.body.qris_data_url, 'qris', `t${tenantId}-qris`);
      if (qrisFile && qrisFile !== saved) removeUploadedFile(qrisFile);
      qrisFile = saved;
    } else if (req.body?.remove_qris === true && qrisFile) {
      removeUploadedFile(qrisFile);
      qrisFile = null;
    }

    await db.query(
      `UPDATE tenants
       SET name = ?, store_phone = ?, store_address = ?, store_description = ?,
           social_link = ?, open_time = ?, close_time = ?, open_days = ?,
           timezone = ?, closed_message = ?, shipping_info = ?, min_order_amount = ?,
           payment_info = ?, qris_file = ?, ai_persona = ?, welcome_message = ?,
           auto_reply_enabled = ?
       WHERE id = ?`,
      [
        req.body?.name ? String(req.body.name).trim() : curr.name,
        req.body?.store_phone !== undefined ? String(req.body.store_phone).trim() || null : curr.store_phone,
        req.body?.store_address !== undefined ? String(req.body.store_address).trim() || null : curr.store_address,
        req.body?.store_description !== undefined ? String(req.body.store_description).trim() || null : curr.store_description,
        req.body?.social_link !== undefined ? String(req.body.social_link).trim() || null : curr.social_link,
        req.body?.open_time !== undefined ? String(req.body.open_time).trim() || null : curr.open_time,
        req.body?.close_time !== undefined ? String(req.body.close_time).trim() || null : curr.close_time,
        req.body?.open_days !== undefined ? String(req.body.open_days).trim() || null : curr.open_days,
        req.body?.timezone !== undefined ? String(req.body.timezone).trim() || 'Asia/Makassar' : (curr.timezone || 'Asia/Makassar'),
        req.body?.closed_message !== undefined ? String(req.body.closed_message).trim() || null : curr.closed_message,
        req.body?.shipping_info !== undefined ? String(req.body.shipping_info).trim() || null : curr.shipping_info,
        req.body?.min_order_amount !== undefined ? Math.max(0, parseInt(req.body.min_order_amount, 10) || 0) : (curr.min_order_amount || 0),
        req.body?.payment_info !== undefined ? String(req.body.payment_info).trim() || null : curr.payment_info,
        qrisFile,
        req.body?.ai_persona !== undefined ? String(req.body.ai_persona).trim() || null : curr.ai_persona,
        req.body?.welcome_message !== undefined ? String(req.body.welcome_message).trim() || null : curr.welcome_message,
        req.body?.auto_reply_enabled !== undefined ? (req.body.auto_reply_enabled ? 1 : 0) : (curr.auto_reply_enabled ?? 1),
        tenantId,
      ]
    );

    const updated = await getTenantWithPlan(tenantId);
    res.json({ tenant: updated });
  } catch (err) {
    return next(err);
  }
});

// Products CRUD
router.get('/api/tenant/products', requireTenant, async (req, res, next) => {
  try {
    const db = getPool();
    const [rows] = await db.query(
      'SELECT * FROM products WHERE tenant_id = ? ORDER BY created_at DESC',
      [req.user.tenant_id]
    );
    res.json({ products: rows });
  } catch (err) {
    return next(err);
  }
});

router.post('/api/tenant/products', requireTenant, async (req, res, next) => {
  try {
    const tenantId = req.user.tenant_id;
    const tenant = await getTenantWithPlan(tenantId);
    const db = getPool();

    const [[cnt]] = await db.query('SELECT COUNT(*) AS total FROM products WHERE tenant_id = ?', [tenantId]);
    if (Number(cnt?.total || 0) >= Number(tenant.max_products)) {
      return res.status(403).json({
        error: `Kuota produk paket ${tenant.plan_name} sudah penuh (${tenant.max_products} produk). Upgrade paket untuk menambah produk.`,
      });
    }

    const name = String(req.body?.name || '').trim();
    const price = Math.max(0, parseInt(req.body?.price, 10) || 0);
    if (!name) return res.status(400).json({ error: 'Nama produk wajib diisi.' });

    let imageUrl = null;
    if (req.body?.image_data_url) {
      imageUrl = saveBase64Image(req.body.image_data_url, 'products', `t${tenantId}-prod`);
    }

    const discountPrice = req.body?.discount_price !== undefined && req.body?.discount_price !== '' && req.body?.discount_price !== null
      ? Math.max(0, parseInt(req.body.discount_price, 10) || 0)
      : null;
    const rawVariants = req.body?.variants;
    let variantsJson = null;
    if (typeof rawVariants === 'string' && rawVariants.trim()) {
      const arr = rawVariants.split(',').map((s) => s.trim()).filter(Boolean).slice(0, 30);
      variantsJson = arr.length ? JSON.stringify(arr) : null;
    } else if (Array.isArray(rawVariants) && rawVariants.length) {
      variantsJson = JSON.stringify(rawVariants.map((s) => String(s).trim()).filter(Boolean).slice(0, 30));
    }

    const [result] = await db.query(
      `INSERT INTO products (tenant_id, name, sku, price, discount_price, variants_json, stock, unit, description, image_url, is_active)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        tenantId,
        name,
        req.body?.sku ? String(req.body.sku).trim() : null,
        price,
        discountPrice && discountPrice < price ? discountPrice : null,
        variantsJson,
        Math.max(0, parseInt(req.body?.stock, 10) || 0),
        String(req.body?.unit || 'pcs').trim() || 'pcs',
        req.body?.description ? String(req.body.description).trim() : null,
        imageUrl,
        req.body?.is_active === false || req.body?.is_active === 0 ? 0 : 1,
      ]
    );

    const [rows] = await db.query('SELECT * FROM products WHERE id = ?', [result.insertId]);
    res.status(201).json({ product: rows[0] });
  } catch (err) {
    return next(err);
  }
});

router.put('/api/tenant/products/:id', requireTenant, async (req, res, next) => {
  try {
    const tenantId = req.user.tenant_id;
    const id = parseInt(req.params.id, 10);
    const db = getPool();

    const [existing] = await db.query(
      'SELECT * FROM products WHERE id = ? AND tenant_id = ? LIMIT 1',
      [id, tenantId]
    );
    if (!existing.length) return res.status(404).json({ error: 'Produk tidak ditemukan.' });
    const curr = existing[0];

    let imageUrl = curr.image_url;
    if (req.body?.image_data_url) {
      const saved = saveBase64Image(req.body.image_data_url, 'products', `t${tenantId}-prod`);
      if (imageUrl && imageUrl !== saved) removeUploadedFile(imageUrl);
      imageUrl = saved;
    }

    const nextPrice = req.body?.price !== undefined ? Math.max(0, parseInt(req.body.price, 10) || 0) : curr.price;
    let nextDiscount = curr.discount_price;
    if (req.body?.discount_price !== undefined) {
      const parsedDisc = req.body.discount_price === '' || req.body.discount_price === null ? null : Math.max(0, parseInt(req.body.discount_price, 10) || 0);
      nextDiscount = parsedDisc && parsedDisc < nextPrice ? parsedDisc : null;
    }
    let nextVariants = curr.variants_json;
    if (req.body?.variants !== undefined) {
      if (typeof req.body.variants === 'string') {
        const arr = req.body.variants.split(',').map((s) => s.trim()).filter(Boolean).slice(0, 30);
        nextVariants = arr.length ? JSON.stringify(arr) : null;
      } else if (Array.isArray(req.body.variants)) {
        const arr = req.body.variants.map((s) => String(s).trim()).filter(Boolean).slice(0, 30);
        nextVariants = arr.length ? JSON.stringify(arr) : null;
      }
    }

    await db.query(
      `UPDATE products
       SET name = ?, sku = ?, price = ?, discount_price = ?, variants_json = ?, stock = ?, unit = ?, description = ?, image_url = ?, is_active = ?
       WHERE id = ? AND tenant_id = ?`,
      [
        req.body?.name !== undefined ? String(req.body.name).trim() : curr.name,
        req.body?.sku !== undefined ? String(req.body.sku).trim() || null : curr.sku,
        nextPrice,
        nextDiscount,
        nextVariants,
        req.body?.stock !== undefined ? Math.max(0, parseInt(req.body.stock, 10) || 0) : curr.stock,
        req.body?.unit !== undefined ? String(req.body.unit).trim() || 'pcs' : curr.unit,
        req.body?.description !== undefined ? String(req.body.description).trim() || null : curr.description,
        imageUrl,
        req.body?.is_active !== undefined ? (req.body.is_active ? 1 : 0) : curr.is_active,
        id,
        tenantId,
      ]
    );

    const [rows] = await db.query('SELECT * FROM products WHERE id = ?', [id]);
    res.json({ product: rows[0] });
  } catch (err) {
    return next(err);
  }
});

router.delete('/api/tenant/products/:id', requireTenant, async (req, res, next) => {
  try {
    const tenantId = req.user.tenant_id;
    const id = parseInt(req.params.id, 10);
    const db = getPool();

    const [existing] = await db.query(
      'SELECT image_url FROM products WHERE id = ? AND tenant_id = ? LIMIT 1',
      [id, tenantId]
    );
    if (!existing.length) return res.status(404).json({ error: 'Produk tidak ditemukan.' });
    if (existing[0].image_url) removeUploadedFile(existing[0].image_url);

    await db.query('DELETE FROM products WHERE id = ? AND tenant_id = ?', [id, tenantId]);
    res.json({ ok: true });
  } catch (err) {
    return next(err);
  }
});

// Orders management
const ALLOWED_ORDER_STATUSES = new Set([
  'pending',
  'awaiting_payment',
  'awaiting_verification',
  'paid',
  'shipped',
  'completed',
  'cancelled',
]);

router.get('/api/tenant/orders', requireTenant, async (req, res, next) => {
  try {
    const db = getPool();
    const statusFilter = String(req.query?.status || '').trim();
    let rows;
    if (statusFilter && ALLOWED_ORDER_STATUSES.has(statusFilter)) {
      [rows] = await db.query(
        'SELECT * FROM orders WHERE tenant_id = ? AND status = ? ORDER BY created_at DESC LIMIT 200',
        [req.user.tenant_id, statusFilter]
      );
    } else {
      [rows] = await db.query(
        'SELECT * FROM orders WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 200',
        [req.user.tenant_id]
      );
    }
    res.json({ orders: rows });
  } catch (err) {
    return next(err);
  }
});

function buildOrderStatusNotification(tenantName, order, status) {
  const rpTotal = 'Rp' + Number(order.total_amount || 0).toLocaleString('id-ID');
  const code = order.order_code;
  const shipExtra = status === 'shipped' && (order.courier || order.tracking_number)
    ? `\nKurir: *${order.courier || '-'}*\nNo. Resi: *${order.tracking_number || '-'}*`
    : '';
  const rejectExtra = (status === 'awaiting_payment' || status === 'cancelled') && order.reject_reason
    ? `\nAlasan: ${order.reject_reason}`
    : '';
  const messagesByStatus = {
    pending: `Halo Kak ${order.customer_name}, pesanan *${code}* (${rpTotal}) di *${tenantName}* saat ini berstatus *Pending* dan sedang diproses admin.`,
    awaiting_payment: `Halo Kak ${order.customer_name}, pesanan *${code}* (${rpTotal}) di *${tenantName}* berstatus *Menunggu Pembayaran*.${rejectExtra}\nSilakan kirim foto bukti bayar ke chat ini setelah melakukan pembayaran.`,
    awaiting_verification: `Halo Kak ${order.customer_name}, bukti pembayaran pesanan *${code}* (${rpTotal}) sedang kami *verifikasi*. Mohon ditunggu ya!`,
    paid: `Halo Kak ${order.customer_name}, pembayaran untuk pesanan *${code}* (${rpTotal}) di *${tenantName}* sudah kami *TERIMA (LUNAS)*. Pesanan segera kami siapkan untuk pengiriman.`,
    shipped: `Halo Kak ${order.customer_name}, kabar baik! Pesanan *${code}* (${rpTotal}) dari *${tenantName}* sudah *DIKIRIM*.${shipExtra}\nMohon ditunggu sampai tiba di alamat tujuan.`,
    completed: `Halo Kak ${order.customer_name}, pesanan *${code}* di *${tenantName}* telah *SELESAI*. Terima kasih sudah berbelanja!`,
    cancelled: `Halo Kak ${order.customer_name}, mohon maaf pesanan *${code}* (${rpTotal}) di *${tenantName}* telah *DIBATALKAN*.${rejectExtra}\nSilakan hubungi admin toko jika ada pertanyaan.`,
  };
  return messagesByStatus[status] || `Update pesanan *${code}*: status diubah menjadi *${status}*.`;
}

router.put('/api/tenant/orders/:id/status', requireTenant, async (req, res, next) => {
  try {
    const tenantId = req.user.tenant_id;
    const id = parseInt(req.params.id, 10);
    const status = String(req.body?.status || '').trim();
    if (!ALLOWED_ORDER_STATUSES.has(status)) {
      return res.status(400).json({ error: 'Status pesanan tidak valid.' });
    }
    const db = getPool();
    const [existingRows] = await db.query(
      'SELECT * FROM orders WHERE id = ? AND tenant_id = ? LIMIT 1',
      [id, tenantId]
    );
    if (!existingRows.length) {
      return res.status(404).json({ error: 'Pesanan tidak ditemukan.' });
    }
    const prevOrder = existingRows[0];

    const courier = req.body?.courier !== undefined ? String(req.body.courier).trim() || null : prevOrder.courier;
    const trackingNumber = req.body?.tracking_number !== undefined ? String(req.body.tracking_number).trim() || null : prevOrder.tracking_number;
    const rejectReason = req.body?.reject_reason !== undefined ? String(req.body.reject_reason).trim() || null : (status === 'paid' ? null : prevOrder.reject_reason);

    await db.query(
      'UPDATE orders SET status = ?, courier = ?, tracking_number = ?, reject_reason = ? WHERE id = ? AND tenant_id = ?',
      [status, courier, trackingNumber, rejectReason, id, tenantId]
    );
    const [rows] = await db.query('SELECT * FROM orders WHERE id = ?', [id]);
    const updatedOrder = rows[0];

    let notifiedWa = false;
    let notifyReason = 'unchanged';
    let notifyMessage = null;

    const changed =
      prevOrder.status !== status ||
      (status === 'shipped' && (prevOrder.courier !== courier || prevOrder.tracking_number !== trackingNumber)) ||
      (req.body?.reject_reason && prevOrder.reject_reason !== rejectReason);

    if (changed && updatedOrder.customer_jid) {
      const tenant = await getTenantWithPlan(tenantId);
      notifyMessage = buildOrderStatusNotification(tenant?.name || 'Toko Kami', updatedOrder, status);

      if (updatedOrder.customer_jid === 'simulator@s.whatsapp.net') {
        await logMessage(tenantId, updatedOrder.customer_jid, updatedOrder.customer_name, 'out', notifyMessage, 'status_update');
        notifyReason = 'simulator_logged';
      } else {
        try {
          await sendManualMessage(tenantId, updatedOrder.customer_jid, notifyMessage);
          notifiedWa = true;
          notifyReason = 'sent';
        } catch (err) {
          await logMessage(tenantId, updatedOrder.customer_jid, updatedOrder.customer_name, 'out', notifyMessage, 'status_update');
          notifyReason = err.message || 'wa_disconnected';
        }
      }
    }

    res.json({
      order: updatedOrder,
      notified_wa: notifiedWa,
      notify_reason: notifyReason,
      notify_message: notifyMessage,
    });
  } catch (err) {
    return next(err);
  }
});

// Sales Reports & Export CSV
function parseDateRange(query) {
  const toRaw = String(query?.to || '').trim();
  const fromRaw = String(query?.from || '').trim();
  const toDate = /^\d{4}-\d{2}-\d{2}$/.test(toRaw) ? toRaw : new Date().toISOString().slice(0, 10);
  const defaultFrom = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const fromDate = /^\d{4}-\d{2}-\d{2}$/.test(fromRaw) ? fromRaw : defaultFrom;
  return { fromDate, toDate };
}

function csvCell(val) {
  let s = String(val ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return `"${s.replace(/"/g, '""')}"`;
}

// Tenant: active local shipping partners (only if Super Admin enabled feature AND plan allows it)
router.get('/api/tenant/shipping-partners', requireTenant, async (req, res, next) => {
  try {
    const tenant = await getTenantWithPlan(req.user.tenant_id);
    if (tenant?.allow_local_shipping !== undefined && Number(tenant.allow_local_shipping) === 0) {
      return res.json({ enabled: false, partners: [], blocked_by_plan: true });
    }
    const data = await getActiveShippingPartners();
    res.json(data);
  } catch (err) {
    return next(err);
  }
});

router.get('/api/tenant/reports', requireTenant, async (req, res, next) => {
  try {
    const tenantId = req.user.tenant_id;
    const tenant = await getTenantWithPlan(tenantId);
    if (tenant?.allow_reports !== undefined && Number(tenant.allow_reports) === 0) {
      return res.status(403).json({ error: `Fitur Laporan Penjualan belum termasuk di paket ${tenant.plan_name}. Hubungi Super Admin untuk upgrade.` });
    }
    const db = getPool();
    const { fromDate, toDate } = parseDateRange(req.query);

    const [orders] = await db.query(
      `SELECT id, order_code, customer_name, customer_phone, payment_method, items_json, total_amount, status, courier, tracking_number, created_at
       FROM orders
       WHERE tenant_id = ? AND DATE(created_at) BETWEEN ? AND ?
       ORDER BY created_at DESC`,
      [tenantId, fromDate, toDate]
    );

    let paidRevenue = 0;
    let totalOrders = orders.length;
    let paidOrders = 0;
    let cancelledOrders = 0;
    const byStatus = {};
    const byPayment = {};
    const dailyMap = new Map();
    const productMap = new Map();

    for (const o of orders) {
      byStatus[o.status] = (byStatus[o.status] || 0) + 1;
      const pm = o.payment_method || 'Lainnya';
      byPayment[pm] = (byPayment[pm] || 0) + 1;
      if (o.status === 'cancelled') cancelledOrders += 1;
      if (['paid', 'shipped', 'completed'].includes(o.status)) {
        const amt = Number(o.total_amount || 0);
        paidRevenue += amt;
        paidOrders += 1;
        const dKey = new Date(o.created_at).toISOString().slice(0, 10);
        const dCurr = dailyMap.get(dKey) || { date: dKey, label: dKey.slice(5), orders: 0, revenue: 0 };
        dCurr.orders += 1;
        dCurr.revenue += amt;
        dailyMap.set(dKey, dCurr);
        let items = [];
        try { items = JSON.parse(o.items_json || '[]'); } catch { items = []; }
        for (const it of items) {
          const key = String(it.name || 'Produk');
          const curr = productMap.get(key) || { name: key, qty: 0, revenue: 0 };
          curr.qty += Number(it.qty || 0);
          curr.revenue += Number(it.subtotal || (Number(it.price || 0) * Number(it.qty || 0)));
          productMap.set(key, curr);
        }
      }
    }

    const dailySeries = [...dailyMap.values()].sort((a, b) => a.date.localeCompare(b.date));
    const topProducts = [...productMap.values()].sort((a, b) => b.qty - a.qty).slice(0, 10);
    res.json({
      from: fromDate,
      to: toDate,
      summary: { total_orders: totalOrders, paid_orders: paidOrders, cancelled_orders: cancelledOrders, paid_revenue: paidRevenue },
      by_status: byStatus,
      by_payment: byPayment,
      daily_series: dailySeries,
      top_products: topProducts,
      orders: orders.slice(0, 100),
    });
  } catch (err) {
    return next(err);
  }
});

router.get('/api/tenant/reports/export.csv', requireTenant, async (req, res, next) => {
  try {
    const tenantId = req.user.tenant_id;
    const tenant = await getTenantWithPlan(tenantId);
    if (tenant?.allow_reports !== undefined && Number(tenant.allow_reports) === 0) {
      return res.status(403).json({ error: `Fitur Export CSV belum termasuk di paket ${tenant.plan_name}.` });
    }
    const db = getPool();
    const { fromDate, toDate } = parseDateRange(req.query);

    const [orders] = await db.query(
      `SELECT order_code, created_at, customer_name, customer_phone, address, payment_method, items_json, total_amount, status, courier, tracking_number
       FROM orders
       WHERE tenant_id = ? AND DATE(created_at) BETWEEN ? AND ?
       ORDER BY created_at DESC`,
      [tenantId, fromDate, toDate]
    );

    const header = ['Kode Order', 'Tanggal', 'Nama Pembeli', 'No HP', 'Alamat', 'Metode Bayar', 'Rincian Item', 'Total (Rp)', 'Status', 'Kurir', 'No Resi'];
    const lines = [header.map(csvCell).join(',')];

    for (const o of orders) {
      let items = [];
      try { items = JSON.parse(o.items_json || '[]'); } catch { items = []; }
      const itemSummary = items.map((i) => `${i.name} x${i.qty}`).join('; ');
      lines.push([
        o.order_code,
        new Date(o.created_at).toISOString().replace('T', ' ').slice(0, 19),
        o.customer_name,
        o.customer_phone,
        o.address,
        o.payment_method,
        itemSummary,
        o.total_amount,
        o.status,
        o.courier || '',
        o.tracking_number || '',
      ].map(csvCell).join(','));
    }

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="laporan-biject-wa-${fromDate}-sd-${toDate}.csv"`);
    res.send('\uFEFF' + lines.join('\r\n'));
  } catch (err) {
    return next(err);
  }
});

// Tenant: view available plans for upgrade
router.get('/api/tenant/plans', requireTenant, async (req, res, next) => {
  try {
    const db = getPool();
    const [plans] = await db.query('SELECT * FROM plans WHERE is_active = 1 ORDER BY price ASC, id ASC');
    res.json({ plans });
  } catch (err) {
    return next(err);
  }
});

// Broadcast Promo & Auto-Captured Customer Database (strictly gated by allow_broadcast / Business plan)
router.get('/api/tenant/broadcasts', requireTenant, async (req, res, next) => {
  try {
    const db = getPool();
    const tenantId = req.user.tenant_id;
    const tenant = await getTenantWithPlan(tenantId);
    const allowed = Boolean(Number(tenant?.allow_broadcast));

    const [history] = await db.query(
      'SELECT * FROM broadcasts WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 50',
      [tenantId]
    );
    const [[cntRow]] = await db.query(
      'SELECT COUNT(*) AS total FROM customers WHERE tenant_id = ?',
      [tenantId]
    );
    let customers = [];
    if (allowed) {
      [customers] = await db.query(
        'SELECT id, jid, phone, name, source, total_orders, last_chat_at, created_at FROM customers WHERE tenant_id = ? ORDER BY last_chat_at DESC LIMIT 200',
        [tenantId]
      );
    }
    res.json({
      allow_broadcast: allowed,
      plan_name: tenant?.plan_name || '',
      target_count: Number(cntRow?.total || 0),
      customers,
      broadcasts: history,
    });
  } catch (err) {
    return next(err);
  }
});

router.post('/api/tenant/broadcasts', requireTenant, async (req, res, next) => {
  try {
    const db = getPool();
    const tenantId = req.user.tenant_id;
    const tenant = await getTenantWithPlan(tenantId);
    if (!Number(tenant?.allow_broadcast)) {
      return res.status(403).json({ error: `Fitur Broadcast & Database Pelanggan khusus paket Business (saat ini: ${tenant?.plan_name}). Silakan tingkatkan paket Anda.` });
    }
    const title = String(req.body?.title || '').trim();
    const message = String(req.body?.message || '').trim();
    if (!title || !message) {
      return res.status(400).json({ error: 'Judul dan isi pesan promo wajib diisi.' });
    }

    const wa = getSessionStatus(tenantId);
    if (wa.status !== 'connected') {
      return res.status(400).json({ error: 'WhatsApp toko belum terhubung. Scan QR terlebih dahulu.' });
    }

    const [targets] = await db.query(
      `SELECT jid AS customer_jid
       FROM customers
       WHERE tenant_id = ? AND jid IS NOT NULL AND jid != 'simulator@s.whatsapp.net' AND jid LIKE '%@s.whatsapp.net'
       LIMIT 200`,
      [tenantId]
    );
    if (!targets.length) {
      return res.status(400).json({ error: 'Belum ada kontak pelanggan yang tersimpan otomatis.' });
    }

    const [ins] = await db.query(
      `INSERT INTO broadcasts (tenant_id, title, message, total_targets, status)
       VALUES (?, ?, ?, ?, 'sending')`,
      [tenantId, title, message, targets.length]
    );
    const broadcastId = ins.insertId;

    // Send sequentially in background with safe 2.5s delay to reduce ban risk
    setImmediate(async () => {
      let sent = 0;
      let failed = 0;
      for (const row of targets) {
        try {
          await sendManualMessage(tenantId, row.customer_jid, message);
          sent += 1;
        } catch {
          failed += 1;
        }
        await db.query('UPDATE broadcasts SET sent_count = ?, failed_count = ? WHERE id = ?', [sent, failed, broadcastId]);
        await new Promise((resolve) => setTimeout(resolve, 2500));
      }
      await db.query("UPDATE broadcasts SET status = 'completed', sent_count = ?, failed_count = ? WHERE id = ?", [sent, failed, broadcastId]);
    });

    const [created] = await db.query('SELECT * FROM broadcasts WHERE id = ?', [broadcastId]);
    res.status(201).json({ broadcast: created[0] });
  } catch (err) {
    return next(err);
  }
});

// Messages monitoring & manual reply
router.get('/api/tenant/messages', requireTenant, async (req, res, next) => {
  try {
    const db = getPool();
    const tenantId = req.user.tenant_id;
    const customerJid = String(req.query?.customer_jid || '').trim();

    if (customerJid) {
      const [messages] = await db.query(
        `SELECT id, customer_jid, customer_name, direction, body, message_type, created_at
         FROM messages
         WHERE tenant_id = ? AND customer_jid = ?
         ORDER BY created_at ASC
         LIMIT 200`,
        [tenantId, customerJid]
      );
      return res.json({ messages });
    }

    const [threads] = await db.query(
      `SELECT m1.customer_jid,
              COALESCE(m1.customer_name, m1.customer_jid) AS customer_name,
              m1.body AS last_body,
              m1.direction AS last_direction,
              m1.created_at AS last_at
       FROM messages m1
       INNER JOIN (
         SELECT customer_jid, MAX(id) AS max_id
         FROM messages
         WHERE tenant_id = ?
         GROUP BY customer_jid
       ) m2 ON m1.id = m2.max_id
       ORDER BY m1.created_at DESC
       LIMIT 100`,
      [tenantId]
    );
    res.json({ threads });
  } catch (err) {
    return next(err);
  }
});

router.post('/api/tenant/messages/send', requireTenant, async (req, res, next) => {
  try {
    const tenant = await getTenantWithPlan(req.user.tenant_id);
    if (tenant?.allow_manual_reply !== undefined && Number(tenant.allow_manual_reply) === 0) {
      return res.status(403).json({ error: `Fitur balas pesan manual belum termasuk di paket ${tenant.plan_name}.` });
    }
    const customerJid = String(req.body?.customer_jid || '').trim();
    const text = String(req.body?.text || '').trim();
    if (!customerJid || !text) {
      return res.status(400).json({ error: 'Tujuan dan isi pesan wajib diisi.' });
    }
    await sendManualMessage(req.user.tenant_id, customerJid, text);
    res.json({ ok: true });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

// Built-in simulator for testing AI & checkout flow from dashboard without QR scan
router.post('/api/tenant/simulator', requireTenant, async (req, res, next) => {
  try {
    const tenantId = req.user.tenant_id;
    const messageText = String(req.body?.message || '').trim();
    const simJid = String(req.body?.customer_jid || 'simulator@s.whatsapp.net').trim();
    const simName = String(req.body?.customer_name || 'Pembeli Simulasi').trim();
    if (!messageText) {
      return res.status(400).json({ error: 'Pesan simulasi tidak boleh kosong.' });
    }

    await logMessage(tenantId, simJid, simName, 'in', messageText, 'simulator');
    const result = await handleIncomingMessage({
      tenantId,
      customerJid: simJid,
      customerName: simName,
      messageText,
    });
    if (result.replyText) {
      await logMessage(tenantId, simJid, simName, 'out', result.replyText, 'simulator');
    }

    res.json({ result });
  } catch (err) {
    return next(err);
  }
});

// SPA fallback for non-API paths
router.use((req, res, next) => {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ error: 'Endpoint API tidak ditemukan.' });
  }
  if (req.method === 'GET') {
    return renderIndexWithSeo(res).catch(next);
  }
  return next();
});

// Error handler (mask internal DB/500 error details from clients)
router.use((err, req, res, _next) => {
  console.error('[HTTP ERROR]', err.message);
  if (res.headersSent) return;
  const status = err.status || 500;
  const isInternalDbErr = typeof err.code === 'string' && err.code.startsWith('ER_');
  const message = status >= 500 && isInternalDbErr
    ? 'Terjadi kesalahan pada database server.'
    : (status >= 500 && process.env.NODE_ENV === 'production'
        ? 'Terjadi kesalahan pada server.'
        : (err.message || 'Terjadi kesalahan pada server.'));
  res.status(status).json({ error: message });
});

if (config.BASE_PATH) {
  app.use(config.BASE_PATH, router);
} else {
  app.use(router);
}

let server = null;

async function bootstrap() {
  try {
    await initDb();
    await restoreExistingSessions();
    await restoreAdminWaSession();
  } catch (err) {
    console.error('[STARTUP] Gagal terhubung ke MySQL:', err.message);
    console.error('[STARTUP] Pastikan MySQL di XAMPP sudah berjalan dan konfigurasi DB_* benar.');
    process.exitCode = 1;
    return;
  }

  server = app.listen(config.PORT, () => {
    console.log(`[SERVER] Biject WA berjalan di http://localhost:${config.PORT}${config.BASE_PATH}`);
    console.log(`[SERVER] Super Admin default: ${config.SUPER_ADMIN_EMAIL}`);
    console.log(`[SERVER] Gemini AI: ${config.GEMINI_API_KEY ? 'Aktif (' + config.GEMINI_MODEL + ')' : 'Belum diset (Mode Cadangan Non-AI aktif)'}`);
  });
}

async function gracefulShutdown(signal) {
  console.log(`\n[SHUTDOWN] Menerima ${signal}, menutup sesi WA dan MySQL...`);
  try {
    await shutdownAllSessions();
    await stopAdminWaSession(false);
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await closeDb();
  } catch (err) {
    console.error('[SHUTDOWN] Error:', err.message);
  } finally {
    process.exit(0);
  }
}

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

if (require.main === module) {
  bootstrap();
}

module.exports = { app, bootstrap };
