import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { createSession, findActiveSession, findUserById } from './db.js';

const RUNTIME_SECRET = process.env.JWT_SECRET || crypto.randomBytes(32).toString('hex');
const TOKEN_EXPIRY_HOURS = 24;

export async function hashPassword(password) {
  return bcrypt.hash(password, 10);
}

export async function verifyPassword(password, passwordHash) {
  return bcrypt.compare(password, passwordHash);
}

export async function createSessionForUser(userId) {
  const sessionId = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + TOKEN_EXPIRY_HOURS * 60 * 60 * 1000).toISOString();

  await createSession({ sessionId, userId, expiresAt });

  const token = jwt.sign({ userId: String(userId), sessionId }, RUNTIME_SECRET, {
    expiresIn: `${TOKEN_EXPIRY_HOURS}h`,
  });

  return { token, sessionId, expiresAt };
}

export function extractBearerToken(req) {
  const header = req.headers.authorization;
  if (!header || typeof header !== 'string') return null;
  if (!header.startsWith('Bearer ')) return null;
  const token = header.slice(7).trim();
  return token.length > 0 ? token : null;
}

export async function resolveAuthenticatedUser(req) {
  const token = extractBearerToken(req);
  if (!token) return null;

  try {
    const payload = jwt.verify(token, RUNTIME_SECRET);
    if (!payload || !payload.userId || typeof payload.sessionId !== 'string') {
      return null;
    }

    const session = await findActiveSession(payload.sessionId, String(payload.userId));
    if (!session) return null;

    const user = await findUserById(String(payload.userId));
    if (!user) return null;

    return { user, sessionId: payload.sessionId };
  } catch {
    return null;
  }
}

export async function requireAuth(req, res, next) {
  const authContext = await resolveAuthenticatedUser(req);
  if (!authContext) {
    return res.status(401).json({ error: 'Authentication required. Please sign in.' });
  }
  req.user = authContext.user;
  req.sessionId = authContext.sessionId;
  return next();
}
