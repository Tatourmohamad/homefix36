'use strict';
/**
 * HomeFix – משתמשים, סיסמאות, sessions והרשאות.
 *
 * מודל הרשאות (לכל בית בנפרד, ראו households.js): התפקיד הוא של
 * החברות בבית הפעיל, לא תכונה גלובלית של המשתמש.
 *   owner  (בעלים) – הכול בבית הזה, כולל ניהול חברים/הזמנות ואיפוס.
 *   tenant (דייר)  – קריאה + יצירה/עריכה/מחיקה של מכשירים, מטלות, תקלות
 *                    ומדריכים, סימון מטלות כבוצעו וייצוא דוחות.
 *   viewer (צופה)  – קריאה בלבד.
 * עמודת users.role נשארת לתאימות (מראה של תפקיד בבית כלשהו); מקור
 * האמת להרשאות הוא טבלת memberships.
 *
 * סיסמאות נשמרות כ־hash בלבד: scrypt עם salt ייחודי לכל משתמש.
 * Session token אקראי נשלח ללקוח ב־cookie, ובשרת נשמר רק ה־hash שלו
 * (SHA-256) עם תאריך תפוגה, כך שדליפת קובץ הנתונים לא חושפת tokens פעילים.
 */
const crypto = require('crypto');

const ROLES = ['owner', 'tenant', 'viewer'];
const ROLE_LABELS = { owner: 'בעלים', tenant: 'דייר', viewer: 'צופה' };
const MEMBER_ROLE_TO_ROLE = { 'בעלים': 'owner', 'דייר': 'tenant', 'צופה': 'viewer' };
const ROLE_TO_MEMBER_ROLE = { owner: 'בעלים', tenant: 'דייר', viewer: 'צופה' };
const ROLE_RANK = { viewer: 0, tenant: 1, owner: 2 };

const SESSION_COOKIE = 'homefix_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // שבוע
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 };
const KEY_LENGTH = 64;

// חשבון הדגמה למפעיל/בודק. הסיסמה עצמה מתועדת ב־README בלבד;
// כאן וב־seed נשמרים רק salt ו־hash מוכנים מראש.
const DEMO_EMAIL = 'owner@homefix.local';
const DEMO_USER = {
  id: 'user-demo',
  name: 'בעל הבית (הדגמה)',
  email: DEMO_EMAIL,
  role: 'owner',
  passwordAlgo: 'scrypt',
  passwordSalt: '069a1587bfc049724cce16f2fe0ce51f',
  passwordHash:
    '4d7ec5c38de7b1c61ec2cf2b4020aaeed30c4a1c3df77ee10fe1c2fe051dc2fab9930eb4ef067347953a8c7dc66da47c90204d4c681e0d7021fcce0b53f38383',
  // גרסת האנדרואיד מאמתת מקומית עם PBKDF2 – אותו חשבון הדגמה, hash נפרד.
  localPasswordAlgo: 'pbkdf2-sha256',
  localPasswordSalt: '8b8e1b8099856a220bdd2fe82c70cea4',
  localPasswordHash: 'ffe8dbf3d43533324f562ee1aacedd777dec2dc0eea20a990dff396f04d844aa',
  localPasswordIterations: 60000,
  createdAt: null,
};

function normalizeEmail(email) {
  return typeof email === 'string' ? email.trim().toLowerCase() : '';
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, KEY_LENGTH, SCRYPT_PARAMS);
  return {
    passwordAlgo: 'scrypt',
    passwordSalt: salt.toString('hex'),
    passwordHash: hash.toString('hex'),
  };
}

function verifyPassword(password, user) {
  if (!user || user.passwordAlgo !== 'scrypt' || !user.passwordSalt || !user.passwordHash) {
    // חישוב דמה כדי שזמן התגובה לא יסגיר אם המשתמש קיים
    crypto.scryptSync(String(password ?? ''), crypto.randomBytes(16), KEY_LENGTH, SCRYPT_PARAMS);
    return false;
  }
  const expected = Buffer.from(user.passwordHash, 'hex');
  const actual = crypto.scryptSync(
    String(password ?? ''),
    Buffer.from(user.passwordSalt, 'hex'),
    expected.length,
    SCRYPT_PARAMS
  );
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

/**
 * צורת המשתמש בתגובות API: { id, name, email } ועוד role/roleLabel של
 * הבית הפעיל (כשידוע). בלי בית פעיל role הוא המראה הישן ב-users.role.
 */
function publicUser(user, role) {
  if (!user) return null;
  const effectiveRole = role || user.role;
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: effectiveRole,
    roleLabel: ROLE_LABELS[effectiveRole] || effectiveRole,
  };
}

