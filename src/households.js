'use strict';
/**
 * HomeFix – משקי בית (households) והפרדת נתונים בין בתים (גרסה 1.5.0).
 *
 * מודל:
 *   households   – בית (id, name, createdAt)
 *   memberships  – חברות משתמש רשום בבית עם תפקיד בבית הזה בלבד
 *                  (owner/tenant/viewer). אותו משתמש יכול להיות בעלים
 *                  בבית אחד וצופה בבית אחר.
 *   members      – רשימת חברי הבית כפי שהיא מוצגת בממשק, לפי בית:
 *                  חברים פעילים (משתמש רשום) והזמנות ממתינות לפי אימייל.
 *                  אימייל ייחודי בתוך בית, לא גלובלית.
 *   כל ישות ביתית (devices/tasks/incidents/guides/history/activityEvents)
 *   נושאת householdId, וכל בקשת API ביתית מאמתת חברות בבית הפעיל.
 *
 * הרשמה: עם הזמנה ממתינה לאימייל – חברות בכל בית שהוזמן אליו בתפקיד
 * שהוזמן. בלי הזמנה – בית חדש משלו ("הבית של {שם}") והוא owner שלו,
 * ריק מנתוני בתים אחרים (עם מדריכי ברירת מחדל בלבד). משתמש קיים
 * שהוזמן לבית נוסף מצטרף מיד עם ההזמנה (ובנוסף, כרשת ביטחון, הזמנות
 * ממתינות מתממשות גם בכל כניסה).
 */
const crypto = require('crypto');
const auth = require('./auth');

const DEMO_HOUSEHOLD_ID = 'household-demo';
const DEMO_HOUSEHOLD_NAME = 'בית ההדגמה';
const DEFAULT_HOUSEHOLD_ID = 'household-default';
const HOUSEHOLD_HEADER = 'x-homefix-household-id';

/* ישויות ששייכות לבית אחד בדיוק. */
const HOUSEHOLD_COLLECTIONS = ['devices', 'tasks', 'incidents', 'guides', 'history', 'activityEvents'];

/* מדריכי ברירת מחדל לבית חדש: טיפים כלליים בלבד, בלי נתוני בית אחר. */
const DEFAULT_GUIDES = [
  {
    title: 'תחזוקת מזגן – ניקוי פילטרים',
    deviceType: 'מזגן', model: '', kind: 'טיפ', url: '',
    tips: 'קירור חלש? בדקו שהפילטרים נקיים, שהמצב הוא COOL ושהטמפרטורה מכוונת נכון לפני קריאה לטכנאי. מומלץ לנקות פילטרים כל חודשיים בעונה.',
  },
  {
    title: 'דוד חשמל – אבנית ובטיחות',
    deviceType: 'דוד', model: '', kind: 'טיפ', url: '',
    tips: 'מים לא מתחממים: בדקו מפסק, טיימר ותרמוסטט. ניקוי אבנית שנתי מאריך את חיי גוף החימום וחוסך חשמל.',
  },
  {
    title: 'מקרר – אטמים וניקוז',
    deviceType: 'מקרר', model: '', kind: 'טיפ', url: '',
    tips: 'בדקו שאטמי הדלת סוגרים היטב (מבחן שטר: אם הוא נשלף בקלות, האטם חלש) ונקו את פתח הניקוז מאחור כדי למנוע ריחות ומים בתחתית.',
  },
  {
    title: 'גלאי עשן – בדיקה חודשית',
    deviceType: 'גלאי עשן', model: '', kind: 'טיפ', url: '',
    tips: 'לחצו על כפתור הבדיקה פעם בחודש. ציוץ קצר כל דקה בדרך כלל מסמן סוללה חלשה – החליפו מיד.',
  },
];

function ensureCollections(db) {
  let changed = false;
  for (const c of ['households', 'memberships', 'members', ...HOUSEHOLD_COLLECTIONS]) {
    if (!Array.isArray(db[c])) {
      db[c] = [];
      changed = true;
    }
  }
  return changed;
}

