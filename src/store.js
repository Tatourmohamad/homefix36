'use strict';
/**
 * HomeFix – שכבת אחסון (Data Access Layer) מעל SQLite רלציוני.
 *
 * הנתונים נשמרים במסד SQLite אמיתי (node:sqlite המובנה, בלי תלויות
 * חיצוניות) עם טבלאות מנורמלות, מפתחות זרים, אינדקסים ואילוצים.
 * נדרש Node.js 22.5+ (מומלץ 24 LTS) – גרסאות ישנות יותר לא כוללות
 * את node:sqlite.
 *
 * מיגרציה מגרסה קודמת: אם קיים data/db.json ישן ואין עדיין מסד SQLite
 * עם נתונים, הנתונים מיובאים אוטומטית ל-SQLite והקובץ הישן מגובה
 * ל-db.json.bak. בהפעלה ראשונה בלי נתונים נטען seed מנתוני הדוגמה.
 *
 * ה-API הפנימי נשמר תואם לגרסה הקודמת (store.db + list/get/insert/
 * update/remove/save) כדי שהשרת והלוגיקה לא ישתנו; save() כותב את
 * המצב הנוכחי לטבלאות בטרנזקציה אחת, כך שכל שמירה היא אטומית.
 */
const fs = require('fs');
const path = require('path');
const { resolveSeedDates, toISODate } = require('./logic');
const { ensureAuthCollections } = require('./auth');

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

const COLLECTIONS = ['devices', 'tasks', 'incidents', 'guides', 'members', 'history', 'users', 'sessions',
  'activityEvents', 'notificationPreferences', 'notificationReads'];

/* מיפוי אוסף -> טבלה ועמודות (שם שדה באובייקט -> שם עמודה ב-SQL).
   הסדר חשוב: טבלאות אב לפני טבלאות בן בהכנסה, הפוך במחיקה. */
