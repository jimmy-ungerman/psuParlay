import { Router } from 'express';
import bcrypt from 'bcryptjs';
import pool from '../db/index.js';
import { signToken, setAuthCookie, clearAuthCookie, requireAuth } from '../middleware/auth.js';
import { loginLimiter } from '../services/loginLimiter.js';

const router = Router();

// Compared against when the username doesn't exist, so an unknown name costs the same
// bcrypt time as a wrong password and response time doesn't reveal which usernames exist.
const DUMMY_HASH = '$2b$12$/RgSV76Iu4HXDJGDvQtHxOvzRLuVLMSiTb1HMG/2Kn9OlGCo3pKpW';

// GET /api/auth/me — returns current user from cookie session.
// Shape it exactly like /login and /register (id, not the token's userId) so the
// client sees a consistent user object whether it just logged in or refreshed.
// must_change_password is read live from the DB so an admin reset takes effect
// on the next page load and a completed change clears even with a stale token.
router.get('/me', requireAuth, async (req, res) => {
  const { userId, username, isAdmin, isLinkAdmin } = req.user;
  try {
    const { rows } = await pool.query('SELECT must_change_password FROM users WHERE id = $1', [userId]);
    if (rows.length === 0) return res.status(401).json({ error: 'Not authenticated' });
    res.json({
      user: { id: userId, username, isAdmin, isLinkAdmin, mustChangePassword: !!rows[0].must_change_password },
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/auth/login
router.post('/login', async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) return res.status(400).json({ error: 'Username and password required' });

  const who = { ip: req.ip, username };
  const retryAfter = loginLimiter.beginAttempt(who); // takes a slot; released in `finally`
  if (retryAfter > 0) {
    res.set('Retry-After', String(retryAfter));
    return res.status(429).json({
      error: `Too many failed attempts. Try again in ${Math.ceil(retryAfter / 60)} minute${retryAfter > 60 ? 's' : ''}.`,
    });
  }

  try {
    // Case-insensitive: phone keyboards capitalize the first letter, and usernames are unique ignoring case.
    const { rows } = await pool.query('SELECT * FROM users WHERE username = $1 COLLATE NOCASE', [username.trim()]);
    const user = rows[0];
    const passwordOk = await bcrypt.compare(password, user ? user.password_hash : DUMMY_HASH);
    if (!user || !passwordOk) {
      loginLimiter.recordFailure(who);
      return res.status(401).json({ error: 'Invalid username or password' });
    }
    loginLimiter.recordSuccess(who);

    setAuthCookie(res, signToken(user));
    res.json({
      user: {
        id: user.id,
        username: user.username,
        isAdmin: !!user.is_admin,
        isLinkAdmin: !!user.is_link_admin,
        mustChangePassword: !!user.must_change_password,
      },
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  } finally {
    loginLimiter.endAttempt(who);
  }
});

// POST /api/auth/change-password — set a new password.
// Only usable while must_change_password is set (a manually-created account or an
// admin-reset account logging in with its temporary password for the first time).
router.post('/change-password', requireAuth, async (req, res) => {
  const { newPassword } = req.body;
  if (!newPassword || newPassword.length < 6) {
    return res.status(400).json({ error: 'Password must be at least 6 characters' });
  }

  try {
    const { rows } = await pool.query('SELECT * FROM users WHERE id = $1', [req.user.userId]);
    const user = rows[0];
    if (!user) return res.status(401).json({ error: 'Not authenticated' });

    if (!user.must_change_password) {
      return res.status(403).json({ error: 'Password change is not required for this account' });
    }

    if (await bcrypt.compare(newPassword, user.password_hash)) {
      return res.status(400).json({ error: 'Pick a password different from the temporary one' });
    }

    const passwordHash = await bcrypt.hash(newPassword, 12);
    const { rows: updated } = await pool.query(
      'UPDATE users SET password_hash = $1, must_change_password = 0 WHERE id = $2 RETURNING *',
      [passwordHash, user.id]
    );

    setAuthCookie(res, signToken(updated[0]));
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/auth/logout
router.post('/logout', (req, res) => {
  clearAuthCookie(res);
  res.json({ ok: true });
});

// POST /api/auth/register
// - First ever registration (no users exist): no invite required, becomes admin
// - All subsequent registrations: invite token required
router.post('/register', async (req, res) => {
  const { username, password, inviteToken } = req.body;
  if (!username?.trim() || !password) {
    return res.status(400).json({ error: 'Username and password required' });
  }
  if (password.length < 6) {
    return res.status(400).json({ error: 'Password must be at least 6 characters' });
  }

  try {
    const { rows: existing } = await pool.query('SELECT COUNT(*) as count FROM users');
    const isFirstUser = existing[0].count === 0;

    if (!isFirstUser) {
      // Validate invite token
      if (!inviteToken) return res.status(400).json({ error: 'Invite token required' });

      const { rows: invites } = await pool.query(
        'SELECT * FROM invites WHERE token = $1 AND used_by IS NULL',
        [inviteToken]
      );
      if (invites.length === 0) return res.status(400).json({ error: 'Invalid or already used invite link' });
    }

    const { rows: taken } = await pool.query(
      'SELECT id FROM users WHERE username = $1 COLLATE NOCASE', [username.trim()]
    );
    if (taken.length > 0) return res.status(409).json({ error: 'Username already taken' });

    const passwordHash = await bcrypt.hash(password, 12);
    const { rows: users } = await pool.query(
      'INSERT INTO users (username, password_hash, is_admin) VALUES ($1, $2, $3) RETURNING *',
      [username.trim(), passwordHash, isFirstUser ? 1 : 0]
    );
    const user = users[0];

    if (!isFirstUser) {
      // Claim the invite with one conditional UPDATE. The check above is only a
      // fast failure: bcrypt.hash yielded, so a concurrent request may have used
      // the invite since. Whoever's UPDATE matches a row wins; the other backs out.
      let claimed;
      try {
        ({ rows: claimed } = await pool.query(
          'UPDATE invites SET used_by = $1, used_at = CURRENT_TIMESTAMP WHERE token = $2 AND used_by IS NULL RETURNING id',
          [user.id, inviteToken]
        ));
      } catch (err) {
        await pool.query('DELETE FROM users WHERE id = $1', [user.id]);
        throw err;
      }
      if (claimed.length === 0) {
        await pool.query('DELETE FROM users WHERE id = $1', [user.id]);
        return res.status(400).json({ error: 'Invalid or already used invite link' });
      }
    }

    setAuthCookie(res, signToken(user));
    res.status(201).json({
      user: {
        id: user.id,
        username: user.username,
        isAdmin: !!user.is_admin,
        isLinkAdmin: !!user.is_link_admin,
        mustChangePassword: !!user.must_change_password,
      },
    });
  } catch (err) {
    if (err.message?.includes('UNIQUE constraint failed')) return res.status(409).json({ error: 'Username already taken' });
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

export default router;