function householdById(db, householdId) {
  return (db.households || []).find((h) => h.id === householdId) || null;
}

function membership(db, userId, householdId) {
  return (db.memberships || []).find(
    (m) => m.userId === userId && m.householdId === householdId
  ) || null;
}

function roleInHousehold(db, userId, householdId) {
  const m = membership(db, userId, householdId);
  return m ? m.role : null;
}

/** בתי המשתמש עם תפקידו בכל בית, בסדר ההצטרפות. */
function householdsForUser(db, userId) {
  const out = [];
  for (const m of db.memberships || []) {
    if (m.userId !== userId) continue;
    const h = householdById(db, m.householdId);
    if (h) out.push({ id: h.id, name: h.name, role: m.role });
  }
  return out;
}

/**
 * בית ברירת המחדל כשלא נשלחה כותרת בית: האחרון שהיה פעיל (אם המשתמש
 * עדיין חבר בו), אחרת הבית הראשון שהצטרף אליו, אחרת null.
 */
function defaultHouseholdId(db, user) {
  if (!user) return null;
  if (user.activeHouseholdId && membership(db, user.id, user.activeHouseholdId)) {
    return user.activeHouseholdId;
  }
  const first = (db.memberships || []).find((m) => m.userId === user.id);
  return first ? first.householdId : null;
}

function addDefaultGuides(db, householdId) {
  for (const guide of DEFAULT_GUIDES) {
    db.guides.push({ id: crypto.randomUUID(), householdId, ...guide });
  }
}

/** יוצר/מעדכן שורת חבר בית (רשימת חברים/הזמנות) בתוך בית מסוים. */
function syncMemberRow(db, householdId, { name, email, role, status, userId }) {
  const normalized = auth.normalizeEmail(email);
  let row = (db.members || []).find(
    (m) => m.householdId === householdId && auth.normalizeEmail(m.email) === normalized
  );
  if (!row) {
    row = { id: 'mem-' + crypto.randomUUID(), householdId, name, email: normalized, role, status, userId: userId || null };
    db.members.push(row);
    return row;
  }
  if (name) row.name = name;
  if (role) row.role = role;
  if (status) row.status = status;
  if (userId !== undefined) row.userId = userId;
  return row;
}

/** מוסיף או מעדכן חברות של משתמש רשום בבית, ומסנכרן את שורת החבר. */
function addMembership(db, user, householdId, role) {
  let m = membership(db, user.id, householdId);
  if (!m) {
    m = { userId: user.id, householdId, role, createdAt: new Date().toISOString() };
    db.memberships.push(m);
  } else {
    m.role = role;
  }
  syncMemberRow(db, householdId, {
    name: user.name,
    email: user.email,
    role: auth.ROLE_TO_MEMBER_ROLE[role] || 'צופה',
    status: 'פעיל',
    userId: user.id,
  });
  return m;
}

function removeMembership(db, userId, householdId) {
  const before = (db.memberships || []).length;
  db.memberships = (db.memberships || []).filter(
    (m) => !(m.userId === userId && m.householdId === householdId)
  );
  return db.memberships.length !== before;
}

/**
 * יוצר בית חדש: היוצר owner, שורת חבר פעיל ומדריכי ברירת מחדל.
 * הבית ריק ממכשירים/מטלות/תקלות של בתים אחרים.
 */
function createHousehold(db, { name, owner, withDefaultGuides = true, id }) {
  ensureCollections(db);
  const household = {
    id: id || crypto.randomUUID(),
    name,
    createdAt: new Date().toISOString(),
  };
  db.households.push(household);
  if (owner) addMembership(db, owner, household.id, 'owner');
  if (withDefaultGuides) addDefaultGuides(db, household.id);
  return household;
}

