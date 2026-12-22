const mysql = require('mysql2/promise');
const config = require('./config');
const { hashPassword } = require('./auth');

let pool = null;

function getPool() {
  if (!pool) {
    throw new Error('Database pool belum diinisialisasi. Panggil initDb() terlebih dahulu.');
  }
  return pool;
}

function slugify(text) {
  return String(text || 'toko')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'toko';
}

function currentPeriodYM(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

async function ensureDatabaseExists() {
  try {
    const conn = await mysql.createConnection({
      host: config.DB_HOST,
      port: config.DB_PORT,
      user: config.DB_USER,
      password: config.DB_PASS,
    });
    const safeDbName = config.DB_NAME.replace(/[^a-zA-Z0-9_]/g, '');
    await conn.query(
      `CREATE DATABASE IF NOT EXISTS \`${safeDbName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
    );
    await conn.end();
  } catch (err) {
    // On cPanel, database usually already exists and user may not have CREATE DATABASE privilege.
    console.warn('[DB] Catatan saat CREATE DATABASE:', err.message);
  }
}

async function runMigrations() {
  const db = getPool();

  await db.query(`
    CREATE TABLE IF NOT EXISTS plans (
      id INT AUTO_INCREMENT PRIMARY KEY,
      name VARCHAR(80) NOT NULL,
      slug VARCHAR(80) NOT NULL UNIQUE,
      price INT NOT NULL DEFAULT 0,
      duration_days INT NOT NULL DEFAULT 30,
      max_products INT NOT NULL DEFAULT 25,
      max_ai_replies INT NOT NULL DEFAULT 500,
      allow_ai TINYINT(1) NOT NULL DEFAULT 1,
      allow_checkout TINYINT(1) NOT NULL DEFAULT 1,
      allow_broadcast TINYINT(1) NOT NULL DEFAULT 0,
      is_active TINYINT(1) NOT NULL DEFAULT 1,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS tenants (
      id INT AUTO_INCREMENT PRIMARY KEY,
      name VARCHAR(150) NOT NULL,
      slug VARCHAR(120) NOT NULL UNIQUE,
      wa_status VARCHAR(30) NOT NULL DEFAULT 'disconnected',
      wa_number VARCHAR(40) NULL,
      plan_id INT NOT NULL,
      expired_at DATETIME NULL,
      is_suspended TINYINT(1) NOT NULL DEFAULT 0,
      store_phone VARCHAR(40) NULL,
      store_address TEXT NULL,
      payment_info TEXT NULL,
      qris_file VARCHAR(255) NULL,
      ai_persona TEXT NULL,
      welcome_message TEXT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      CONSTRAINT fk_tenants_plan FOREIGN KEY (plan_id) REFERENCES plans(id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS users (
      id INT AUTO_INCREMENT PRIMARY KEY,
      role ENUM('super_admin', 'tenant') NOT NULL DEFAULT 'tenant',
      name VARCHAR(120) NOT NULL,
      email VARCHAR(160) NOT NULL UNIQUE,
      password_hash VARCHAR(255) NOT NULL,
      tenant_id INT NULL,
      is_active TINYINT(1) NOT NULL DEFAULT 1,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT fk_users_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE SET NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS products (
      id INT AUTO_INCREMENT PRIMARY KEY,
      tenant_id INT NOT NULL,
      name VARCHAR(180) NOT NULL,
      sku VARCHAR(60) NULL,
      price INT NOT NULL DEFAULT 0,
      stock INT NOT NULL DEFAULT 0,
      unit VARCHAR(30) NOT NULL DEFAULT 'pcs',
      description TEXT NULL,
      image_url VARCHAR(255) NULL,
      is_active TINYINT(1) NOT NULL DEFAULT 1,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_products_tenant (tenant_id),
      CONSTRAINT fk_products_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS conversations (
      id INT AUTO_INCREMENT PRIMARY KEY,
      tenant_id INT NOT NULL,
      customer_jid VARCHAR(120) NOT NULL,
      customer_name VARCHAR(120) NULL,
      step VARCHAR(40) NOT NULL DEFAULT 'idle',
      cart_json LONGTEXT NULL,
      checkout_json LONGTEXT NULL,
      last_message TEXT NULL,
      last_role VARCHAR(20) NULL,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uq_conv_tenant_jid (tenant_id, customer_jid),
      CONSTRAINT fk_conv_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS orders (
      id INT AUTO_INCREMENT PRIMARY KEY,
      order_code VARCHAR(40) NOT NULL UNIQUE,
      tenant_id INT NOT NULL,
      customer_jid VARCHAR(120) NULL,
      customer_name VARCHAR(120) NOT NULL,
      customer_phone VARCHAR(40) NOT NULL,
      address TEXT NOT NULL,
      payment_method VARCHAR(40) NOT NULL DEFAULT 'Transfer Bank',
      items_json LONGTEXT NOT NULL,
      total_amount INT NOT NULL DEFAULT 0,
      notes TEXT NULL,
      status ENUM(
        'pending',
        'awaiting_payment',
        'awaiting_verification',
        'paid',
        'shipped',
        'completed',
        'cancelled'
      ) NOT NULL DEFAULT 'awaiting_payment',
      proof_file VARCHAR(255) NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_orders_tenant_status (tenant_id, status),
      CONSTRAINT fk_orders_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS usage_logs (
      id INT AUTO_INCREMENT PRIMARY KEY,
      tenant_id INT NOT NULL,
      period_ym CHAR(7) NOT NULL,
      ai_replies INT NOT NULL DEFAULT 0,
      non_ai_replies INT NOT NULL DEFAULT 0,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uq_usage_tenant_period (tenant_id, period_ym),
      CONSTRAINT fk_usage_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS messages (
      id BIGINT AUTO_INCREMENT PRIMARY KEY,
      tenant_id INT NOT NULL,
      customer_jid VARCHAR(120) NOT NULL,
      customer_name VARCHAR(120) NULL,
      direction ENUM('in', 'out') NOT NULL,
      body TEXT NOT NULL,
      message_type VARCHAR(30) NOT NULL DEFAULT 'text',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_messages_tenant_time (tenant_id, created_at),
      INDEX idx_messages_conv (tenant_id, customer_jid, created_at),
      CONSTRAINT fk_messages_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  // Safe incremental column migrations for extended store settings
  const extraTenantCols = [
    ['open_time', "VARCHAR(10) NULL"],
    ['close_time', "VARCHAR(10) NULL"],
    ['open_days', "VARCHAR(100) NULL"],
    ['timezone', "VARCHAR(40) NOT NULL DEFAULT 'Asia/Makassar'"],
    ['closed_message', "TEXT NULL"],
    ['shipping_info', "TEXT NULL"],
    ['min_order_amount', "INT NOT NULL DEFAULT 0"],
    ['store_description', "TEXT NULL"],
    ['social_link', "VARCHAR(255) NULL"],
    ['auto_reply_enabled', "TINYINT(1) NOT NULL DEFAULT 1"],
  ];

  for (const [colName, colDef] of extraTenantCols) {
    const [cols] = await db.query(
      `SHOW COLUMNS FROM tenants LIKE ?`,
      [colName]
    );
    if (cols.length === 0) {
      await db.query(`ALTER TABLE tenants ADD COLUMN \`${colName}\` ${colDef}`);
    }
  }

  const extraOrderCols = [
    ['courier', 'VARCHAR(80) NULL'],
    ['tracking_number', 'VARCHAR(100) NULL'],
    ['reject_reason', 'TEXT NULL'],
  ];
  for (const [colName, colDef] of extraOrderCols) {
    const [cols] = await db.query('SHOW COLUMNS FROM orders LIKE ?', [colName]);
    if (cols.length === 0) {
      await db.query(`ALTER TABLE orders ADD COLUMN \`${colName}\` ${colDef}`);
    }
  }

  const extraProductCols = [
    ['variants_json', 'TEXT NULL'],
    ['discount_price', 'INT NULL'],
  ];
  for (const [colName, colDef] of extraProductCols) {
    const [cols] = await db.query('SHOW COLUMNS FROM products LIKE ?', [colName]);
    if (cols.length === 0) {
      await db.query(`ALTER TABLE products ADD COLUMN \`${colName}\` ${colDef}`);
    }
  }

  await db.query(`
    CREATE TABLE IF NOT EXISTS invoices (
      id INT AUTO_INCREMENT PRIMARY KEY,
      invoice_code VARCHAR(40) NOT NULL UNIQUE,
      tenant_id INT NOT NULL,
      plan_id INT NOT NULL,
      amount INT NOT NULL DEFAULT 0,
      duration_days INT NOT NULL DEFAULT 30,
      status ENUM('unpaid', 'paid', 'cancelled') NOT NULL DEFAULT 'unpaid',
      notes TEXT NULL,
      paid_at DATETIME NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_invoices_tenant (tenant_id),
      CONSTRAINT fk_invoices_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE,
      CONSTRAINT fk_invoices_plan FOREIGN KEY (plan_id) REFERENCES plans(id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS broadcasts (
      id INT AUTO_INCREMENT PRIMARY KEY,
      tenant_id INT NOT NULL,
      title VARCHAR(150) NOT NULL,
      message TEXT NOT NULL,
      total_targets INT NOT NULL DEFAULT 0,
      sent_count INT NOT NULL DEFAULT 0,
      failed_count INT NOT NULL DEFAULT 0,
      status ENUM('draft', 'sending', 'completed', 'failed') NOT NULL DEFAULT 'sending',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_broadcasts_tenant (tenant_id),
      CONSTRAINT fk_broadcasts_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS platform_settings (
      setting_key VARCHAR(80) PRIMARY KEY,
      setting_value TEXT NULL,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS shipping_partners (
      id INT AUTO_INCREMENT PRIMARY KEY,
      name VARCHAR(120) NOT NULL,
      coverage_area VARCHAR(160) NULL,
      phone VARCHAR(40) NULL,
      base_fee INT NOT NULL DEFAULT 0,
      fee_note VARCHAR(255) NULL,
      is_active TINYINT(1) NOT NULL DEFAULT 1,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await db.query(
    `INSERT IGNORE INTO platform_settings (setting_key, setting_value) VALUES ('local_shipping_enabled', '0')`
  );

  // Safe incremental column migrations for granular subscription plan entitlements
  const extraPlanCols = [
    ['description', 'TEXT NULL'],
    ['allow_reports', 'TINYINT(1) NOT NULL DEFAULT 1'],
    ['allow_variants_discount', 'TINYINT(1) NOT NULL DEFAULT 1'],
    ['allow_local_shipping', 'TINYINT(1) NOT NULL DEFAULT 1'],
    ['allow_custom_persona', 'TINYINT(1) NOT NULL DEFAULT 1'],
    ['allow_manual_reply', 'TINYINT(1) NOT NULL DEFAULT 1'],
  ];
  for (const [colName, colDef] of extraPlanCols) {
    const [cols] = await db.query('SHOW COLUMNS FROM plans LIKE ?', [colName]);
    if (cols.length === 0) {
      await db.query(`ALTER TABLE plans ADD COLUMN \`${colName}\` ${colDef}`);
    }
  }

  // Auto-captured customer database (populated from every chat & order)
  await db.query(`
    CREATE TABLE IF NOT EXISTS customers (
      id INT AUTO_INCREMENT PRIMARY KEY,
      tenant_id INT NOT NULL,
      jid VARCHAR(120) NOT NULL,
      phone VARCHAR(40) NOT NULL,
      name VARCHAR(150) NULL,
      source ENUM('chat', 'order') NOT NULL DEFAULT 'chat',
      total_orders INT NOT NULL DEFAULT 0,
      last_chat_at DATETIME NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uq_customer_tenant_jid (tenant_id, jid),
      INDEX idx_customers_tenant (tenant_id),
      CONSTRAINT fk_customers_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
}

async function seedDefaults() {
  const db = getPool();

  const defaultPlans = [
    {
      name: 'Trial',
      slug: 'trial',
      description: 'Uji coba terbatas 5 hari untuk mengenal chatbot WhatsApp toko.',
      price: 0,
      duration_days: 5,
      max_products: 5,
      max_ai_replies: 20,
      allow_ai: 1,
      allow_checkout: 1,
      allow_broadcast: 0,
      allow_reports: 0,
      allow_variants_discount: 0,
      allow_local_shipping: 0,
      allow_custom_persona: 0,
      allow_manual_reply: 1,
    },
    {
      name: 'Basic',
      slug: 'basic',
      description: 'Cocok untuk toko baru dengan katalog hingga 25 produk.',
      price: 49000,
      duration_days: 30,
      max_products: 25,
      max_ai_replies: 300,
      allow_ai: 1,
      allow_checkout: 1,
      allow_broadcast: 0,
      allow_reports: 1,
      allow_variants_discount: 1,
      allow_local_shipping: 1,
      allow_custom_persona: 0,
      allow_manual_reply: 1,
    },
    {
      name: 'Pro',
      slug: 'pro',
      description: 'Untuk toko berkembang dengan kuota AI besar & laporan lengkap.',
      price: 99000,
      duration_days: 30,
      max_products: 100,
      max_ai_replies: 1500,
      allow_ai: 1,
      allow_checkout: 1,
      allow_broadcast: 0,
      allow_reports: 1,
      allow_variants_discount: 1,
      allow_local_shipping: 1,
      allow_custom_persona: 1,
      allow_manual_reply: 1,
    },
    {
      name: 'Business',
      slug: 'business',
      description: 'Paket lengkap dengan Broadcast Promo & Database Pelanggan Otomatis.',
      price: 199000,
      duration_days: 30,
      max_products: 500,
      max_ai_replies: 5000,
      allow_ai: 1,
      allow_checkout: 1,
      allow_broadcast: 1,
      allow_reports: 1,
      allow_variants_discount: 1,
      allow_local_shipping: 1,
      allow_custom_persona: 1,
      allow_manual_reply: 1,
    },
  ];

  for (const plan of defaultPlans) {
    await db.query(
      `INSERT IGNORE INTO plans
        (name, slug, description, price, duration_days, max_products, max_ai_replies,
         allow_ai, allow_checkout, allow_broadcast, allow_reports, allow_variants_discount,
         allow_local_shipping, allow_custom_persona, allow_manual_reply)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        plan.name,
        plan.slug,
        plan.description,
        plan.price,
        plan.duration_days,
        plan.max_products,
        plan.max_ai_replies,
        plan.allow_ai,
        plan.allow_checkout,
        plan.allow_broadcast,
        plan.allow_reports,
        plan.allow_variants_discount,
        plan.allow_local_shipping,
        plan.allow_custom_persona,
        plan.allow_manual_reply,
      ]
    );
  }

  // One-time policy alignment: restrict Broadcast to Business plan by default
  const policyApplied = await getPlatformSetting('broadcast_business_only_v1', '0');
  if (policyApplied !== '1') {
    await db.query("UPDATE plans SET allow_broadcast = 0 WHERE slug IN ('trial', 'basic', 'pro')");
    await db.query("UPDATE plans SET allow_broadcast = 1 WHERE slug = 'business'");
    await setPlatformSetting('broadcast_business_only_v1', '1');
  }

  // Ensure default trial_plan_id points to the 'trial' plan if unset
  const existingTrialPlanId = await getPlatformSetting('trial_plan_id', '');
  if (!existingTrialPlanId) {
    const [tPlanRows] = await db.query("SELECT id FROM plans WHERE slug = 'trial' LIMIT 1");
    if (tPlanRows.length) {
      await setPlatformSetting('trial_plan_id', String(tPlanRows[0].id));
    }
  }

  const [existingAdmin] = await db.query(
    'SELECT id FROM users WHERE email = ? LIMIT 1',
    [config.SUPER_ADMIN_EMAIL]
  );

  if (existingAdmin.length === 0) {
    const hash = hashPassword(config.SUPER_ADMIN_PASSWORD);
    await db.query(
      `INSERT INTO users (role, name, email, password_hash, tenant_id, is_active)
       VALUES ('super_admin', 'Super Admin Biject WA', ?, ?, NULL, 1)`,
      [config.SUPER_ADMIN_EMAIL, hash]
    );
    console.log(`[DB] Super Admin dibuat: ${config.SUPER_ADMIN_EMAIL}`);
  }
}

async function initDb() {
  await ensureDatabaseExists();

  pool = mysql.createPool({
    host: config.DB_HOST,
    port: config.DB_PORT,
    database: config.DB_NAME,
    user: config.DB_USER,
    password: config.DB_PASS,
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0,
    timezone: '+00:00',
  });

  await pool.query('SELECT 1');
  await runMigrations();
  await seedDefaults();
  console.log(`[DB] Terhubung ke MySQL (${config.DB_NAME}) dan migrasi selesai.`);
  return pool;
}

async function closeDb() {
  if (pool) {
    await pool.end();
    pool = null;
  }
}

async function getTenantWithPlan(tenantId) {
  const db = getPool();
  const [rows] = await db.query(
    `SELECT t.*,
            p.name AS plan_name,
            p.slug AS plan_slug,
            p.price AS plan_price,
            p.duration_days AS plan_duration_days,
            p.max_products,
            p.max_ai_replies,
            p.description AS plan_description,
            p.allow_ai,
            p.allow_checkout,
            p.allow_broadcast,
            p.allow_reports,
            p.allow_variants_discount,
            p.allow_local_shipping,
            p.allow_custom_persona,
            p.allow_manual_reply
     FROM tenants t
     JOIN plans p ON p.id = t.plan_id
     WHERE t.id = ?
     LIMIT 1`,
    [tenantId]
  );
  return rows[0] || null;
}

function isTenantActive(tenant) {
  if (!tenant) return false;
  if (Number(tenant.is_suspended) === 1) return false;
  if (!tenant.expired_at) return false;
  return new Date(tenant.expired_at).getTime() > Date.now();
}

async function getUsage(tenantId, periodYM = currentPeriodYM()) {
  const db = getPool();
  const [rows] = await db.query(
    'SELECT ai_replies, non_ai_replies FROM usage_logs WHERE tenant_id = ? AND period_ym = ? LIMIT 1',
    [tenantId, periodYM]
  );
  return rows[0] || { ai_replies: 0, non_ai_replies: 0 };
}

async function incrementUsage(tenantId, isAi = false, periodYM = currentPeriodYM()) {
  const db = getPool();
  const col = isAi ? 'ai_replies' : 'non_ai_replies';
  await db.query(
    `INSERT INTO usage_logs (tenant_id, period_ym, ai_replies, non_ai_replies)
     VALUES (?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE ${col} = ${col} + 1`,
    [tenantId, periodYM, isAi ? 1 : 0, isAi ? 0 : 1]
  );
}

async function logMessage(tenantId, customerJid, customerName, direction, body, messageType = 'text') {
  const db = getPool();
  await db.query(
    `INSERT INTO messages (tenant_id, customer_jid, customer_name, direction, body, message_type)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [tenantId, customerJid, customerName || null, direction, String(body || '').slice(0, 4000), messageType]
  );
}

async function generateOrderCode(tenantId) {
  const db = getPool();
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  const prefix = `ORD-${y}${m}${d}-`;

  const [rows] = await db.query(
    'SELECT COUNT(*) AS cnt FROM orders WHERE order_code LIKE ?',
    [`${prefix}%`]
  );
  let seq = Number(rows[0]?.cnt || 0) + 1;
  let candidate = `${prefix}${String(seq).padStart(3, '0')}`;

  // Ensure uniqueness even under concurrent inserts
  for (let i = 0; i < 10; i++) {
    const [exists] = await db.query(
      'SELECT id FROM orders WHERE order_code = ? LIMIT 1',
      [candidate]
    );
    if (exists.length === 0) return candidate;
    seq += 1;
    candidate = `${prefix}${String(seq).padStart(3, '0')}`;
  }
  return `${prefix}${String(Date.now()).slice(-4)}-${tenantId}`;
}

async function generateUniqueTenantSlug(name) {
  const db = getPool();
  const base = slugify(name);
  let slug = base;
  for (let i = 1; i <= 50; i++) {
    const [rows] = await db.query('SELECT id FROM tenants WHERE slug = ? LIMIT 1', [slug]);
    if (rows.length === 0) return slug;
    slug = `${base}-${i}`;
  }
  return `${base}-${Date.now()}`;
}

async function generateInvoiceCode() {
  const db = getPool();
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  const prefix = `INV-${y}${m}${d}-`;
  const [rows] = await db.query('SELECT COUNT(*) AS cnt FROM invoices WHERE invoice_code LIKE ?', [`${prefix}%`]);
  let seq = Number(rows[0]?.cnt || 0) + 1;
  let candidate = `${prefix}${String(seq).padStart(3, '0')}`;
  for (let i = 0; i < 10; i++) {
    const [exists] = await db.query('SELECT id FROM invoices WHERE invoice_code = ? LIMIT 1', [candidate]);
    if (exists.length === 0) return candidate;
    seq += 1;
    candidate = `${prefix}${String(seq).padStart(3, '0')}`;
  }
  return `${prefix}${String(Date.now()).slice(-4)}`;
}

async function getPlatformSetting(key, fallback = null) {
  const db = getPool();
  const [rows] = await db.query('SELECT setting_value FROM platform_settings WHERE setting_key = ? LIMIT 1', [key]);
  return rows.length ? rows[0].setting_value : fallback;
}

async function setPlatformSetting(key, value) {
  const db = getPool();
  await db.query(
    `INSERT INTO platform_settings (setting_key, setting_value)
     VALUES (?, ?)
     ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
    [key, String(value ?? '')]
  );
}

async function getActiveShippingPartners() {
  const enabled = await getPlatformSetting('local_shipping_enabled', '0');
  if (enabled !== '1') return { enabled: false, partners: [] };
  const db = getPool();
  const [rows] = await db.query(
    'SELECT id, name, coverage_area, phone, base_fee, fee_note FROM shipping_partners WHERE is_active = 1 ORDER BY name ASC'
  );
  return { enabled: true, partners: rows };
}

async function getAiConfig() {
  let dbKey = '';
  let dbModel = '';
  try {
    dbKey = String((await getPlatformSetting('gemini_api_key', '')) || '').trim();
    dbModel = String((await getPlatformSetting('gemini_model', '')) || '').trim();
  } catch {
    // fallback to env if DB not ready
  }
  const apiKey = dbKey || config.GEMINI_API_KEY || '';
  const model = dbModel || config.GEMINI_MODEL || 'gemini-3.5-flash-lite';
  const source = dbKey ? 'database' : config.GEMINI_API_KEY ? 'env' : 'none';
  return { apiKey, model, source, configured: Boolean(apiKey) };
}

async function getSiteSettings() {
  const defaults = {
    site_name: 'Biject WA',
    site_tagline: 'Asisten WhatsApp untuk toko UMKM yang ingin balas cepat dan rapikan pesanan.',
    site_url: '',
    site_logo: '',
    site_favicon: '',
    contact_email: '',
    contact_phone: '',
    footer_text: 'Biject WA SaaS | Node.js, Express, Baileys v7, MySQL',
    seo_title: 'Biject WA - Dashboard SaaS Chatbot WhatsApp UMKM',
    seo_description: 'Platform SaaS chatbot WhatsApp multi-tenant untuk toko UMKM: katalog produk, AI Gemini, checkout otomatis, dan verifikasi pembayaran.',
    seo_keywords: 'chatbot whatsapp, saas umkm, katalog wa, order otomatis, biject wa',
    seo_og_image: '',
    seo_robots: 'index, follow',
  };
  try {
    const db = getPool();
    const keys = Object.keys(defaults);
    const [rows] = await db.query(
      'SELECT setting_key, setting_value FROM platform_settings WHERE setting_key IN (?)',
      [keys]
    );
    const out = { ...defaults };
    for (const r of rows) {
      if (r.setting_value !== null && r.setting_value !== undefined) {
        out[r.setting_key] = r.setting_value;
      }
    }
    return out;
  } catch {
    return defaults;
  }
}

async function upsertCustomer(tenantId, jid, name = null, source = 'chat') {
  if (!tenantId || !jid) return;
  const cleanJid = String(jid).trim();
  if (!cleanJid || cleanJid === 'simulator@s.whatsapp.net' || cleanJid.endsWith('@g.us') || cleanJid === 'status@broadcast') {
    return;
  }
  const phone = cleanJid.split('@')[0].replace(/[^\d+]/g, '') || cleanJid;
  const cleanName = name ? String(name).trim().slice(0, 150) : null;
  const isOrder = source === 'order';
  try {
    const db = getPool();
    await db.query(
      `INSERT INTO customers (tenant_id, jid, phone, name, source, total_orders, last_chat_at)
       VALUES (?, ?, ?, ?, ?, ?, NOW())
       ON DUPLICATE KEY UPDATE
         name = COALESCE(VALUES(name), name),
         source = IF(VALUES(source) = 'order', 'order', source),
         total_orders = total_orders + ?,
         last_chat_at = NOW()`,
      [tenantId, cleanJid, phone, cleanName, isOrder ? 'order' : 'chat', isOrder ? 1 : 0, isOrder ? 1 : 0]
    );
  } catch (err) {
    console.warn(`[DB] Gagal upsert customer tenant #${tenantId}:`, err.message);
  }
}

async function getSystemSettings() {
  const defaults = {
    max_active_tenants: config.MAX_ACTIVE_TENANTS,
    trial_days: 5,
    trial_plan_id: null,
    allow_public_register: true,
  };
  try {
    const [maxRaw, trialRaw, trialPlanRaw, regRaw] = await Promise.all([
      getPlatformSetting('max_active_tenants', ''),
      getPlatformSetting('trial_days', ''),
      getPlatformSetting('trial_plan_id', ''),
      getPlatformSetting('allow_public_register', ''),
    ]);
    return {
      max_active_tenants: maxRaw ? Math.max(1, parseInt(maxRaw, 10) || defaults.max_active_tenants) : defaults.max_active_tenants,
      trial_days: trialRaw ? Math.max(1, parseInt(trialRaw, 10) || 5) : defaults.trial_days,
      trial_plan_id: trialPlanRaw ? parseInt(trialPlanRaw, 10) || null : null,
      allow_public_register: regRaw === '' || regRaw === null ? true : regRaw === '1',
    };
  } catch {
    return defaults;
  }
}

async function getGoogleAuthConfig() {
  try {
    const [enabledRaw, idRaw, secretRaw] = await Promise.all([
      getPlatformSetting('google_auth_enabled', '0'),
      getPlatformSetting('google_client_id', ''),
      getPlatformSetting('google_client_secret', ''),
    ]);
    const clientId = String(idRaw || process.env.GOOGLE_CLIENT_ID || '').trim();
    const clientSecret = String(secretRaw || process.env.GOOGLE_CLIENT_SECRET || '').trim();
    const enabled = enabledRaw === '1' && Boolean(clientId) && Boolean(clientSecret);
    return {
      enabled,
      rawEnabled: enabledRaw === '1',
      clientId,
      clientSecret,
      configured: Boolean(clientId) && Boolean(clientSecret),
    };
  } catch {
    return { enabled: false, rawEnabled: false, clientId: '', clientSecret: '', configured: false };
  }
}

module.exports = {
  initDb,
  closeDb,
  getPool,
  slugify,
  currentPeriodYM,
  getTenantWithPlan,
  isTenantActive,
  getUsage,
  incrementUsage,
  logMessage,
  generateOrderCode,
  generateInvoiceCode,
  generateUniqueTenantSlug,
  getPlatformSetting,
  setPlatformSetting,
  getActiveShippingPartners,
  getAiConfig,
  getSiteSettings,
  getSystemSettings,
  upsertCustomer,
  getGoogleAuthConfig,
};
