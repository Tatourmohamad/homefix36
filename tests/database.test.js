'use strict';
/* בדיקות מסד SQLite: סכמה, מיגרציות, מפתחות זרים, טרנזקציות, התמדה,
   ייבוא JSON ישן, Bearer token ו-CORS ללקוח האנדרואיד. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Store, MIGRATIONS } = require('../src/store');
const { createServer } = require('../src/app');

const seedFile = path.join(__dirname, '..', 'data', 'seed.json');

function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'homefix-db-test-'));
  const dbFile = path.join(dir, 'homefix.db');
  const store = new Store(dbFile, seedFile);
  return { dir, dbFile, store };
}

test('סכמה רלציונית: טבלאות, מיגרציות ממוספרות, WAL ומפתחות זרים פעילים', () => {
  const { dir, store } = tmpStore();
  const tables = store.sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
    .all().map((r) => r.name);
  for (const t of ['users', 'sessions', 'members', 'devices', 'tasks', 'incidents', 'guides', 'history', 'schema_migrations']) {
    assert.ok(tables.includes(t), `טבלה ${t} קיימת`);
  }
  assert.equal(store.schemaVersion(), MIGRATIONS[MIGRATIONS.length - 1].version);
  const applied = store.sqlite.prepare('SELECT version FROM schema_migrations ORDER BY version').all();
  assert.deepEqual(applied.map((r) => r.version), MIGRATIONS.map((m) => m.version));
  assert.equal(store.sqlite.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  assert.equal(store.sqlite.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
  const fks = store.sqlite.prepare("PRAGMA foreign_key_list('tasks')").all();
  assert.ok(fks.some((fk) => fk.table === 'devices' && fk.on_delete === 'SET NULL'));
  const sessionFks = store.sqlite.prepare("PRAGMA foreign_key_list('sessions')").all();
  assert.ok(sessionFks.some((fk) => fk.table === 'users' && fk.on_delete === 'CASCADE'));
  const indexes = store.sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map((r) => r.name);
  assert.ok(indexes.includes('idx_tasks_next_due'));
  assert.ok(indexes.includes('idx_incidents_status'));
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('התמדה: נתונים ומשתמשים נשמרים בין סגירה לפתיחה מחדש של המסד', () => {
  const { dir, dbFile, store } = tmpStore();
  store.insert('devices', {
    id: 'dev-persist', name: 'מכשיר מתמיד', type: 'אחר', brand: '', model: '',
    location: 'מחסן', purchaseDate: null, warrantyEnd: null, serialNumber: '', notes: '',
  });
  store.close();
  const reopened = new Store(dbFile, seedFile);
  assert.ok(reopened.db.devices.some((d) => d.id === 'dev-persist'));
  assert.ok(reopened.db.users.some((u) => u.email === 'owner@homefix.local'));
  assert.equal(reopened.db.devices.length, 7); // 6 seed + 1, בלי seed כפול
  reopened.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('מיגרציית JSON→SQLite שומרת משתמשים ו-sessions ומגבה את הקובץ הישן', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'homefix-json-migration-'));
  const legacy = path.join(dir, 'db.json');
  const seed = JSON.parse(fs.readFileSync(seedFile, 'utf8'));
  fs.writeFileSync(legacy, JSON.stringify({
    devices: [{ id: 'dev-json', name: 'מכשיר מה-JSON', type: 'מקרר', brand: 'X', model: 'Y', location: 'מטבח', purchaseDate: null, warrantyEnd: null, serialNumber: '', notes: '' }],
    tasks: [], incidents: [], guides: [], history: [],
    members: seed.members,
    users: seed.users,
    sessions: [{
      id: 'sess-json', userId: 'user-demo', tokenHash: 'a'.repeat(64),
      createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 86400000).toISOString(),
    }],
  }));
  const store = new Store(path.join(dir, 'homefix.db'), seedFile);
  assert.ok(store.db.devices.some((d) => d.id === 'dev-json'));
  assert.ok(store.db.users.some((u) => u.email === 'owner@homefix.local' && u.passwordHash));
  assert.ok(store.db.sessions.some((s) => s.id === 'sess-json'));
  assert.ok(fs.existsSync(legacy + '.bak'));
  assert.ok(!fs.existsSync(legacy));
  store.close();
  // פתיחה שנייה לא מייבאת שוב ולא מאבדת
  const again = new Store(path.join(dir, 'homefix.db'), seedFile);
  assert.equal(again.db.devices.length, 1);
  again.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('מחיקת מכשיר מנתקת מטלות/תקלות/היסטוריה (ON DELETE SET NULL)', () => {
  const { dir, store } = tmpStore();
  assert.ok(store.db.tasks.some((t) => t.deviceId === 'dev-ac'));
  store.remove('devices', 'dev-ac');
  assert.ok(store.db.tasks.every((t) => t.deviceId !== 'dev-ac'));
  assert.ok(store.db.incidents.every((i) => i.deviceId !== 'dev-ac'));
  assert.ok(store.db.history.every((h) => h.deviceId !== 'dev-ac'));
  const row = store.sqlite
    .prepare("SELECT COUNT(*) AS n FROM tasks WHERE device_id = 'dev-ac'").get();
  assert.equal(row.n, 0);
  const orphan = store.sqlite.prepare('PRAGMA foreign_key_check').all();
  assert.equal(orphan.length, 0);
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('UNIQUE אימייל ברמת המסד + טרנזקציה שמתגלגלת אחורה בכישלון', () => {
  const { dir, dbFile, store } = tmpStore();
  // ישירות מול SQL: אימייל כפול נדחה על ידי המסד עצמו
  assert.throws(() => {
    store.sqlite.prepare(
      "INSERT INTO users (id, name, email, role) VALUES ('u-dup', 'כפול', 'owner@homefix.local', 'viewer')"
    ).run();
  }, /UNIQUE/);
  // טרנזקציה: שינוי תקין + שגיאה באמצע = שום דבר לא נשמר
  const before = store.db.devices.length;
  assert.throws(() => {
    store.transaction(() => {
      store.insert('devices', {
        id: 'dev-tx', name: 'לא יישמר', type: 'אחר', brand: '', model: '', location: '',
        purchaseDate: null, warrantyEnd: null, serialNumber: '', notes: '',
      });
      throw new Error('כישלון מכוון');
    });
  }, /כישלון מכוון/);
  assert.equal(store.db.devices.length, before);
  store.close();
  const reopened = new Store(dbFile, seedFile);
  assert.ok(!reopened.db.devices.some((d) => d.id === 'dev-tx'));
  reopened.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Bearer token + CORS: כניסה מחזירה token, בקשה עם Authorization עובדת', async () => {
  const { dir, store } = tmpStore();
  const server = createServer({ store, publicDir: path.join(__dirname, '..', 'public') });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // preflight ממקור האנדרואיד (Origin: null)
    const preflight = await fetch(base + '/api/devices', {
      method: 'OPTIONS',
      headers: {
        Origin: 'null',
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'authorization',
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'null');
    // מקור לא מורשה לא מקבל CORS
    const evil = await fetch(base + '/api/health', { headers: { Origin: 'https://evil.example.com' } });
    assert.equal(evil.headers.get('access-control-allow-origin'), null);

    const login = await fetch(base + '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'null' },
      body: JSON.stringify({ email: 'owner@homefix.local', password: 'HomeFix123!' }),
    });
    assert.equal(login.status, 200);
    const { token, user } = await login.json();
    assert.ok(token && token.length >= 32, 'כניסה מחזירה Bearer token');
    assert.equal(user.role, 'owner');

    const me = await fetch(base + '/api/auth/me', {
      headers: { Authorization: `Bearer ${token}`, Origin: 'null' },
    });
    assert.equal(me.status, 200);
    assert.equal((await me.json()).user.email, 'owner@homefix.local');

    const devices = await fetch(base + '/api/devices', {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(devices.status, 200);

    const bad = await fetch(base + '/api/auth/me', {
      headers: { Authorization: 'Bearer not-a-real-token' },
    });
    assert.equal(bad.status, 401);

    const logout = await fetch(base + '/api/auth/logout', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(logout.status, 200);
    const after = await fetch(base + '/api/auth/me', {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(after.status, 401, 'יציאה מבטלת גם Bearer token');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('HOMEFIX_DEMO_ACCOUNT=off: אין חשבון הדגמה, הנרשם הראשון יהיה בעלים', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'homefix-no-demo-'));
  process.env.HOMEFIX_DEMO_ACCOUNT = 'off';
  try {
    const store = new Store(path.join(dir, 'homefix.db'), seedFile);
    assert.equal(store.db.users.length, 0);
    store.close();
  } finally {
    delete process.env.HOMEFIX_DEMO_ACCOUNT;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