function personalHouseholdName(user) {
  return `הבית של ${user.name}`;
}

/** הזמנות ממתינות (שורות חבר בלי חברות) עבור אימייל, בכל הבתים. */
function pendingInvitations(db, email) {
  const normalized = auth.normalizeEmail(email);
  return (db.members || []).filter(
    (m) => auth.normalizeEmail(m.email) === normalized && m.householdId
  );
}

/**
 * מממש הזמנות ממתינות למשתמש רשום: חברות בכל בית שהוזמן אליו,
 * בתפקיד שהוזמן. מחזיר את מזהי הבתים שהצטרף אליהם עכשיו.
 */
function acceptInvitations(db, user) {
  ensureCollections(db);
  const joined = [];
  for (const invitation of pendingInvitations(db, user.email)) {
    if (membership(db, user.id, invitation.householdId)) continue;
    const role = auth.MEMBER_ROLE_TO_ROLE[invitation.role] || 'viewer';
    addMembership(db, user, invitation.householdId, role);
    joined.push(invitation.householdId);
  }
  return joined;
}

/**
 * מבטיח שלמשתמש יש לפחות בית אחד: קודם מממש הזמנות ממתינות, ואם אין
 * אף בית – יוצר בית אישי חדש והוא owner שלו. כך נרשם בלי הזמנה (או
 * משתמש שהוסר מכל בתיו) לעולם לא רואה בית של מישהו אחר.
 * מחזיר { joined: [householdId], created: household|null }.
 */
function ensureUserHousehold(db, user) {
  const joined = acceptInvitations(db, user);
  let created = null;
  if (!householdsForUser(db, user.id).length) {
    created = createHousehold(db, { name: personalHouseholdName(user), owner: user });
  }
  return { joined, created };
}

function countOwners(db, householdId) {
  return (db.memberships || []).filter(
    (m) => m.householdId === householdId && m.role === 'owner'
  ).length;
}

/**
 * האם שינוי תפקיד/הסרה של חבר בית יסיר את ה-owner האחרון של אותו בית?
 * newMemberRole=null פירושו הסרה. ההגנה היא לכל בית בנפרד: בעלות בבית
 * אחר לא מצילה בית שנשאר בלי בעלים.
 */
function wouldRemoveLastOwner(db, member, newMemberRole) {
  if (!member || !member.householdId) return false;
  const user = (db.users || []).find(
    (u) => u.id === member.userId || u.email === auth.normalizeEmail(member.email)
  );
  if (!user) return false;
  if (roleInHousehold(db, user.id, member.householdId) !== 'owner') return false;
  const keepsOwner = newMemberRole && auth.MEMBER_ROLE_TO_ROLE[newMemberRole] === 'owner';
  return !keepsOwner && countOwners(db, member.householdId) <= 1;
}

/** תצוגת נתונים של בית אחד בלבד – הבסיס לכל קריאה ביתית. */
function scopedView(db, householdId) {
  const view = { members: [], history: [] };
  for (const c of HOUSEHOLD_COLLECTIONS) {
    view[c] = (db[c] || []).filter((item) => item.householdId === householdId);
  }
  view.members = (db.members || []).filter((m) => m.householdId === householdId);
  return view;
}

/**
 * בונה מבנה בתים לנתונים ישנים בלי בתים (ייבוא db.json מגרסה קודמת או
 * seed): בית ברירת מחדל אחד מקבל את כל הנתונים והחברים עם תפקידיהם,
 * בלי אובדן. אם כבר יש בתים, רק משלים שיוך חסר וחברות לחשבון ההדגמה
 * שנוסף מחדש. מחזיר true אם בוצע שינוי שצריך לשמור.
 */
