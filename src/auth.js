const crypto = require('crypto');
const config = require('./config');

const SCRYPT_KEYLEN = 64;

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password), salt, SCRYPT_KEYLEN).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  if (!storedHash || !storedHash.includes(':')) return false;
  const [salt, expectedHex] = storedHash.split(':');
  const actualBuf = crypto.scryptSync(String(password), salt, SCRYPT_KEYLEN);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (actualBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

function signToken(payload) {
  const data = {
    ...payload,
    exp: Date.now() + config.SESSION_TTL_MS,
  };
  const encoded = Buffer.from(JSON.stringify(data), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', config.SESSION_SECRET)
    .update(encoded)
    .digest('base64url');
  return `${encoded}.${sig}`;
}

function verifyToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  const expectedSig = crypto
    .createHmac('sha256', config.SESSION_SECRET)
    .update(encoded)
    .digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expectedBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expectedBuf.length) return null;
  if (!crypto.timingSafeEqual(sigBuf, expectedBuf)) return null;

  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed.exp !== 'number' || parsed.exp < Date.now()) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function parseCookies(cookieHeader) {
  const result = {};
  if (!cookieHeader) return result;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    result[key] = decodeURIComponent(val);
  }
  return result;
}

function setSessionCookie(res, payload, req = null) {
  const token = signToken(payload);
  const maxAgeSec = Math.floor(config.SESSION_TTL_MS / 1000);
  const pathVal = config.BASE_PATH || '/';
  const isHttps =
    (process.env.NODE_ENV === 'production' && process.env.COOKIE_SECURE === '1') ||
    (req && (req.secure || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https'));
  const secureFlag = isHttps ? '; Secure' : '';
  res.setHeader(
    'Set-Cookie',
    `${config.COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=${pathVal}; Max-Age=${maxAgeSec}${secureFlag}`
  );
  return token;
}

function clearSessionCookie(res) {
  const pathVal = config.BASE_PATH || '/';
  res.setHeader(
    'Set-Cookie',
    `${config.COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=${pathVal}; Max-Age=0`
  );
}

function getSessionFromReq(req) {
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies[config.COOKIE_NAME];
  if (!token) return null;
  return verifyToken(token);
}

function requireAuth(req, res, next) {
  const session = getSessionFromReq(req);
  if (!session) {
    return res.status(401).json({ error: 'Sesi berakhir atau belum login.' });
  }
  req.user = session;
  return next();
}

function requireSuperAdmin(req, res, next) {
  requireAuth(req, res, () => {
    if (req.user.role !== 'super_admin') {
      return res.status(403).json({ error: 'Akses khusus Super Admin.' });
    }
    return next();
  });
}

function requireTenant(req, res, next) {
  requireAuth(req, res, () => {
    if (req.user.role !== 'tenant' || !req.user.tenant_id) {
      return res.status(403).json({ error: 'Akses khusus akun UMKM.' });
    }
    return next();
  });
}

module.exports = {
  hashPassword,
  verifyPassword,
  signToken,
  verifyToken,
  setSessionCookie,
  clearSessionCookie,
  getSessionFromReq,
  requireAuth,
  requireSuperAdmin,
  requireTenant,
};
