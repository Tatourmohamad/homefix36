'use strict';
/**
 * HomeFix – שכבת אחסון (Data Access Layer) מעל SQLite רלציוני.
 *
 * הנתונים נשמרים במסד SQLite אמיתי (node:sqlite המובנה, בלי תלויות
 * חיצוניות) עם טבלאות מנורמלות, מפתחות זרים, אינדקסים ואילוצים.
 * נדרש Node.js 22.5+ (מומלץ 24 LTS) – גרסאות ישנות יותר לא כוללות
 * את node:sqlite.
 *
 * מודל בתים (1.5.0, מיגרציה 4): households + memberships (תפקיד לכל
 * בית), ו-household_id על כל ישות ביתית. מסד 1.4 עובר מיגרציה
 * אוטומטית: בית ברירת מחדל אחד מקבל את כל הנתונים והחברים עם
 * תפקידיהם, בלי אובדן. מיגרציה מגרסה קודמת עוד יותר: אם קיים
 * data/db.json ישן ואין עדיין מסד SQLite עם נתונים, הנתונים מיובאים
 * אוטומטית ל-SQLite והקובץ הישן מגובה ל-db.json.bak. בהפעלה ראשונה
 * בלי נתונים נטען seed של בית ההדגמה.
 *
 * שמירה אינקרמנטלית: save() משווה את המצב בזיכרון לתמונת המצב
 * האחרונה שנכתבה (diff לפי מפתח ראשי) וכותב רק שורות שהשתנו –
 * upsert/delete ברמת שורה בטרנזקציה אחת. אין DELETE של טבלה שלמה
 * במסלול שינוי רגיל; שורה שלא השתנתה לא נכתבת מחדש (rowid נשמר).
 * store.lastSaveStats מדווח כמה שורות נכתבו בכל שמירה.
 */
const fs = require('fs');
const path = require('path');
const { resolveSeedDates, toISODate } = require('./logic');
const { ensureAuthCollections, DEMO_EMAIL } = require('./auth');
const households = require('./households');

let DatabaseSync;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch {
  throw new Error(
    'HomeFix דורש Node.js 22.5 ומעלה (מומלץ 24 LTS) עבור מסד הנתונים SQLite המובנה (node:sqlite). ' +
      `הגרסה הנוכחית היא ${process.version}. נא לשדרג Node ולהפעיל שוב. ` +
      '(HomeFix requires Node.js >= 22.5 for the built-in node:sqlite module.)'
  );
}

const COLLECTIONS = ['households', 'memberships', 'devices', 'tasks', 'incidents', 'guides', 'members',
  'history', 'users', 'sessions', 'activityEvents', 'notificationPreferences', 'notificationReads'];

/* מיפוי אוסף -> טבלה ועמודות (שם שדה באובייקט -> שם עמודה ב-SQL).
   הסדר חשוב: טבלאות אב לפני טבלאות בן בהכנסה, הפוך במחיקה. */
const TABLES = {
  households: {
    table: 'households',
    columns: { id: 'id', name: 'name', createdAt: 'created_at' },
  },
  memberships: {
    table: 'memberships',
    pk: ['userId', 'householdId'],
    columns: {
      userId: 'user_id', householdId: 'household_id', role: 'role', createdAt: 'created_at',
    },
  },
  users: {
    table: 'users',
    columns: {
      id: 'id', name: 'name', email: 'email', role: 'role',
      passwordAlgo: 'password_algo', passwordSalt: 'password_salt', passwordHash: 'password_hash',
      localPasswordAlgo: 'local_password_algo', localPasswordSalt: 'local_password_salt',
      localPasswordHash: 'local_password_hash', localPasswordIterations: 'local_password_iterations',
      createdAt: 'created_at', activeHouseholdId: 'active_household_id',
    },
  },
  members: {
    table: 'members',
    columns: {
      id: 'id', householdId: 'household_id', userId: 'user_id',
      name: 'name', email: 'email', role: 'role', status: 'status',
    },
  },
  devices: {
    table: 'devices',
    columns: {
      id: 'id', householdId: 'household_id', name: 'name', type: 'type', brand: 'brand', model: 'model', location: 'location',
      purchaseDate: 'purchase_date', warrantyEnd: 'warranty_end', serialNumber: 'serial_number', notes: 'notes',
    },
  },
  guides: {
    table: 'guides',
    columns: {
      id: 'id', householdId: 'household_id', title: 'title', deviceType: 'device_type', model: 'model', kind: 'kind', url: 'url', tips: 'tips',
    },
  },
  tasks: {
    table: 'tasks',
    columns: {
      id: 'id', householdId: 'household_id', title: 'title', deviceId: 'device_id', category: 'category',
      frequencyDays: 'frequency_days', lastDone: 'last_done', nextDue: 'next_due', priority: 'priority',
      triggerType: 'trigger_type', usageThreshold: 'usage_threshold', usageUnit: 'usage_unit',
      currentUsage: 'current_usage', notes: 'notes',
    },
  },
  incidents: {
    table: 'incidents',
    columns: {
      id: 'id', householdId: 'household_id', title: 'title', deviceId: 'device_id', date: 'date', status: 'status', cost: 'cost',
      technicianName: 'technician_name', technicianPhone: 'technician_phone',
      description: 'description', resolution: 'resolution',
    },
  },
  history: {
    table: 'history',
    columns: {
      id: 'id', householdId: 'household_id', date: 'date', type: 'type', title: 'title', deviceId: 'device_id', cost: 'cost', notes: 'notes',
    },
  },
  sessions: {
    table: 'sessions',
    columns: {
      id: 'id', userId: 'user_id', tokenHash: 'token_hash', createdAt: 'created_at', expiresAt: 'expires_at',
    },
  },
  activityEvents: {
    table: 'activity_events',
    columns: {
      id: 'id', householdId: 'household_id', eventKey: 'event_key', kind: 'kind', severity: 'severity', title: 'title',
      message: 'message', view: 'view', entityId: 'entity_id', createdAt: 'created_at',
    },
  },
  notificationPreferences: {
    table: 'notification_preferences',
    columns: {
      id: 'id', userId: 'user_id', enabled: 'enabled', taskWindowDays: 'task_window_days',
      warrantyWindowDays: 'warranty_window_days', updatedAt: 'updated_at',
    },
  },
  notificationReads: {
    table: 'notification_reads',
    columns: { id: 'id', userId: 'user_id', eventKey: 'event_key', readAt: 'read_at' },
  },
};
const FIELD_DEFAULTS = {
  brand: '', model: '', location: '', serialNumber: '', notes: '',
  deviceType: '', url: '', tips: '', category: 'כללי', usageUnit: '',
  technicianName: '', technicianPhone: '', description: '', resolution: '',
  currentUsage: 0, cost: 0,
};
/* סדר כתיבה: טבלאות אב לפני בן (upsert), והפוך במחיקה. */
const INSERT_ORDER = ['households', 'users', 'memberships', 'members', 'devices', 'guides', 'tasks',
  'incidents', 'history', 'sessions', 'activityEvents', 'notificationPreferences', 'notificationReads'];