/** בודק תפקיד (מחרוזת תפקיד בבית הפעיל, או אובייקט משתמש ישן). */
function hasRole(roleOrUser, minRole) {
  const role = typeof roleOrUser === 'string' ? roleOrUser : roleOrUser && roleOrUser.role;
  return !!role && ROLE_RANK[role] >= ROLE_RANK[minRole];
}

/**
 * תפקיד ראשוני לנרשם חדש (לתאימות/תיעוד; החברויות עצמן נוצרות
 * ב-households.js): מי שהוזמן מראש מקבל את התפקיד שהוזמן לו בבית
 * הראשון שהוזמן אליו; כל נרשם אחר הופך ל-owner של בית חדש משלו –
 * לעולם לא צופה בבית של מישהו אחר.
 */
function roleForRegistration(db, email) {
  const member = (db.members || []).find((m) => normalizeEmail(m.email) === email);
  if (member) return MEMBER_ROLE_TO_ROLE[member.role] || 'viewer';
  return 'owner';
}

/**
 * מסנכרן שורת חבר בית למשתמש רשום בתוך בית מסוים (יוצר/מעדכן, פעיל).
 * בלי householdId – התנהגות ישנה על שורה קיימת לפי אימייל.
 */
function syncMemberForUser(db, user, householdId, role) {
  db.members = db.members || [];
  const memberRole = ROLE_TO_MEMBER_ROLE[role || user.role] || 'צופה';
  const existing = db.members.find(
    (m) => normalizeEmail(m.email) === user.email && (!householdId || m.householdId === householdId)
  );
  if (existing) {
    existing.name = user.name;
    existing.role = memberRole;
    existing.status = 'פעיל';
    existing.userId = user.id;
    if (householdId) existing.householdId = householdId;
    return existing;
  }
  const member = {
    id: 'mem-' + crypto.randomUUID(),
    householdId: householdId || null,
    userId: user.id,
    name: user.name,
    email: user.email,
    role: memberRole,
    status: 'פעיל',
  };
  db.members.push(member);
  return member;
}

/**
 * מסנכרן חברות של משתמש רשום לפי שורת חבר בית שה-owner ערך, בבית של
 * השורה בלבד. לא משנה שם/תפקיד גלובלי של המשתמש בבתים אחרים.
 */
function syncUserForMember(db, member) {
  const user = (db.users || []).find(
    (u) => u.id === member.userId || u.email === normalizeEmail(member.email)
  );
  if (!user) return null;
  const role = MEMBER_ROLE_TO_ROLE[member.role] || 'viewer';
  if (member.householdId && Array.isArray(db.memberships)) {
    const m = db.memberships.find(
      (x) => x.userId === user.id && x.householdId === member.householdId
    );
    if (m) m.role = role;
    else db.memberships.push({ userId: user.id, householdId: member.householdId, role, createdAt: new Date().toISOString() });
    member.userId = user.id;
    member.status = 'פעיל';
    // מראה תאימות: התפקיד הגבוה ביותר מבין בתי המשתמש.
    const roles = db.memberships.filter((x) => x.userId === user.id).map((x) => x.role);
    user.role = roles.sort((a, b) => ROLE_RANK[b] - ROLE_RANK[a])[0] || role;
  } else {
    user.role = role;
    member.status = 'פעיל';
  }
  return user;
}

function countOwners(db, householdId) {
  if (householdId && Array.isArray(db.memberships)) {
    return db.memberships.filter((m) => m.householdId === householdId && m.role === 'owner').length;
  }
  return (db.users || []).filter((u) => u.role === 'owner').length;
}

/** האם שינוי/מחיקת חבר בית יסיר את ה-owner האחרון של אותו בית? */
function wouldRemoveLastOwner(db, member, newMemberRole) {
  const user = (db.users || []).find(
    (u) => u.id === member.userId || u.email === normalizeEmail(member.email)
  );
  if (!user) return false;
  const keepsOwner = newMemberRole && MEMBER_ROLE_TO_ROLE[newMemberRole] === 'owner';
  if (member.householdId && Array.isArray(db.memberships)) {
    const m = db.memberships.find(
      (x) => x.userId === user.id && x.householdId === member.householdId
    );
    if (!m || m.role !== 'owner') return false;
    return !keepsOwner && countOwners(db, member.householdId) <= 1;
  }
  if (user.role !== 'owner') return false;
  return !keepsOwner && countOwners(db) <= 1;
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function createSession(db, userId, now = Date.now()) {
  const token = crypto.randomBytes(32).toString('base64url');
  db.sessions = db.sessions || [];
  db.sessions.push({
    id: crypto.randomUUID(),
    userId,
    tokenHash: hashToken(token),
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + SESSION_TTL_MS).toISOString(),
  });
  return token;
}

