import mongoose from 'mongoose';

const SEAT_ROWS_CONFIG = [
  { row: 'A', tier: 'VIP', price: 120, count: 12 },
  { row: 'B', tier: 'Executive', price: 75, count: 12 },
  { row: 'C', tier: 'Executive', price: 75, count: 12 },
  { row: 'D', tier: 'Standard', price: 45, count: 12 },
  { row: 'E', tier: 'Standard', price: 45, count: 12 },
];

function buildInitialSeats() {
  const list = [];
  for (const cfg of SEAT_ROWS_CONFIG) {
    for (let num = 1; num <= cfg.count; num += 1) {
      list.push({
        code: `${cfg.row}${num}`,
        rowLabel: cfg.row,
        seatNumber: num,
        tier: cfg.tier,
        price: cfg.price,
        status: 'available',
        bookedByUserId: null,
        bookedByName: null,
        bookedByOrg: null,
        bookedAt: null,
      });
    }
  }
  return list;
}

const userSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true },
  email: { type: String, required: true, unique: true, lowercase: true, trim: true },
  organization: { type: String, default: '', trim: true },
  passwordHash: { type: String, required: true },
  loginCount: { type: Number, default: 0 },
  isLoggedIn: { type: Boolean, default: false },
  lastLoginAt: { type: Date, default: null },
  createdAt: { type: Date, default: Date.now },
});

const sessionSchema = new mongoose.Schema({
  sessionId: { type: String, required: true, unique: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  active: { type: Boolean, default: true },
  createdAt: { type: Date, default: Date.now },
  expiresAt: { type: Date, required: true },
});

const loginEventSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  userName: { type: String, required: true },
  userOrg: { type: String, default: '' },
  eventType: { type: String, required: true },
  details: { type: String, default: '' },
  createdAt: { type: Date, default: Date.now },
});

const seatSchema = new mongoose.Schema({
  code: { type: String, required: true, unique: true },
  rowLabel: { type: String, required: true },
  seatNumber: { type: Number, required: true },
  tier: { type: String, required: true },
  price: { type: Number, required: true },
  status: { type: String, enum: ['available', 'booked'], default: 'available' },
  bookedByUserId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  bookedByName: { type: String, default: null },
  bookedByOrg: { type: String, default: null },
  bookedAt: { type: Date, default: null },
});

const UserModel = mongoose.models.User || mongoose.model('User', userSchema);
const SessionModel = mongoose.models.Session || mongoose.model('Session', sessionSchema);
const LoginEventModel = mongoose.models.LoginEvent || mongoose.model('LoginEvent', loginEventSchema);
const SeatModel = mongoose.models.Seat || mongoose.model('Seat', seatSchema);

const memoryStore = {
  nextId: 1,
  users: [],
  sessions: [],
  events: [],
  seats: buildInitialSeats(),
};

function hasMongoUri() {
  return Boolean(process.env.MONGODB_URI && process.env.MONGODB_URI.trim().length > 0);
}

let seededMongo = false;

export async function ensureDbConnected() {
  if (!hasMongoUri()) {
    return 'memory';
  }

  if (mongoose.connection.readyState === 1) {
    if (!seededMongo) {
      await seedMongoSeatsIfEmpty();
    }
    return 'mongodb';
  }

  if (!globalThis.__seatLedgerMongoPromise) {
    globalThis.__seatLedgerMongoPromise = mongoose
      .connect(process.env.MONGODB_URI.trim(), {
        bufferCommands: false,
      })
      .then(async () => {
        await seedMongoSeatsIfEmpty();
        return mongoose;
      })
      .catch((err) => {
        globalThis.__seatLedgerMongoPromise = null;
        throw err;
      });
  }

  await globalThis.__seatLedgerMongoPromise;
  return 'mongodb';
}

async function seedMongoSeatsIfEmpty() {
  const existingCount = await SeatModel.countDocuments();
  if (existingCount === 0) {
    await SeatModel.insertMany(buildInitialSeats());
  }
  seededMongo = true;
}

function serializeUser(doc) {
  if (!doc) return null;
  return {
    id: String(doc._id || doc.id),
    name: doc.name,
    email: doc.email,
    organization: doc.organization || '',
    loginCount: Number(doc.loginCount || 0),
    isLoggedIn: Boolean(doc.isLoggedIn),
    lastLoginAt: doc.lastLoginAt ? new Date(doc.lastLoginAt).toISOString() : null,
    createdAt: doc.createdAt ? new Date(doc.createdAt).toISOString() : null,
  };
}