const DELETE_ORDER = [...INSERT_ORDER].reverse();

/* מיגרציות סכמה ממוספרות. כל מיגרציה רצה פעם אחת בטרנזקציה ונרשמת
   בטבלת schema_migrations. */
const MIGRATIONS = [
  {
    version: 1,
    name: 'initial relational schema',
    sql: `
      CREATE TABLE users (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        email TEXT NOT NULL UNIQUE,
        role TEXT NOT NULL CHECK (role IN ('owner','tenant','viewer')),
        password_algo TEXT,
        password_salt TEXT,
        password_hash TEXT,
        local_password_algo TEXT,
        local_password_salt TEXT,
        local_password_hash TEXT,
        local_password_iterations INTEGER,
        created_at TEXT
      );
      CREATE TABLE members (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        email TEXT NOT NULL UNIQUE,
        role TEXT NOT NULL CHECK (role IN ('בעלים','דייר','צופה')),
        status TEXT NOT NULL DEFAULT 'הוזמן' CHECK (status IN ('פעיל','הוזמן')),
        user_id TEXT REFERENCES users(id) ON DELETE SET NULL
      );
      CREATE TABLE devices (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        type TEXT NOT NULL,
        brand TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL DEFAULT '',
        location TEXT NOT NULL DEFAULT '',
        purchase_date TEXT,
        warranty_end TEXT,
        serial_number TEXT NOT NULL DEFAULT '',
        notes TEXT NOT NULL DEFAULT '',
        CHECK (purchase_date IS NULL OR warranty_end IS NULL OR warranty_end >= purchase_date)
      );
      CREATE TABLE guides (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        device_type TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL DEFAULT 'קישור' CHECK (kind IN ('PDF','קישור','טיפ')),
        url TEXT NOT NULL DEFAULT '',
        tips TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        device_id TEXT REFERENCES devices(id) ON DELETE SET NULL,
        category TEXT NOT NULL DEFAULT 'כללי',
        frequency_days INTEGER NOT NULL CHECK (frequency_days BETWEEN 1 AND 3650),
        last_done TEXT,
        next_due TEXT NOT NULL,
        priority TEXT NOT NULL DEFAULT 'בינונית' CHECK (priority IN ('גבוהה','בינונית','נמוכה')),
        trigger_type TEXT NOT NULL DEFAULT 'time' CHECK (trigger_type IN ('time','usage')),
        usage_threshold REAL CHECK (usage_threshold IS NULL OR usage_threshold > 0),
        usage_unit TEXT NOT NULL DEFAULT '',
        current_usage REAL NOT NULL DEFAULT 0 CHECK (current_usage >= 0),
        notes TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE incidents (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        device_id TEXT REFERENCES devices(id) ON DELETE SET NULL,
        date TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'פתוח' CHECK (status IN ('פתוח','בטיפול','טופל')),
        cost REAL NOT NULL DEFAULT 0 CHECK (cost >= 0),
        technician_name TEXT NOT NULL DEFAULT '',
        technician_phone TEXT NOT NULL DEFAULT '',
        description TEXT NOT NULL DEFAULT '',
        resolution TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE history (
        id TEXT PRIMARY KEY,
        date TEXT NOT NULL,
        type TEXT NOT NULL,
        title TEXT NOT NULL,
        device_id TEXT REFERENCES devices(id) ON DELETE SET NULL,
        cost REAL NOT NULL DEFAULT 0 CHECK (cost >= 0),
        notes TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 2,
    name: 'indexes for search and relations',
    sql: `
      CREATE INDEX idx_devices_type ON devices(type);
      CREATE INDEX idx_devices_location ON devices(location);
      CREATE INDEX idx_devices_warranty_end ON devices(warranty_end);
      CREATE INDEX idx_tasks_device_id ON tasks(device_id);
      CREATE INDEX idx_tasks_next_due ON tasks(next_due);
      CREATE INDEX idx_incidents_device_id ON incidents(device_id);
      CREATE INDEX idx_incidents_status ON incidents(status);
      CREATE INDEX idx_history_device_id ON history(device_id);
      CREATE INDEX idx_history_date ON history(date);
      CREATE INDEX idx_guides_device_type ON guides(device_type);
      CREATE INDEX idx_sessions_user_id ON sessions(user_id);
      CREATE INDEX idx_sessions_expires_at ON sessions(expires_at);
      CREATE INDEX idx_members_user_id ON members(user_id);
    `,
  },
  {
    version: 3,
    name: 'notifications: activity events, per-user preferences and read state',
    sql: `
      CREATE TABLE activity_events (
        id TEXT PRIMARY KEY,
        event_key TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL,
        severity TEXT NOT NULL DEFAULT 'low' CHECK (severity IN ('high','medium','low')),
        title TEXT NOT NULL,
        message TEXT NOT NULL,
        view TEXT NOT NULL DEFAULT 'dashboard',
        entity_id TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE notification_preferences (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
        enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
        task_window_days INTEGER NOT NULL DEFAULT 7 CHECK (task_window_days BETWEEN 0 AND 60),
        warranty_window_days INTEGER NOT NULL DEFAULT 30 CHECK (warranty_window_days BETWEEN 0 AND 365),
        updated_at TEXT
      );
      CREATE TABLE notification_reads (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        event_key TEXT NOT NULL,
        read_at TEXT NOT NULL,
        UNIQUE (user_id, event_key)
      );
      CREATE INDEX idx_activity_events_created_at ON activity_events(created_at);
      CREATE INDEX idx_notification_reads_user_id ON notification_reads(user_id);
    `,
  },
  {
    version: 4,
    name: 'multi-household: households, memberships, household_id on household entities',
    // בניית טבלאות מחדש דורשת foreign_keys=OFF מחוץ לטרנזקציה.
    foreignKeysOff: true,
    run: migrateToHouseholds,
  },
];

/**
 * מיגרציה 4 (1.4 -> 1.5): הפרדת משקי בית.
 *
 * יוצרת households + memberships, מוסיפה household_id (NOT NULL, FK)
 * לכל ישות ביתית ולחברי הבית, והופכת את ייחודיות אימייל החבר
 * ל-UNIQUE(household_id, email) במקום גלובלית. במסד קיים עם נתונים
 * נוצר בית ברירת מחדל אחד שמקבל את כל הנתונים, החברים (עם תפקידיהם,
 * כולל הזמנות ממתינות) והמשתמשים – בלי אובדן. במסד ריק (התקנה
 * חדשה) נוצרת רק הסכמה; ה-seed יוצר את בית ההדגמה.
 *
 * SQLite לא מאפשר להוסיף NOT NULL FK או לשנות UNIQUE ב-ALTER, ולכן
 * הטבלאות הביתיות נבנות מחדש (create-copy-drop-rename) בתוך
 * הטרנזקציה של המיגרציה, עם foreign_keys=OFF ובדיקת
 * foreign_key_check בסוף.
 */
function migrateToHouseholds(sqlite) {
  const now = new Date().toISOString();
  sqlite.exec(`
    CREATE TABLE households (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      created_at TEXT
    );
    CREATE TABLE memberships (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      household_id TEXT NOT NULL REFERENCES households(id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK (role IN ('owner','tenant','viewer')),
      created_at TEXT,
      PRIMARY KEY (user_id, household_id)
    );
    ALTER TABLE users ADD COLUMN active_household_id TEXT
      REFERENCES households(id) ON DELETE SET NULL;
  `);

  const count = (table) => sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
  const hasData = ['users', 'members', 'devices', 'tasks', 'incidents', 'guides', 'history', 'activity_events']
    .some((t) => count(t) > 0);
  let defaultHouseholdId = null;
  if (hasData) {
    const demo = sqlite.prepare('SELECT id FROM users WHERE email = ?').get(DEMO_EMAIL);
    defaultHouseholdId = demo ? households.DEMO_HOUSEHOLD_ID : households.DEFAULT_HOUSEHOLD_ID;
    sqlite.prepare('INSERT INTO households (id, name, created_at) VALUES (?, ?, ?)')
      .run(defaultHouseholdId, demo ? households.DEMO_HOUSEHOLD_NAME : 'הבית שלי', now);
  }

  // בניית טבלאות מחדש עם household_id. הערך המועתק הוא בית ברירת
  // המחדל; במסד ריק אין שורות, אז NULL לא פוגע ב-NOT NULL.
  const rebuilds = [
    {
      table: 'members',
      create: `CREATE TABLE members_new (
        id TEXT PRIMARY KEY,
        household_id TEXT NOT NULL REFERENCES households(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        email TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('בעלים','דייר','צופה')),
        status TEXT NOT NULL DEFAULT 'הוזמן' CHECK (status IN ('פעיל','הוזמן')),
        user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        UNIQUE (household_id, email)
      )`,
      columns: 'id, household_id, name, email, role, status, user_id',
      select: `id, ?, name, email, role,
        CASE WHEN user_id IS NOT NULL THEN 'פעיל' ELSE status END, user_id`,
    },
    {
      table: 'devices',
      create: `CREATE TABLE devices_new (
        id TEXT PRIMARY KEY,
        household_id TEXT NOT NULL REFERENCES households(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        type TEXT NOT NULL,
        brand TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL DEFAULT '',
        location TEXT NOT NULL DEFAULT '',
        purchase_date TEXT,
        warranty_end TEXT,
        serial_number TEXT NOT NULL DEFAULT '',
        notes TEXT NOT NULL DEFAULT '',
        CHECK (purchase_date IS NULL OR warranty_end IS NULL OR warranty_end >= purchase_date)
      )`,
      columns: 'id, household_id, name, type, brand, model, location, purchase_date, warranty_end, serial_number, notes',
      select: 'id, ?, name, type, brand, model, location, purchase_date, warranty_end, serial_number, notes',
    },
    {
      table: 'guides',
      create: `CREATE TABLE guides_new (
        id TEXT PRIMARY KEY,
        household_id TEXT NOT NULL REFERENCES households(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        device_type TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL DEFAULT 'קישור' CHECK (kind IN ('PDF','קישור','טיפ')),
        url TEXT NOT NULL DEFAULT '',
        tips TEXT NOT NULL DEFAULT ''
      )`,
      columns: 'id, household_id, title, device_type, model, kind, url, tips',
      select: 'id, ?, title, device_type, model, kind, url, tips',
    },
    {
      table: 'tasks',
      create: `CREATE TABLE tasks_new (
        id TEXT PRIMARY KEY,
        household_id TEXT NOT NULL REFERENCES households(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        device_id TEXT REFERENCES devices(id) ON DELETE SET NULL,
        category TEXT NOT NULL DEFAULT 'כללי',
        frequency_days INTEGER NOT NULL CHECK (frequency_days BETWEEN 1 AND 3650),
        last_done TEXT,
        next_due TEXT NOT NULL,
        priority TEXT NOT NULL DEFAULT 'בינונית' CHECK (priority IN ('גבוהה','בינונית','נמוכה')),
        trigger_type TEXT NOT NULL DEFAULT 'time' CHECK (trigger_type IN ('time','usage')),
        usage_threshold REAL CHECK (usage_threshold IS NULL OR usage_threshold > 0),
        usage_unit TEXT NOT NULL DEFAULT '',
        current_usage REAL NOT NULL DEFAULT 0 CHECK (current_usage >= 0),
        notes TEXT NOT NULL DEFAULT ''
      )`,
      columns: 'id, household_id, title, device_id, category, frequency_days, last_done, next_due, priority, trigger_type, usage_threshold, usage_unit, current_usage, notes',
      select: 'id, ?, title, device_id, category, frequency_days, last_done, next_due, priority, trigger_type, usage_threshold, usage_unit, current_usage, notes',
    },
    {
      table: 'incidents',
      create: `CREATE TABLE incidents_new (
        id TEXT PRIMARY KEY,
        household_id TEXT NOT NULL REFERENCES households(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        device_id TEXT REFERENCES devices(id) ON DELETE SET NULL,
        date TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'פתוח' CHECK (status IN ('פתוח','בטיפול','טופל')),
        cost REAL NOT NULL DEFAULT 0 CHECK (cost >= 0),
        technician_name TEXT NOT NULL DEFAULT '',
        technician_phone TEXT NOT NULL DEFAULT '',
        description TEXT NOT NULL DEFAULT '',
        resolution TEXT NOT NULL DEFAULT ''
      )`,
      columns: 'id, household_id, title, device_id, date, status, cost, technician_name, technician_phone, description, resolution',
      select: 'id, ?, title, device_id, date, status, cost, technician_name, technician_phone, description, resolution',
    },
    {
      table: 'history',
      create: `CREATE TABLE history_new (
        id TEXT PRIMARY KEY,
        household_id TEXT NOT NULL REFERENCES households(id) ON DELETE CASCADE,
        date TEXT NOT NULL,
        type TEXT NOT NULL,
        title TEXT NOT NULL,
        device_id TEXT REFERENCES devices(id) ON DELETE SET NULL,
        cost REAL NOT NULL DEFAULT 0 CHECK (cost >= 0),
        notes TEXT NOT NULL DEFAULT ''
      )`,
      columns: 'id, household_id, date, type, title, device_id, cost, notes',
      select: 'id, ?, date, type, title, device_id, cost, notes',
    },
    {
      table: 'activity_events',
      create: `CREATE TABLE activity_events_new (
        id TEXT PRIMARY KEY,
        household_id TEXT NOT NULL REFERENCES households(id) ON DELETE CASCADE,
        event_key TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL,
        severity TEXT NOT NULL DEFAULT 'low' CHECK (severity IN ('high','medium','low')),
        title TEXT NOT NULL,
        message TEXT NOT NULL,
        view TEXT NOT NULL DEFAULT 'dashboard',
        entity_id TEXT,
        created_at TEXT NOT NULL
      )`,
      columns: 'id, household_id, event_key, kind, severity, title, message, view, entity_id, created_at',
      select: 'id, ?, event_key, kind, severity, title, message, view, entity_id, created_at',
    },
  ];
  for (const r of rebuilds) {
    sqlite.exec(r.create);
    sqlite.prepare(`INSERT INTO ${r.table}_new (${r.columns}) SELECT ${r.select} FROM ${r.table}`)
      .run(defaultHouseholdId);
    sqlite.exec(`DROP TABLE ${r.table}`);
    sqlite.exec(`ALTER TABLE ${r.table}_new RENAME TO ${r.table}`);
  }

  if (defaultHouseholdId) {
    // חברויות משורות החברים (התפקיד שנקבע/הוזמן) למשתמשים רשומים,
    // ואז למשתמשים בלי שורת חבר לפי התפקיד הגלובלי הישן.
    sqlite.prepare(`
      INSERT OR IGNORE INTO memberships (user_id, household_id, role, created_at)
      SELECT u.id, ?, CASE m.role
          WHEN 'בעלים' THEN 'owner' WHEN 'דייר' THEN 'tenant' ELSE 'viewer' END, ?
      FROM members m JOIN users u ON u.email = m.email
    `).run(defaultHouseholdId, now);
    sqlite.prepare(`
      INSERT OR IGNORE INTO memberships (user_id, household_id, role, created_at)
      SELECT id, ?, role, ? FROM users
    `).run(defaultHouseholdId, now);
    // שורת חבר לכל משתמש רשום בבית ברירת המחדל (אם חסרה).
    sqlite.prepare(`
      INSERT OR IGNORE INTO members (id, household_id, name, email, role, status, user_id)
      SELECT 'mem-' || u.id, ?, u.name, u.email,
        CASE ms.role WHEN 'owner' THEN 'בעלים' WHEN 'tenant' THEN 'דייר' ELSE 'צופה' END,
        'פעיל', u.id
      FROM users u JOIN memberships ms ON ms.user_id = u.id AND ms.household_id = ?
    `).run(defaultHouseholdId, defaultHouseholdId);
    sqlite.prepare('UPDATE members SET user_id = (SELECT id FROM users WHERE users.email = members.email) WHERE user_id IS NULL')
      .run();
    sqlite.prepare('UPDATE users SET active_household_id = ? WHERE id IN (SELECT user_id FROM memberships WHERE household_id = ?)')
      .run(defaultHouseholdId, defaultHouseholdId);
  }

  sqlite.exec(`
    CREATE INDEX idx_memberships_household_id ON memberships(household_id);
    CREATE INDEX idx_members_household_id ON members(household_id);
    CREATE INDEX idx_members_user_id ON members(user_id);
    CREATE INDEX idx_devices_household_id ON devices(household_id);
    CREATE INDEX idx_devices_type ON devices(type);
    CREATE INDEX idx_devices_location ON devices(location);
    CREATE INDEX idx_devices_warranty_end ON devices(warranty_end);
    CREATE INDEX idx_guides_household_id ON guides(household_id);
    CREATE INDEX idx_guides_device_type ON guides(device_type);
    CREATE INDEX idx_tasks_household_id ON tasks(household_id);
    CREATE INDEX idx_tasks_device_id ON tasks(device_id);
    CREATE INDEX idx_tasks_next_due ON tasks(next_due);
    CREATE INDEX idx_incidents_household_id ON incidents(household_id);
    CREATE INDEX idx_incidents_device_id ON incidents(device_id);
    CREATE INDEX idx_incidents_status ON incidents(status);
    CREATE INDEX idx_history_household_id ON history(household_id);
    CREATE INDEX idx_history_device_id ON history(device_id);
    CREATE INDEX idx_history_date ON history(date);
    CREATE INDEX idx_activity_events_household_id ON activity_events(household_id);
    CREATE INDEX idx_activity_events_created_at ON activity_events(created_at);
  `);

  const violations = sqlite.prepare('PRAGMA foreign_key_check').all();
  if (violations.length) {
    throw new Error(`מיגרציה 4 נכשלה: ${violations.length} הפרות מפתח זר`);
  }
}

function isMemoryPath(p) {
  return p === ':memory:';
}

/**
 * מפרש את נתיב האחסון:
 * - נתיב .db/.sqlite  -> מסד SQLite; JSON ישן מחפשים לידו (db.json).
 * - נתיב .json (תאימות לאחור ל-HOMEFIX_DATA_FILE ישן) -> זהו ה-JSON הישן,
 *   והמסד ייווצר לידו (db.json -> homefix.db, אחר -> אותו שם עם .db).
 */
function resolvePaths(dataFile) {
  if (isMemoryPath(dataFile)) return { dbFile: dataFile, legacyJsonFile: null };
  if (/\.json$/i.test(dataFile)) {
    const dir = path.dirname(dataFile);
    const base = path.basename(dataFile).replace(/\.json$/i, '');
    const dbFile = path.join(dir, (base === 'db' ? 'homefix' : base) + '.db');
    return { dbFile, legacyJsonFile: dataFile };
  }
  return { dbFile: dataFile, legacyJsonFile: path.join(path.dirname(dataFile), 'db.json') };
}

class Store {
  /**
   * @param {string} dataFile נתיב מסד ה-SQLite (או נתיב db.json ישן לתאימות)
   * @param {string} seedFile נתיב data/seed.json
   * @param {{legacyJsonFile?: string}} [options]
   */
  constructor(dataFile, seedFile, options = {}) {
    const resolved = resolvePaths(dataFile);
    this.dbFile = resolved.dbFile;
    this.dataFile = this.dbFile; // תאימות לקוד שמציג את נתיב האחסון
    this.legacyJsonFile = options.legacyJsonFile || resolved.legacyJsonFile;
    this.seedFile = seedFile;
    this._txDepth = 0;
    this._closed = false;
    this._persisted = null; // תמונת המצב האחרונה שנכתבה למסד (ל-diff)
    this.lastSaveStats = { upserts: 0, deletes: 0 };

    if (!isMemoryPath(this.dbFile)) {
      fs.mkdirSync(path.dirname(this.dbFile), { recursive: true });
    }
    this.sqlite = new DatabaseSync(this.dbFile);
    this.sqlite.exec('PRAGMA journal_mode = WAL;');
    this.sqlite.exec('PRAGMA foreign_keys = ON;');
    this.sqlite.exec('PRAGMA busy_timeout = 5000;');
    this.runMigrations();
    this.db = this.load();
  }

  runMigrations() {
    this.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );
    `);
    const applied = new Set(
      this.sqlite.prepare('SELECT version FROM schema_migrations').all().map((r) => r.version)
    );
    for (const migration of MIGRATIONS) {
      if (applied.has(migration.version)) continue;
      // PRAGMA foreign_keys הוא no-op בתוך טרנזקציה, ולכן מכבים לפני BEGIN.
      if (migration.foreignKeysOff) this.sqlite.exec('PRAGMA foreign_keys = OFF;');
      this.sqlite.exec('BEGIN');
      try {
        if (migration.run) migration.run(this.sqlite);
        else this.sqlite.exec(migration.sql);
        this.sqlite
          .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
          .run(migration.version, migration.name, new Date().toISOString());
        this.sqlite.exec('COMMIT');
      } catch (err) {
        this.sqlite.exec('ROLLBACK');
        if (migration.foreignKeysOff) this.sqlite.exec('PRAGMA foreign_keys = ON;');
        throw err;
      }
      if (migration.foreignKeysOff) this.sqlite.exec('PRAGMA foreign_keys = ON;');
    }
  }

  schemaVersion() {
    const row = this.sqlite.prepare('SELECT MAX(version) AS v FROM schema_migrations').get();
    return row && row.v !== null ? row.v : 0;
  }

  emptyDb() {
    const db = {};
    for (const c of COLLECTIONS) db[c] = [];
    return db;
  }

  rowCount() {
    let total = 0;
    for (const collection of INSERT_ORDER) {
      const row = this.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${TABLES[collection].table}`).get();
      total += row.n;
    }
    return total;
  }

  /** קורא את כל הטבלאות חזרה לאובייקט האוספים שהשרת עובד איתו. */
  readAll() {
    const db = this.emptyDb();
    for (const collection of INSERT_ORDER) {
      const { table, columns } = TABLES[collection];
      const fields = Object.keys(columns);
      const selectList = fields.map((f) => `${columns[f]} AS "${f}"`).join(', ');
      db[collection] = this.sqlite.prepare(`SELECT ${selectList} FROM ${table} ORDER BY rowid`).all()
        .map((row) => ({ ...row }));
    }
    return db;
  }

  load() {
    if (this.rowCount() > 0) {
      const db = this.readAll();
      this.db = db;
      this._persisted = this.snapshotRows(db);
      let changed = ensureAuthCollections(db);
      changed = households.ensureHouseholdStructure(db) || changed;
      if (changed) this.save();
      return db;
    }
    // מסד ריק: קודם מנסים לייבא db.json ישן (מיגרציה חד-פעמית),
    // אחרת טוענים seed.
    this._persisted = this.snapshotRows(this.emptyDb());
    if (this.legacyJsonFile && fs.existsSync(this.legacyJsonFile)) {
      return this.importLegacyJson(this.legacyJsonFile);
    }
    return this.seed();
  }

  importLegacyJson(legacyFile) {
    const parsed = JSON.parse(fs.readFileSync(legacyFile, 'utf8'));
    const db = this.emptyDb();
    for (const c of COLLECTIONS) if (Array.isArray(parsed[c])) db[c] = parsed[c];
    ensureAuthCollections(db);
    households.ensureHouseholdStructure(db);
    this.db = db;
    this.save();
    // גיבוי הקובץ הישן כדי שלא ייובא שוב ולא יאבד.
    let backup = legacyFile + '.bak';
    if (fs.existsSync(backup)) {
      backup = `${legacyFile}.${new Date().toISOString().replace(/[:.]/g, '-')}.bak`;
    }
    fs.renameSync(legacyFile, backup);
    this.migratedFromJson = { from: legacyFile, backup };
    return db;
  }

  /**
   * טעינה ראשונה: בית הדגמה אחד עם נתוני הדוגמה, חשבון ההדגמה כ-owner
   * שלו בלבד, והזמנה ממתינה לדייר מה-seed. עם
   * HOMEFIX_DEMO_ACCOUNT=off המערכת מתחילה ריקה לגמרי (בלי בית הדגמה
   * ובלי נתוני דוגמה) – הנרשם הראשון יוצר בית משלו.
   */
  seed() {
    const db = this.emptyDb();
    const demoDisabled = /^(0|off|false|no)$/i.test(process.env.HOMEFIX_DEMO_ACCOUNT || '');
    if (!demoDisabled && this.seedFile && fs.existsSync(this.seedFile)) {
      const raw = JSON.parse(fs.readFileSync(this.seedFile, 'utf8'));
      const resolved = resolveSeedDates(raw, toISODate(new Date()));
      for (const c of COLLECTIONS) if (Array.isArray(resolved[c])) db[c] = resolved[c];
      db.households = [{
        id: households.DEMO_HOUSEHOLD_ID,
        name: households.DEMO_HOUSEHOLD_NAME,
        createdAt: new Date().toISOString(),
      }];
      for (const c of households.HOUSEHOLD_COLLECTIONS) {
        for (const item of db[c]) item.householdId = households.DEMO_HOUSEHOLD_ID;
      }
      for (const member of db.members) member.householdId = households.DEMO_HOUSEHOLD_ID;
    }
    ensureAuthCollections(db);
    households.ensureHouseholdStructure(db);
    this.db = db;
    this.save();
    return db;
  }

  /**
   * איפוס בית אחד לנתוני הדוגמה (owner של אותו בית בלבד, נאכף ב-API):
   * מחליף רק את הישויות הביתיות של הבית הזה. משתמשים, חברויות, חברי
   * בית ובתים אחרים לא נוגעים. מזהי seed נשמרים אם פנויים, אחרת
   * נוצרים מזהים חדשים כדי לא להתנגש עם בית אחר.
   */
  resetHousehold(householdId) {
    const raw = JSON.parse(fs.readFileSync(this.seedFile, 'utf8'));
    const resolved = resolveSeedDates(raw, toISODate(new Date()));
    return this.transaction(() => {
      for (const c of households.HOUSEHOLD_COLLECTIONS) {
        this.db[c] = this.db[c].filter((item) => item.householdId !== householdId);
      }
      const usedIds = new Set();
      for (const c of households.HOUSEHOLD_COLLECTIONS) {
        for (const item of this.db[c]) usedIds.add(item.id);
      }
      const idMap = new Map();
      const mapId = (id) => {
        if (!idMap.has(id)) {
          idMap.set(id, usedIds.has(id) ? `${id}-${householdId.slice(0, 8)}-${idMap.size}` : id);
          usedIds.add(idMap.get(id));
        }
        return idMap.get(id);
      };
      const counts = {};
      for (const c of households.HOUSEHOLD_COLLECTIONS) {
        const items = Array.isArray(resolved[c]) ? resolved[c] : [];
        counts[c] = items.length;
        for (const item of items) {
          const copy = { ...item, id: mapId(item.id), householdId };
          if (copy.deviceId) copy.deviceId = mapId(copy.deviceId);
          this.db[c].push(copy);
        }
      }
      return counts;
    });
  }

  /* --- שמירה אינקרמנטלית (diff ברמת שורה) --- */

  pkFields(collection) {
    return TABLES[collection].pk || ['id'];
  }

  pkKey(collection, item) {
    return this.pkFields(collection).map((f) => String(item[f])).join('\u0000');
  }

  /**
   * מנרמל פריט לשורת מסד: ערכים לפי סדר העמודות, ברירות מחדל לשדות
   * אופציונליים חסרים (נתוני JSON ישנים), וקישור חבר בית למשתמש
   * לפי userId או אימייל.
   */
  rowValues(collection, item, userIdByEmail) {
    const { columns } = TABLES[collection];
    return Object.keys(columns).map((field) => {
      if (collection === 'members' && field === 'userId') {
        if (item.userId) return item.userId;
        return userIdByEmail.get(String(item.email || '').toLowerCase()) || null;
      }
      const value = item[field];
      if (value !== undefined && value !== null) return value;
      if (value === null) return null;
      return FIELD_DEFAULTS[field] !== undefined ? FIELD_DEFAULTS[field] : null;
    });
  }

  /** תמונת שורות מנורמלת של כל האוספים, להשוואת diff. */
  snapshotRows(db) {
    const userIdByEmail = new Map((db.users || []).map((u) => [String(u.email).toLowerCase(), u.id]));
    const snapshot = {};
    for (const collection of INSERT_ORDER) {
      const rows = new Map();
      for (const item of db[collection] || []) {
        rows.set(this.pkKey(collection, item), JSON.stringify(this.rowValues(collection, item, userIdByEmail)));
      }
      snapshot[collection] = rows;
    }
    return snapshot;
  }

  /**
   * כותב למסד רק את השורות שהשתנו מאז השמירה האחרונה: upsert לשורות
   * חדשות/מעודכנות ו-delete לשורות שנמחקו, בטרנזקציה אחת. שורה שלא
   * השתנתה לא נכתבת מחדש. אם הכתיבה נכשלת (UNIQUE/FK/CHECK) הכול
   * מתגלגל אחורה ותמונת המצב נשארת כפי שהייתה.
   */
  save() {
    if (this._txDepth > 0) return; // בתוך transaction() – הכתיבה בסוף
    // ניתוק קשרים יתומים, כמו ON DELETE SET NULL / CASCADE במסד:
    // מטלה/תקלה/היסטוריה של מכשיר שנמחק נשארת בלי מכשיר,
    // ו-session של משתמש שנמחק מוסר.
    const deviceIds = new Set((this.db.devices || []).map((d) => d.id));
    for (const collection of ['tasks', 'incidents', 'history']) {
      for (const item of this.db[collection] || []) {
        if (item.deviceId && !deviceIds.has(item.deviceId)) item.deviceId = null;
      }
    }
    const userIds = new Set((this.db.users || []).map((u) => u.id));
    this.db.sessions = (this.db.sessions || []).filter((x) => userIds.has(x.userId));
    this.db.notificationReads = (this.db.notificationReads || []).filter((x) => userIds.has(x.userId));
    this.db.notificationPreferences = (this.db.notificationPreferences || []).filter((x) => userIds.has(x.userId));
    this.db.memberships = (this.db.memberships || []).filter((x) => userIds.has(x.userId));
    const householdIds = new Set((this.db.households || []).map((h) => h.id));
    for (const user of this.db.users || []) {
      if (user.activeHouseholdId && !householdIds.has(user.activeHouseholdId)) {
        user.activeHouseholdId = null;
      }
    }
    for (const member of this.db.members || []) {
      if (member.userId && !userIds.has(member.userId)) member.userId = null;
    }
    // ישות ביתית בלי householdId (קוד פנימי/נתון ישן) משויכת לבית
    // הראשון; ה-API תמיד קובע בית פעיל במפורש. אם אין בית בכלל נוצר
    // בית ברירת מחדל כדי לא לאבד נתון.
    const needsHousehold = [...households.HOUSEHOLD_COLLECTIONS, 'members']
      .some((c) => (this.db[c] || []).some((item) => !item.householdId));
    if (needsHousehold && !(this.db.households || []).length) {
      this.db.households = this.db.households || [];
      this.db.households.push({
        id: households.DEFAULT_HOUSEHOLD_ID, name: 'הבית שלי', createdAt: new Date().toISOString(),
      });
    }
    if (needsHousehold) {
      const firstHouseholdId = this.db.households[0].id;
      for (const c of [...households.HOUSEHOLD_COLLECTIONS, 'members']) {
        for (const item of this.db[c] || []) {
          if (!item.householdId) item.householdId = firstHouseholdId;
        }
      }
    }

    const userIdByEmail = new Map((this.db.users || []).map((u) => [String(u.email).toLowerCase(), u.id]));
    const previous = this._persisted || this.snapshotRows(this.emptyDb());
    const current = {};
    const upserts = []; // {collection, values}
    const deletes = []; // {collection, pkValues}
    for (const collection of INSERT_ORDER) {
      const rows = new Map();
      for (const item of this.db[collection] || []) {
        const values = this.rowValues(collection, item, userIdByEmail);
        const key = this.pkKey(collection, item);
        const serialized = JSON.stringify(values);
        rows.set(key, serialized);
        if (previous[collection].get(key) !== serialized) {
          upserts.push({ collection, values });
        }
      }
      current[collection] = rows;
      for (const key of previous[collection].keys()) {
        if (!rows.has(key)) {
          deletes.push({ collection, pkValues: key.split('\u0000') });
        }
      }
    }
    this.lastSaveStats = { upserts: upserts.length, deletes: deletes.length };
    if (!upserts.length && !deletes.length) {
      this._persisted = current;
      return;
    }
    // upsert בסדר אב-לפני-בן, delete בסדר הפוך, כדי שמפתחות זרים
    // יתקיימו בכל שלב בטרנזקציה.
    const orderIndex = new Map(INSERT_ORDER.map((c, i) => [c, i]));
    upserts.sort((a, b) => orderIndex.get(a.collection) - orderIndex.get(b.collection));
    deletes.sort((a, b) => orderIndex.get(b.collection) - orderIndex.get(a.collection));
    this.sqlite.exec('BEGIN');
    try {
      for (const { collection, values } of upserts) {
        const { table, columns } = TABLES[collection];
        const fields = Object.keys(columns);
        const columnNames = fields.map((f) => columns[f]);
        const pkColumns = this.pkFields(collection).map((f) => columns[f]);
        const updateColumns = columnNames.filter((c) => !pkColumns.includes(c));
        const placeholders = columnNames.map(() => '?').join(', ');
        const conflict = updateColumns.length
          ? `ON CONFLICT (${pkColumns.join(', ')}) DO UPDATE SET ${updateColumns.map((c) => `${c} = excluded.${c}`).join(', ')}`
          : `ON CONFLICT (${pkColumns.join(', ')}) DO NOTHING`;
        this.sqlite.prepare(
          `INSERT INTO ${table} (${columnNames.join(', ')}) VALUES (${placeholders}) ${conflict}`
        ).run(...values);
      }
      for (const { collection, pkValues } of deletes) {
        const { table, columns } = TABLES[collection];
        const where = this.pkFields(collection).map((f) => `${columns[f]} = ?`).join(' AND ');
        this.sqlite.prepare(`DELETE FROM ${table} WHERE ${where}`).run(...pkValues);
      }
      this.sqlite.exec('COMMIT');
    } catch (err) {
      this.sqlite.exec('ROLLBACK');
      throw err;
    }
    this._persisted = current;
  }

  /**
   * מריץ פעולה מרובת שלבים כיחידה אטומית: שינויים בזיכרון נכתבים
   * למסד רק בסוף; בכישלון המצב בזיכרון משוחזר והמסד לא נוגע.
   */
  transaction(fn) {
    if (this._txDepth > 0) return fn();
    const snapshot = JSON.parse(JSON.stringify(this.db));
    this._txDepth += 1;
    try {
      const result = fn();
      this._txDepth -= 1;
      this.save();
      return result;
    } catch (err) {
      this._txDepth = 0;
      this.db = snapshot;
      throw err;
    }
  }

  list(collection) {
    return this.db[collection];
  }

  get(collection, id) {
    return this.db[collection].find((x) => x.id === id || this.pkKey(collection, x) === id) || null;
  }

  insert(collection, item) {
    this.db[collection].push(item);
    try {
      this.save();
    } catch (err) {
      if (this._txDepth === 0) {
        this.db[collection] = this.db[collection].filter((x) => x !== item);
      }
      throw err;
    }
    return item;
  }

  update(collection, id, patch) {
    const idx = this.db[collection].findIndex((x) => x.id === id || this.pkKey(collection, x) === id);
    if (idx === -1) return null;
    const previous = this.db[collection][idx];
    this.db[collection][idx] = { ...previous, ...patch };
    if (previous.id !== undefined) this.db[collection][idx].id = previous.id;
    try {
      this.save();
    } catch (err) {
      if (this._txDepth === 0) this.db[collection][idx] = previous;
      throw err;
    }
    return this.db[collection][idx];
  }

  remove(collection, id) {
    const before = this.db[collection];
    const next = before.filter((x) => x.id !== id && this.pkKey(collection, x) !== id);
    if (next.length === before.length) return false;
    this.db[collection] = next;
    try {
      this.save();
    } catch (err) {
      if (this._txDepth === 0) this.db[collection] = before;
      throw err;
    }
    return true;
  }

  close() {
    if (this._closed) return;
    this._closed = true;
    try {
      this.sqlite.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch { /* המסד כבר סגור */ }
    this.sqlite.close();
  }
}

module.exports = { Store, COLLECTIONS, MIGRATIONS, TABLES };
