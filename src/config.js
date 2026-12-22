const fs = require('fs');
const path = require('path');

function loadEnvFile(envPath) {
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex === -1) continue;
    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

const ROOT_DIR = path.resolve(__dirname, '..');
loadEnvFile(path.join(ROOT_DIR, '.env'));

function normalizeBasePath(raw) {
  if (!raw) return '';
  let bp = raw.trim();
  if (!bp || bp === '/') return '';
  if (!bp.startsWith('/')) bp = '/' + bp;
  if (bp.endsWith('/')) bp = bp.slice(0, -1);
  return bp;
}

const DATA_DIR = path.join(ROOT_DIR, 'data');
const AUTH_DIR = path.join(ROOT_DIR, 'auth_sessions');
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');

for (const dir of [
  DATA_DIR,
  AUTH_DIR,
  UPLOADS_DIR,
  path.join(UPLOADS_DIR, 'qris'),
  path.join(UPLOADS_DIR, 'products'),
  path.join(UPLOADS_DIR, 'proofs'),
  path.join(UPLOADS_DIR, 'branding'),
]) {
  fs.mkdirSync(dir, { recursive: true });
}

const config = {
  ROOT_DIR,
  DATA_DIR,
  AUTH_DIR,
  UPLOADS_DIR,
  PORT: parseInt(process.env.PORT || '3000', 10),
  BASE_PATH: normalizeBasePath(process.env.BASE_PATH || ''),
  SESSION_SECRET:
    process.env.SESSION_SECRET && process.env.SESSION_SECRET.length >= 16
      ? process.env.SESSION_SECRET
      : 'biject-wa-dev-secret-change-in-production-2026',
  SUPER_ADMIN_EMAIL: (process.env.SUPER_ADMIN_EMAIL || 'admin@bijectwa.com').trim().toLowerCase(),
  SUPER_ADMIN_PASSWORD: process.env.SUPER_ADMIN_PASSWORD || 'admin12345',
  DB_HOST: process.env.DB_HOST || 'localhost',
  DB_PORT: parseInt(process.env.DB_PORT || '3306', 10),
  DB_NAME: process.env.DB_NAME || 'biject_wa',
  DB_USER: process.env.DB_USER || 'root',
  DB_PASS: process.env.DB_PASS || '',
  GEMINI_API_KEY: (process.env.GEMINI_API_KEY || '').trim(),
  GEMINI_MODEL: (process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite').trim(),
  MAX_ACTIVE_TENANTS: Math.max(1, parseInt(process.env.MAX_ACTIVE_TENANTS || '5', 10)),
  COOKIE_NAME: 'biject_wa_session',
  SESSION_TTL_MS: 7 * 24 * 60 * 60 * 1000,
};

module.exports = config;