export async function findUserByEmail(email) {
  const normalized = email.trim().toLowerCase();
  if (hasMongoUri()) {
    const doc = await UserModel.findOne({ email: normalized }).lean();
    if (!doc) return null;
    return { ...serializeUser(doc), passwordHash: doc.passwordHash };
  }
  const found = memoryStore.users.find((u) => u.email === normalized);
  return found ? { ...found } : null;
}

export async function findUserById(userId) {
  if (hasMongoUri()) {
    if (!mongoose.Types.ObjectId.isValid(userId)) return null;
    const doc = await UserModel.findById(userId).lean();
    return serializeUser(doc);
  }
  const found = memoryStore.users.find((u) => u.id === String(userId));
  return found ? serializeUser(found) : null;
}

export async function createUser({ name, email, organization, passwordHash }) {
  const now = new Date();
  const normalizedEmail = email.trim().toLowerCase();

  if (hasMongoUri()) {
    const doc = await UserModel.create({
      name,
      email: normalizedEmail,
      organization: organization || '',
      passwordHash,
      loginCount: 1,
      isLoggedIn: true,
      lastLoginAt: now,
      createdAt: now,
    });
    return serializeUser(doc);
  }

  const id = String(memoryStore.nextId++);
  const user = {
    id,
    name,
    email: normalizedEmail,
    organization: organization || '',
    passwordHash,
    loginCount: 1,
    isLoggedIn: true,
    lastLoginAt: now.toISOString(),
    createdAt: now.toISOString(),
  };
  memoryStore.users.push(user);
  return serializeUser(user);
}

export async function recordUserLogin(userId) {
  const now = new Date();
  if (hasMongoUri()) {
    const doc = await UserModel.findByIdAndUpdate(
      userId,
      {
        $inc: { loginCount: 1 },
        $set: { isLoggedIn: true, lastLoginAt: now },
      },
      { new: true },
    ).lean();
    return serializeUser(doc);
  }

  const user = memoryStore.users.find((u) => u.id === String(userId));
  if (!user) return null;
  user.loginCount += 1;
  user.isLoggedIn = true;
  user.lastLoginAt = now.toISOString();
  return serializeUser(user);
}

export async function createSession({ sessionId, userId, expiresAt }) {
  const now = new Date();
  if (hasMongoUri()) {
    await SessionModel.create({
      sessionId,
      userId,
      active: true,
      createdAt: now,
      expiresAt: new Date(expiresAt),
    });
    return;
  }

  memoryStore.sessions.push({
    sessionId,
    userId: String(userId),
    active: true,
    createdAt: now.toISOString(),
    expiresAt,
  });
}

export async function findActiveSession(sessionId, userId) {
  const now = Date.now();
  if (hasMongoUri()) {
    if (!mongoose.Types.ObjectId.isValid(userId)) return null;
    const session = await SessionModel.findOne({
      sessionId,
      userId,
      active: true,
    }).lean();
    if (!session) return null;
    if (new Date(session.expiresAt).getTime() <= now) {
      await SessionModel.updateOne({ _id: session._id }, { $set: { active: false } });
      return null;
    }
    return session;
  }

  const session = memoryStore.sessions.find(
    (s) => s.sessionId === sessionId && s.userId === String(userId) && s.active,
  );
  if (!session) return null;
  if (new Date(session.expiresAt).getTime() <= now) {
    session.active = false;
    return null;
  }
  return session;
}

export async function deactivateSession(sessionId, userId) {
  const now = new Date();
  if (hasMongoUri()) {
    await SessionModel.updateOne({ sessionId }, { $set: { active: false } });
    const remaining = await SessionModel.countDocuments({
      userId,
      active: true,
      expiresAt: { $gt: now },
    });
    if (remaining === 0) {
      await UserModel.updateOne({ _id: userId }, { $set: { isLoggedIn: false } });
    }
    return;
  }

  const session = memoryStore.sessions.find((s) => s.sessionId === sessionId);
  if (session) session.active = false;

  const remaining = memoryStore.sessions.filter(
    (s) => s.userId === String(userId) && s.active && new Date(s.expiresAt).getTime() > now.getTime(),
  ).length;
  if (remaining === 0) {
    const user = memoryStore.users.find((u) => u.id === String(userId));
    if (user) user.isLoggedIn = false;
  }
}

