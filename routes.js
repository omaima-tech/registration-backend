import express from 'express';
import {
  createSessionForUser,
  hashPassword,
  requireAuth,
  verifyPassword,
} from './auth.js';
import {
  bookSeatsForUser,
  cancelSeatsForUser,
  createUser,
  deactivateSession,
  ensureDbConnected,
  findUserByEmail,
  getAttendees,
  getRecentActivity,
  getSeats,
  getStats,
  logEvent,
  recordUserLogin,
} from './db.js';

export const apiRouter = express.Router();

const sseClients = new Set();

function broadcastUpdate(reason = 'update') {
  const payload = JSON.stringify({ reason, timestamp: new Date().toISOString() });
  for (const res of sseClients) {
    try {
      res.write(`event: sync\ndata: ${payload}\n\n`);
    } catch {
      sseClients.delete(res);
    }
  }
}

function isValidEmail(email) {
  return typeof email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
}

apiRouter.use(async (_req, res, next) => {
  try {
    await ensureDbConnected();
    return next();
  } catch (err) {
    console.error('Database connection error:', err);
    return res.status(503).json({ error: 'Database connection unavailable. Check MONGODB_URI.' });
  }
});

apiRouter.get('/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  sseClients.add(res);
  res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);

  const keepAlive = setInterval(() => {
    try {
      res.write(': keep-alive\n\n');
    } catch {
      clearInterval(keepAlive);
      sseClients.delete(res);
    }
  }, 25000);

  req.on('close', () => {
    clearInterval(keepAlive);
    sseClients.delete(res);
  });
});

apiRouter.get('/stats', async (_req, res) => {
  const stats = await getStats();
  res.json({ stats });
});

apiRouter.get('/overview', requireAuth, async (req, res) => {
  const [stats, seats, attendees, recentActivity] = await Promise.all([
    getStats(),
    getSeats(req.user.id),
    getAttendees(),
    getRecentActivity(30),
  ]);
  res.json({ stats, seats, attendees, recentActivity });
});

apiRouter.get('/seats', requireAuth, async (req, res) => {
  const seats = await getSeats(req.user.id);
  res.json({ seats });
});

apiRouter.get('/attendees', requireAuth, async (_req, res) => {
  const attendees = await getAttendees();
  res.json({ attendees });
});

apiRouter.get('/activity', requireAuth, async (_req, res) => {
  const recentActivity = await getRecentActivity(30);
  res.json({ recentActivity });
});

apiRouter.post('/auth/register', async (req, res) => {
  try {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const organization = typeof req.body?.organization === 'string' ? req.body.organization.trim().slice(0, 80) : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';

    if (name.length < 2 || name.length > 80) {
      return res.status(400).json({ error: 'Full name must be between 2 and 80 characters.' });
    }
    if (!isValidEmail(email) || email.length > 120) {
      return res.status(400).json({ error: 'Please provide a valid email address.' });
    }
    if (password.length < 6 || password.length > 128) {
      return res.status(400).json({ error: 'Password must be at least 6 characters long.' });
    }

    const existing = await findUserByEmail(email);
    if (existing) {
      return res.status(409).json({ error: 'An account with this email is already registered.' });
    }

    const passwordHash = await hashPassword(password);
    const user = await createUser({ name, email, organization, passwordHash });

    await logEvent({
      userId: user.id,
      userName: user.name,
      userOrg: user.organization,
      eventType: 'register',
      details: organization ? `Joined from ${organization}` : 'New attendee registered',
    });

    await logEvent({
      userId: user.id,
      userName: user.name,
      userOrg: user.organization,
      eventType: 'login',
      details: 'Initial session started',
    });

    const { token } = await createSessionForUser(user.id);
    const stats = await getStats();

    broadcastUpdate('register');

    return res.status(201).json({ token, user, stats });
  } catch (err) {
    console.error('Registration error:', err);
    return res.status(500).json({ error: 'Unable to complete registration right now.' });
  }
});

