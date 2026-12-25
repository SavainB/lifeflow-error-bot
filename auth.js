const crypto = require('node:crypto');

const SESSION_COOKIE_NAME = 'lifeflow_dash_session';
const DEFAULT_SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 heures

/**
 * Compare deux chaînes en temps constant via SHA-256 pour éviter les attaques temporelles.
 */
function timingSafeCompareStrings(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') {
    return false;
  }
  const hashA = crypto.createHash('sha256').update(a).digest();
  const hashB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

/**
 * Vérifie un mot de passe contre DASHBOARD_PASSWORD_HASH (scrypt/sha256) ou DASHBOARD_PASSWORD.
 */
function verifyPassword(candidate, { password, passwordHash } = {}) {
  if (typeof candidate !== 'string' || candidate.length === 0) {
    return false;
  }

  if (passwordHash && typeof passwordHash === 'string') {
    const trimmed = passwordHash.trim();
    if (trimmed.startsWith('scrypt:')) {
      const parts = trimmed.split(':');
      if (parts.length !== 3) return false;
      const [, salt, expectedHex] = parts;
      const derived = crypto.scryptSync(candidate, salt, 64);
      const expected = Buffer.from(expectedHex, 'hex');
      if (derived.length !== expected.length) return false;
      return crypto.timingSafeEqual(derived, expected);
    }

    const cleanHex = trimmed.startsWith('sha256:') ? trimmed.slice(7) : trimmed;
    const candidateHex = crypto.createHash('sha256').update(candidate).digest('hex');
    return timingSafeCompareStrings(candidateHex, cleanHex.toLowerCase());
  }

  if (password && typeof password === 'string' && password.length > 0) {
    return timingSafeCompareStrings(candidate, password);
  }

  return false;
}

/**
 * Indique si une protection par mot de passe est configurée sur le serveur.
 */
function isAuthConfigured({ password, passwordHash } = {}) {
  return Boolean(
    (typeof password === 'string' && password.length > 0) ||
      (typeof passwordHash === 'string' && passwordHash.trim().length > 0)
  );
}

/**
 * Crée un token de session signé (HMAC-SHA256) avec expiration.
 */
function createSessionToken(secret, { ttlMs = DEFAULT_SESSION_TTL_MS, now = Date.now() } = {}) {
  const payload = Buffer.from(
    JSON.stringify({ exp: now + ttlMs, nonce: crypto.randomBytes(12).toString('hex') })
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

/**
 * Vérifie la signature et l'expiration d'un token de session.
 */
function verifySessionToken(token, secret, { now = Date.now() } = {}) {
  if (typeof token !== 'string' || !token.includes('.') || !secret) {
    return false;
  }
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return false;

  const expectedSig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  if (!timingSafeCompareStrings(sig, expectedSig)) {
    return false;
  }

  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return typeof parsed.exp === 'number' && parsed.exp > now;
  } catch {
    return false;
  }
}

/**
 * Extrait les cookies d'un header HTTP Cookie.
 */
function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return cookies;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      cookies[key] = decodeURIComponent(val);
    }
  }
  return cookies;
}

/**
 * Construit l'en-tête Set-Cookie sécurisé.
 */
function buildSessionCookie(token, { isHttps = false, maxAgeSec = 12 * 60 * 60 } = {}) {
  const attrs = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'HttpOnly',
    'Path=/',
    'SameSite=Strict',
    `Max-Age=${maxAgeSec}`,
  ];
  if (isHttps) {
    attrs.push('Secure');
  }
  return attrs.join('; ');
}

/**
 * Lit un corps JSON HTTP avec limite de taille.
 */
function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

module.exports = {
  SESSION_COOKIE_NAME,
  verifyPassword,
  isAuthConfigured,
  createSessionToken,
  verifySessionToken,
  parseCookies,
  buildSessionCookie,
  readJsonBody,
};