export async function logEvent({ userId, userName, userOrg, eventType, details }) {
  const now = new Date();
  if (hasMongoUri()) {
    await LoginEventModel.create({
      userId,
      userName,
      userOrg: userOrg || '',
      eventType,
      details: details || '',
      createdAt: now,
    });
    return;
  }

  memoryStore.events.unshift({
    id: String(memoryStore.nextId++),
    userId: String(userId),
    userName,
    userOrg: userOrg || '',
    eventType,
    details: details || '',
    createdAt: now.toISOString(),
  });
}

export async function bookSeatsForUser({ user, seatCodes }) {
  const now = new Date();

  if (hasMongoUri()) {
    const existingSeats = await SeatModel.find({ code: { $in: seatCodes } }).lean();
    const byCode = new Map(existingSeats.map((s) => [s.code, s]));
    const unavailable = seatCodes.filter((c) => !byCode.has(c) || byCode.get(c).status !== 'available');

    if (unavailable.length > 0) {
      return { ok: false, status: 409, unavailable };
    }

    const claimed = [];
    for (const code of seatCodes) {
      const updated = await SeatModel.findOneAndUpdate(
        { code, status: 'available' },
        {
          $set: {
            status: 'booked',
            bookedByUserId: user.id,
            bookedByName: user.name,
            bookedByOrg: user.organization || '',
            bookedAt: now,
          },
        },
        { new: true },
      ).lean();

      if (!updated) {
        if (claimed.length > 0) {
          await SeatModel.updateMany(
            { code: { $in: claimed.map((s) => s.code) }, bookedByUserId: user.id },
            {
              $set: {
                status: 'available',
                bookedByUserId: null,
                bookedByName: null,
                bookedByOrg: null,
                bookedAt: null,
              },
            },
          );
        }
        return { ok: false, status: 409, unavailable: [code] };
      }
      claimed.push(updated);
    }

    const totalAmount = claimed.reduce((sum, s) => sum + Number(s.price), 0);
    return { ok: true, totalAmount, booked: claimed.map((s) => s.code) };
  }

  const unavailable = [];
  let totalAmount = 0;
  for (const code of seatCodes) {
    const seat = memoryStore.seats.find((s) => s.code === code);
    if (!seat || seat.status !== 'available') {
      unavailable.push(code);
    } else {
      totalAmount += Number(seat.price);
    }
  }
  if (unavailable.length > 0) {
    return { ok: false, status: 409, unavailable };
  }

  for (const code of seatCodes) {
    const seat = memoryStore.seats.find((s) => s.code === code);
    seat.status = 'booked';
    seat.bookedByUserId = String(user.id);
    seat.bookedByName = user.name;
    seat.bookedByOrg = user.organization || '';
    seat.bookedAt = now.toISOString();
  }

  return { ok: true, totalAmount, booked: seatCodes };
}

export async function cancelSeatsForUser({ user, seatCodes }) {
  if (hasMongoUri()) {
    const found = await SeatModel.find({ code: { $in: seatCodes } }).lean();
    const byCode = new Map(found.map((s) => [s.code, s]));
    const notOwned = seatCodes.filter((code) => {
      const s = byCode.get(code);
      return !s || s.status !== 'booked' || String(s.bookedByUserId) !== String(user.id);
    });

    if (notOwned.length > 0) {
      return { ok: false, status: 403, notOwned };
    }

    await SeatModel.updateMany(
      { code: { $in: seatCodes }, bookedByUserId: user.id },
      {
        $set: {
          status: 'available',
          bookedByUserId: null,
          bookedByName: null,
          bookedByOrg: null,
          bookedAt: null,
        },
      },
    );
    return { ok: true, released: seatCodes };
  }

  const notOwned = [];
  for (const code of seatCodes) {
    const seat = memoryStore.seats.find((s) => s.code === code);
    if (!seat || seat.status !== 'booked' || seat.bookedByUserId !== String(user.id)) {
      notOwned.push(code);
    }
  }
  if (notOwned.length > 0) {
    return { ok: false, status: 403, notOwned };
  }

  for (const code of seatCodes) {
    const seat = memoryStore.seats.find((s) => s.code === code);
    seat.status = 'available';
    seat.bookedByUserId = null;
    seat.bookedByName = null;
    seat.bookedByOrg = null;
    seat.bookedAt = null;
  }

  return { ok: true, released: seatCodes };
}