apiRouter.post('/auth/login', async (req, res) => {
  try {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';

    if (!isValidEmail(email) || !password) {
      return res.status(400).json({ error: 'Email and password are required.' });
    }

    const userRow = await findUserByEmail(email);
    if (!userRow) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    const passwordMatches = await verifyPassword(password, userRow.passwordHash);
    if (!passwordMatches) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    const updatedUser = await recordUserLogin(userRow.id);

    await logEvent({
      userId: updatedUser.id,
      userName: updatedUser.name,
      userOrg: updatedUser.organization,
      eventType: 'login',
      details: 'Signed in to portal',
    });

    const { token } = await createSessionForUser(updatedUser.id);
    const stats = await getStats();

    broadcastUpdate('login');

    return res.json({ token, user: updatedUser, stats });
  } catch (err) {
    console.error('Login error:', err);
    return res.status(500).json({ error: 'Unable to sign in right now.' });
  }
});

apiRouter.post('/auth/logout', requireAuth, async (req, res) => {
  await deactivateSession(req.sessionId, req.user.id);

  await logEvent({
    userId: req.user.id,
    userName: req.user.name,
    userOrg: req.user.organization,
    eventType: 'logout',
    details: 'Signed out of session',
  });

  const stats = await getStats();
  broadcastUpdate('logout');

  return res.json({ ok: true, stats });
});

apiRouter.post('/seats/book', requireAuth, async (req, res) => {
  const rawCodes = Array.isArray(req.body?.seatCodes) ? req.body.seatCodes : [];
  const seatCodes = [
    ...new Set(
      rawCodes
        .filter((code) => typeof code === 'string')
        .map((code) => code.trim().toUpperCase())
        .filter((code) => /^[A-E](?:[1-9]|1[0-2])$/.test(code)),
    ),
  ];

  if (seatCodes.length === 0) {
    return res.status(400).json({ error: 'Select at least one valid seat to book.' });
  }
  if (seatCodes.length > 8) {
    return res.status(400).json({ error: 'You can book up to 8 seats in a single reservation.' });
  }

  try {
    const result = await bookSeatsForUser({ user: req.user, seatCodes });
    if (!result.ok) {
      return res.status(409).json({
        error: `Seat(s) already booked: ${result.unavailable.join(', ')}`,
        unavailable: result.unavailable,
      });
    }

    await logEvent({
      userId: req.user.id,
      userName: req.user.name,
      userOrg: req.user.organization,
      eventType: 'book',
      details: `Booked ${result.booked.join(', ')} ($${result.totalAmount})`,
    });

    const [stats, seats] = await Promise.all([getStats(), getSeats(req.user.id)]);
    broadcastUpdate('book');

    return res.status(201).json({
      booked: result.booked,
      totalAmount: result.totalAmount,
      stats,
      seats,
    });
  } catch (err) {
    console.error('Seat booking error:', err);
    return res.status(500).json({ error: 'Unable to complete booking right now.' });
  }
});

apiRouter.post('/seats/cancel', requireAuth, async (req, res) => {
  const rawCodes = Array.isArray(req.body?.seatCodes) ? req.body.seatCodes : [];
  const seatCodes = [
    ...new Set(
      rawCodes
        .filter((code) => typeof code === 'string')
        .map((code) => code.trim().toUpperCase())
        .filter((code) => /^[A-E](?:[1-9]|1[0-2])$/.test(code)),
    ),
  ];

  if (seatCodes.length === 0) {
    return res.status(400).json({ error: 'Specify at least one seat code to release.' });
  }

  try {
    const result = await cancelSeatsForUser({ user: req.user, seatCodes });
    if (!result.ok) {
      return res.status(403).json({
        error: `You can only cancel seats booked by your account (${result.notOwned.join(', ')}).`,
      });
    }

    await logEvent({
      userId: req.user.id,
      userName: req.user.name,
      userOrg: req.user.organization,
      eventType: 'cancel',
      details: `Released ${result.released.join(', ')}`,
    });

    const [stats, seats] = await Promise.all([getStats(), getSeats(req.user.id)]);
    broadcastUpdate('cancel');

    return res.json({
      released: result.released,
      stats,
      seats,
    });
  } catch (err) {
    console.error('Seat cancel error:', err);
    return res.status(500).json({ error: 'Unable to release seats right now.' });
  }
});
