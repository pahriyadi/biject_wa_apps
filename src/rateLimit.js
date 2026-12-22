// Lightweight in-memory rate limiters (per customer WA spam + per IP auth brute-force protection)
const customerBuckets = new Map();
const authBuckets = new Map();

const WA_WINDOW_MS = 10 * 1000;
const WA_MAX_PER_WINDOW = 6;
const MAX_CLEANUP_SIZE = 5000;

function checkCustomerRateLimit(tenantId, customerJid) {
  if (customerJid === 'simulator@s.whatsapp.net') {
    return { allowed: true };
  }
  const now = Date.now();
  const key = `${tenantId}:${customerJid}`;
  let list = customerBuckets.get(key) || [];
  list = list.filter((ts) => now - ts < WA_WINDOW_MS);

  if (list.length >= WA_MAX_PER_WINDOW) {
    customerBuckets.set(key, list);
    return { allowed: false, retryAfterSec: Math.ceil((WA_WINDOW_MS - (now - list[0])) / 1000) };
  }

  list.push(now);
  customerBuckets.set(key, list);

  if (customerBuckets.size > MAX_CLEANUP_SIZE) {
    for (const [k, vals] of customerBuckets.entries()) {
      const fresh = vals.filter((ts) => now - ts < WA_WINDOW_MS);
      if (fresh.length === 0) customerBuckets.delete(k);
      else customerBuckets.set(k, fresh);
    }
  }
  return { allowed: true };
}

function createIpRateLimiter({ windowMs, maxAttempts, message }) {
  return function rateLimitMiddleware(req, res, next) {
    const now = Date.now();
    const rawIp = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown').split(',')[0].trim();
    const key = `${req.path}:${rawIp}`;
    let list = authBuckets.get(key) || [];
    list = list.filter((ts) => now - ts < windowMs);

    if (list.length >= maxAttempts) {
      const retrySec = Math.max(1, Math.ceil((windowMs - (now - list[0])) / 1000));
      res.setHeader('Retry-After', String(retrySec));
      return res.status(429).json({
        error: message || `Terlalu banyak percobaan. Coba lagi dalam ${retrySec} detik.`,
      });
    }

    list.push(now);
    authBuckets.set(key, list);

    if (authBuckets.size > MAX_CLEANUP_SIZE) {
      for (const [k, vals] of authBuckets.entries()) {
        const fresh = vals.filter((ts) => now - ts < windowMs);
        if (fresh.length === 0) authBuckets.delete(k);
        else authBuckets.set(k, fresh);
      }
    }
    return next();
  };
}

module.exports = { checkCustomerRateLimit, createIpRateLimiter };