function ensureHouseholdStructure(db, { defaultName } = {}) {
  let changed = ensureCollections(db);
  const hasData =
    (db.users || []).length > 0 ||
    db.members.length > 0 ||
    HOUSEHOLD_COLLECTIONS.some((c) => db[c].length > 0);

  if (db.households.length === 0) {
    if (!hasData) return changed;
    const demoPresent = (db.users || []).some((u) => u.email === auth.DEMO_EMAIL);
    const household = {
      id: demoPresent ? DEMO_HOUSEHOLD_ID : DEFAULT_HOUSEHOLD_ID,
      name: defaultName || (demoPresent ? DEMO_HOUSEHOLD_NAME : 'הבית שלי'),
      createdAt: new Date().toISOString(),
    };
    db.households.push(household);
    changed = true;
    for (const c of HOUSEHOLD_COLLECTIONS) {
      for (const item of db[c]) if (!item.householdId) item.householdId = household.id;
    }
    for (const member of db.members) if (!member.householdId) member.householdId = household.id;
    // חברויות: קודם לפי שורות החברים (התפקיד שהוזמן/נקבע), אחר כך
    // משתמשים בלי שורת חבר לפי התפקיד הגלובלי הישן שלהם.
    for (const member of db.members) {
      const user = (db.users || []).find((u) => u.email === auth.normalizeEmail(member.email));
      if (!user) continue;
      member.userId = user.id;
      member.status = 'פעיל';
      if (!membership(db, user.id, household.id)) {
        db.memberships.push({
          userId: user.id,
          householdId: household.id,
          role: auth.MEMBER_ROLE_TO_ROLE[member.role] || user.role || 'viewer',
          createdAt: new Date().toISOString(),
        });
      }
    }
    for (const user of db.users || []) {
      if (!membership(db, user.id, household.id)) {
        db.memberships.push({
          userId: user.id,
          householdId: household.id,
          role: auth.ROLES.includes(user.role) ? user.role : 'viewer',
          createdAt: new Date().toISOString(),
        });
      }
      syncMemberRow(db, household.id, {
        name: user.name,
        email: user.email,
        role: auth.ROLE_TO_MEMBER_ROLE[roleInHousehold(db, user.id, household.id)] || 'צופה',
        status: 'פעיל',
        userId: user.id,
      });
      if (!user.activeHouseholdId) user.activeHouseholdId = household.id;
    }
    return true;
  }

  // כבר יש בתים: שיוך חסר (נתון ישן/פנימי) הולך לבית הראשון, וחשבון
  // הדגמה שנוסף מחדש למסד בלי משתמשים מקבל בעלות בבית הראשון בלבד.
  const first = db.households[0];
  for (const c of HOUSEHOLD_COLLECTIONS) {
    for (const item of db[c]) {
      if (!item.householdId) {
        item.householdId = first.id;
        changed = true;
      }
    }
  }
  for (const member of db.members) {
    if (!member.householdId) {
      member.householdId = first.id;
      changed = true;
    }
  }
  const demo = (db.users || []).find((u) => u.email === auth.DEMO_EMAIL);
  if (demo && !householdsForUser(db, demo.id).length && (db.users || []).length === 1) {
    addMembership(db, demo, first.id, 'owner');
    if (!demo.activeHouseholdId) demo.activeHouseholdId = first.id;
    changed = true;
  }
  return changed;
}

module.exports = {
  DEMO_HOUSEHOLD_ID,
  DEMO_HOUSEHOLD_NAME,
  DEFAULT_HOUSEHOLD_ID,
  HOUSEHOLD_HEADER,
  HOUSEHOLD_COLLECTIONS,
  DEFAULT_GUIDES,
  ensureCollections,
  householdById,
  membership,
  roleInHousehold,
  householdsForUser,
  defaultHouseholdId,
  syncMemberRow,
  addMembership,
  removeMembership,
  createHousehold,
  personalHouseholdName,
  pendingInvitations,
  acceptInvitations,
  ensureUserHousehold,
  countOwners,
  wouldRemoveLastOwner,
  scopedView,
  ensureHouseholdStructure,
};