function parseCookies(req) {
  const header = (req.headers && req.headers.cookie) || '';
  const cookies = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const name = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    try {
      cookies[name] = decodeURIComponent(value);
    } catch {
      cookies[name] = value;
    }
  }
  return cookies;
}

function sessionCookie(token, { secure = false, maxAgeSeconds = SESSION_TTL_MS / 1000 } = {}) {
  const parts = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.floor(maxAgeSeconds)}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function clearSessionCookie({ secure = false } = {}) {
  return sessionCookie('', { secure, maxAgeSeconds: 0 });
}

/**
 * מחלץ session token מהבקשה: קודם Authorization: Bearer (לקוחות API
 * כמו אפליקציית האנדרואיד), אחרת cookie (דפדפן).
 */
function tokenFromRequest(req) {
  const header = (req.headers && req.headers.authorization) || '';
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (match) return match[1].trim();
  return parseCookies(req)[SESSION_COOKIE] || null;
}

/** מחזיר את המשתמש המחובר לפי Bearer token או cookie, או null. מנקה sessions שפגו. */
function userFromRequest(db, req, now = Date.now()) {
  const token = tokenFromRequest(req);
  if (!token || !Array.isArray(db.sessions)) return null;
  const tokenHash = hashToken(token);
  const before = db.sessions.length;
  db.sessions = db.sessions.filter((s) => new Date(s.expiresAt).getTime() > now);
  const session = db.sessions.find((s) => {
    const a = Buffer.from(s.tokenHash || '', 'hex');
    const b = Buffer.from(tokenHash, 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  });
  if (!session) return null;
  const user = (db.users || []).find((u) => u.id === session.userId) || null;
  if (db.sessions.length !== before) {
    // הסשנים שפגו נוקו מהזיכרון; יישמרו בדיסק בכתיבה הבאה.
  }
  return user;
}

function destroySession(db, req) {
  const token = tokenFromRequest(req);
  if (!token || !Array.isArray(db.sessions)) return;
  const tokenHash = hashToken(token);
  db.sessions = db.sessions.filter((s) => s.tokenHash !== tokenHash);
}

/**
 * מיגרציה חלקה: מוסיף users/sessions למסד קיים בלי לגעת בנתונים אחרים.
 * אם אין עדיין משתמשים, מוסיף את חשבון ההדגמה (owner בבית ההדגמה
 * בלבד) כדי שלא ננעלים בחוץ.
 * מחזיר true אם בוצע שינוי שצריך לשמור.
 */
function ensureAuthCollections(db) {
  let changed = false;
  if (!Array.isArray(db.users)) {
    db.users = [];
    changed = true;
  }
  if (!Array.isArray(db.sessions)) {
    db.sessions = [];
    changed = true;
  }
  // בפריסה אמיתית אפשר לכבות את חשבון ההדגמה מראש עם
  // HOMEFIX_DEMO_ACCOUNT=off – אז הנרשם הראשון הופך לבעלים.
  const demoDisabled = /^(0|off|false|no)$/i.test(process.env.HOMEFIX_DEMO_ACCOUNT || '');
  if (db.users.length === 0 && !demoDisabled) {
    db.users.push({ ...DEMO_USER });
    // שורת החבר והחברות בבית ההדגמה נוצרות ב-households.js
    // (ensureHouseholdStructure), כי התפקיד שייך לבית, לא למשתמש.
    changed = true;
  }
  return changed;
}

module.exports = {
  ROLES,
  ROLE_LABELS,
  MEMBER_ROLE_TO_ROLE,
  ROLE_TO_MEMBER_ROLE,
  SESSION_COOKIE,
  SESSION_TTL_MS,
  DEMO_EMAIL,
  DEMO_USER,
  normalizeEmail,
  isValidEmail,
  hashPassword,
  verifyPassword,
  publicUser,
  hasRole,
  roleForRegistration,
  syncMemberForUser,
  syncUserForMember,
  countOwners,
  wouldRemoveLastOwner,
  createSession,
  tokenFromRequest,
  sessionCookie,
  clearSessionCookie,
  userFromRequest,
  destroySession,
  ensureAuthCollections,
};