const TABLES = {
  users: {
    table: 'users',
    columns: {
      id: 'id', name: 'name', email: 'email', role: 'role',
      passwordAlgo: 'password_algo', passwordSalt: 'password_salt', passwordHash: 'password_hash',
      localPasswordAlgo: 'local_password_algo', localPasswordSalt: 'local_password_salt',
      localPasswordHash: 'local_password_hash', localPasswordIterations: 'local_password_iterations',
      createdAt: 'created_at',
    },
  },
  members: {
    table: 'members',
    columns: { id: 'id', name: 'name', email: 'email', role: 'role', status: 'status' },
  },
  devices: {
    table: 'devices',
    columns: {
      id: 'id', name: 'name', type: 'type', brand: 'brand', model: 'model', location: 'location',
      purchaseDate: 'purchase_date', warrantyEnd: 'warranty_end', serialNumber: 'serial_number', notes: 'notes',
    },
  },
  guides: {
    table: 'guides',
    columns: {
      id: 'id', title: 'title', deviceType: 'device_type', model: 'model', kind: 'kind', url: 'url', tips: 'tips',
    },
  },
  tasks: {
    table: 'tasks',
    columns: {
      id: 'id', title: 'title', deviceId: 'device_id', category: 'category',
      frequencyDays: 'frequency_days', lastDone: 'last_done', nextDue: 'next_due', priority: 'priority',
      triggerType: 'trigger_type', usageThreshold: 'usage_threshold', usageUnit: 'usage_unit',
      currentUsage: 'current_usage', notes: 'notes',
    },
  },
  incidents: {
    table: 'incidents',
    columns: {
      id: 'id', title: 'title', deviceId: 'device_id', date: 'date', status: 'status', cost: 'cost',
      technicianName: 'technician_name', technicianPhone: 'technician_phone',
      description: 'description', resolution: 'resolution',
    },
  },
  history: {
    table: 'history',
    columns: {
      id: 'id', date: 'date', type: 'type', title: 'title', deviceId: 'device_id', cost: 'cost', notes: 'notes',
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
      id: 'id', eventKey: 'event_key', kind: 'kind', severity: 'severity', title: 'title',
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
const INSERT_ORDER = ['users', 'members', 'devices', 'guides', 'tasks', 'incidents', 'history', 'sessions',
  'activityEvents', 'notificationPreferences', 'notificationReads'];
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
];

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
      this.sqlite.exec('BEGIN');
      try {
        this.sqlite.exec(migration.sql);
        this.sqlite
          .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
          .run(migration.version, migration.name, new Date().toISOString());
        this.sqlite.exec('COMMIT');
      } catch (err) {
        this.sqlite.exec('ROLLBACK');
        throw err;
      }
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
      if (ensureAuthCollections(db)) this.save();
      return db;
    }
    // מסד ריק: קודם מנסים לייבא db.json ישן (מיגרציה חד-פעמית),
    // אחרת טוענים seed.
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

  seed() {
    const db = this.emptyDb();
    if (this.seedFile && fs.existsSync(this.seedFile)) {
      const raw = JSON.parse(fs.readFileSync(this.seedFile, 'utf8'));
      const resolved = resolveSeedDates(raw, toISODate(new Date()));
      for (const c of COLLECTIONS) if (Array.isArray(resolved[c])) db[c] = resolved[c];
    }
    if (/^(0|off|false|no)$/i.test(process.env.HOMEFIX_DEMO_ACCOUNT || '')) {
      // פריסה אמיתית: מסירים את חשבון ההדגמה גם מנתוני ה-seed
      db.users = db.users.filter((u) => u.email !== 'owner@homefix.local');
      db.members = db.members.filter((m) => m.email !== 'owner@homefix.local');
    }
    ensureAuthCollections(db);
    this.db = db;
    this.save();
    return db;
  }

  /**
   * כותב את המצב הנוכחי (this.db) לכל הטבלאות בטרנזקציה אחת.
   * אם הכתיבה נכשלת (למשל הפרת UNIQUE/FK/CHECK) – הכול מתגלגל אחורה
   * והמסד נשאר במצב הקודם.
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
    this.db.sessions = (this.db.sessions || []).filter((s) => userIds.has(s.userId));
    this.db.notificationReads = (this.db.notificationReads || []).filter((r) => userIds.has(r.userId));
    this.db.notificationPreferences = (this.db.notificationPreferences || []).filter((r) => userIds.has(r.userId));
    const userIdByEmail = new Map((this.db.users || []).map((u) => [u.email, u.id]));
    this.sqlite.exec('BEGIN');
    try {
      for (const collection of DELETE_ORDER) {
        this.sqlite.exec(`DELETE FROM ${TABLES[collection].table}`);
      }
      for (const collection of INSERT_ORDER) {
        const { table, columns } = TABLES[collection];
        const fields = Object.keys(columns);
        const columnNames = fields.map((f) => columns[f]);
        if (collection === 'members') columnNames.push('user_id');
        const placeholders = columnNames.map(() => '?').join(', ');
        const stmt = this.sqlite.prepare(
          `INSERT INTO ${table} (${columnNames.join(', ')}) VALUES (${placeholders})`
        );
        for (const item of this.db[collection] || []) {
          // נתוני JSON ישנים עלולים לחסר שדות אופציונליים – ממלאים ברירת מחדל
          const values = fields.map((f) => {
            if (item[f] !== undefined && item[f] !== null) return item[f];
            if (item[f] === null) return null;
            return FIELD_DEFAULTS[f] !== undefined ? FIELD_DEFAULTS[f] : null;
          });
          if (collection === 'members') {
            values.push(userIdByEmail.get(String(item.email || '').toLowerCase()) || null);
          }
          stmt.run(...values);
        }
      }
      this.sqlite.exec('COMMIT');
    } catch (err) {
      this.sqlite.exec('ROLLBACK');
      throw err;
    }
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
    return this.db[collection].find((x) => x.id === id) || null;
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
    const idx = this.db[collection].findIndex((x) => x.id === id);
    if (idx === -1) return null;
    const previous = this.db[collection][idx];
    this.db[collection][idx] = { ...previous, ...patch, id };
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
    const next = before.filter((x) => x.id !== id);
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