export async function getStats() {
  const users = hasMongoUri() ? await UserModel.find({}, 'loginCount isLoggedIn').lean() : memoryStore.users;
  const seats = hasMongoUri() ? await SeatModel.find({}).lean() : memoryStore.seats;

  const totalRegistered = users.length;
  const totalLogins = users.reduce((sum, u) => sum + Number(u.loginCount || 0), 0);
  const activeLoggedIn = users.filter((u) => Boolean(u.isLoggedIn)).length;

  const totalSeats = seats.length;
  const bookedSeatDocs = seats.filter((s) => s.status === 'booked');
  const bookedSeats = bookedSeatDocs.length;
  const availableSeats = totalSeats - bookedSeats;
  const totalRevenue = bookedSeatDocs.reduce((sum, s) => sum + Number(s.price), 0);
  const occupancyPercent = totalSeats > 0 ? Math.round((bookedSeats / totalSeats) * 100) : 0;

  const uniqueBookers = new Set(
    bookedSeatDocs.map((s) => (s.bookedByUserId ? String(s.bookedByUserId) : null)).filter(Boolean),
  ).size;

  const tierOrder = [
    { tier: 'VIP', price: 120 },
    { tier: 'Executive', price: 75 },
    { tier: 'Standard', price: 45 },
  ];

  const tierBreakdown = tierOrder.map(({ tier, price }) => {
    const tierSeats = seats.filter((s) => s.tier === tier);
    const tierBooked = tierSeats.filter((s) => s.status === 'booked').length;
    return {
      tier,
      price,
      total: tierSeats.length,
      booked: tierBooked,
      available: tierSeats.length - tierBooked,
    };
  });

  return {
    totalRegistered,
    totalLogins,
    activeLoggedIn,
    uniqueBookers,
    totalSeats,
    bookedSeats,
    availableSeats,
    occupancyPercent,
    totalRevenue,
    tierBreakdown,
  };
}

export async function getSeats(currentUserId = null) {
  const rows = hasMongoUri()
    ? await SeatModel.find({}).sort({ rowLabel: 1, seatNumber: 1 }).lean()
    : memoryStore.seats;

  const uid = currentUserId ? String(currentUserId) : null;

  return rows.map((row) => ({
    id: String(row._id || row.code),
    code: row.code,
    rowLabel: row.rowLabel,
    seatNumber: row.seatNumber,
    tier: row.tier,
    price: row.price,
    status: row.status,
    bookedAt: row.bookedAt ? new Date(row.bookedAt).toISOString() : null,
    bookedByName: row.bookedByName || null,
    bookedByOrg: row.bookedByOrg || null,
    isMine: uid !== null && row.bookedByUserId !== null && String(row.bookedByUserId) === uid,
  }));
}

export async function getAttendees() {
  const users = hasMongoUri()
    ? await UserModel.find({}).sort({ createdAt: -1 }).lean()
    : [...memoryStore.users].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

  const seats = hasMongoUri()
    ? await SeatModel.find({ status: 'booked' }).sort({ rowLabel: 1, seatNumber: 1 }).lean()
    : memoryStore.seats.filter((s) => s.status === 'booked');

  const seatsByUser = new Map();
  for (const seat of seats) {
    if (!seat.bookedByUserId) continue;
    const key = String(seat.bookedByUserId);
    if (!seatsByUser.has(key)) seatsByUser.set(key, []);
    seatsByUser.get(key).push({
      code: seat.code,
      tier: seat.tier,
      price: seat.price,
    });
  }

  return users.map((u) => {
    const id = String(u._id || u.id);
    const bookedSeats = seatsByUser.get(id) || [];
    return {
      id,
      name: u.name,
      organization: u.organization || '',
      loginCount: Number(u.loginCount || 0),
      isLoggedIn: Boolean(u.isLoggedIn),
      lastLoginAt: u.lastLoginAt ? new Date(u.lastLoginAt).toISOString() : null,
      createdAt: u.createdAt ? new Date(u.createdAt).toISOString() : null,
      bookedSeats,
      seatCount: bookedSeats.length,
    };
  });
}

export async function getRecentActivity(limit = 30) {
  const events = hasMongoUri()
    ? await LoginEventModel.find({}).sort({ createdAt: -1 }).limit(limit).lean()
    : memoryStore.events.slice(0, limit);

  return events.map((e) => ({
    id: String(e._id || e.id),
    eventType: e.eventType,
    details: e.details || '',
    createdAt: e.createdAt ? new Date(e.createdAt).toISOString() : null,
    userName: e.userName,
    userOrg: e.userOrg || '',
  }));
}
