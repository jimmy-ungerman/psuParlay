import jwt from 'jsonwebtoken';

// Placeholder secrets that ship with the repo (the code fallback and .env.example).
// Anyone can read them, so a token signed with one can be forged.
const DEV_SECRETS = new Set(['dev-secret-change-in-prod', 'dev-secret-change']);

// Local runs and tests fall back to the dev secret; production refuses to start
// without a real one rather than quietly accepting forgeable tokens.
export function resolveJwtSecret(env = process.env) {
  const secret = env.JWT_SECRET;
  const isBlank = !secret?.trim();
  if (env.NODE_ENV === 'production' && (isBlank || DEV_SECRETS.has(secret.trim()))) {
    throw new Error(
      `JWT_SECRET is ${isBlank ? 'not set' : 'a placeholder dev value'} but NODE_ENV=production. ` +
      'Set JWT_SECRET to a long random string (e.g. `openssl rand -base64 32`).'
    );
  }
  return secret || 'dev-secret-change-in-prod';
}

const JWT_SECRET = resolveJwtSecret();

export function signToken(user) {
  return jwt.sign(
    {
      userId: user.id,
      username: user.username,
      isAdmin: !!user.is_admin,
      isLinkAdmin: !!user.is_link_admin,
      mustChangePassword: !!user.must_change_password,
    },
    JWT_SECRET,
    { expiresIn: '7d' }
  );
}

export function setAuthCookie(res, token) {
  res.cookie('token', token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'strict',
    maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
  });
}

export function clearAuthCookie(res) {
  res.clearCookie('token');
}

export function requireAuth(req, res, next) {
  const token = req.cookies?.token;
  if (!token) return res.status(401).json({ error: 'Not authenticated' });

  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    clearAuthCookie(res);
    res.status(401).json({ error: 'Session expired' });
  }
}

export function requireAdmin(req, res, next) {
  requireAuth(req, res, () => {
    if (!req.user.isAdmin) return res.status(403).json({ error: 'Admin only' });
    next();
  });
}
