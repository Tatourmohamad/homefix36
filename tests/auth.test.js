'use strict';
/* בדיקות משתמשים והרשאות: הרשמה, כניסה, יציאה, תפקידים ואכיפה בשרת */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Store } = require('../src/store');
const { createServer } = require('../src/app');

let server;
let base;
let tmpDir;
let store;

test.before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'homefix-auth-test-'));
  store = new Store(
    path.join(tmpDir, 'homefix.db'),
    path.join(__dirname, '..', 'data', 'seed.json')
  );
  server = createServer({ store, publicDir: path.join(__dirname, '..', 'public') });
  await new Promise((resolve) => server.listen(0, resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function req(method, urlPath, body, cookie) {
  const res = await fetch(base + urlPath, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* CSV/HTML */ }
  const setCookie = res.headers.get('set-cookie');
  return { status: res.status, headers: res.headers, text, json, cookie: setCookie ? setCookie.split(';')[0] : null };
}

async function login(email, password) {
  const r = await req('POST', '/api/auth/login', { email, password });
  assert.equal(r.status, 200, `כניסה עבור ${email}`);
  return r;
}

test('בלי כניסה: health פתוח, כל השאר 401', async () => {
  assert.equal((await req('GET', '/api/health')).status, 200);
  assert.equal((await req('GET', '/api/dashboard')).status, 401);
  assert.equal((await req('GET', '/api/devices')).status, 401);
  assert.equal((await req('GET', '/api/auth/me')).status, 401);
  assert.equal((await req('POST', '/api/auth/logout', {})).status, 401);
  assert.equal((await req('GET', '/api/export/report.csv')).status, 401);
});

test('כניסה עם חשבון ההדגמה: cookie מאובטח, me ויציאה מבטלת session', async () => {
  const r = await login('owner@homefix.local', 'HomeFix123!');
  assert.equal(r.json.user.role, 'owner');
  assert.equal(r.json.user.roleLabel, 'בעלים');
  assert.ok(!('passwordHash' in r.json.user), 'לא חושפים hash ללקוח');
  const setCookie = r.headers.get('set-cookie');
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Lax/);

  const me = await req('GET', '/api/auth/me', undefined, r.cookie);
  assert.equal(me.status, 200);
  assert.equal(me.json.user.email, 'owner@homefix.local');

  const out = await req('POST', '/api/auth/logout', {}, r.cookie);
  assert.equal(out.status, 200);
  assert.equal((await req('GET', '/api/auth/me', undefined, r.cookie)).status, 401);
});

test('סיסמה שגויה ואימייל לא קיים מחזירים אותה שגיאה גנרית', async () => {
  const wrong = await req('POST', '/api/auth/login', { email: 'owner@homefix.local', password: 'wrong-pass' });
  assert.equal(wrong.status, 401);
  const ghost = await req('POST', '/api/auth/login', { email: 'ghost@example.com', password: 'wrong-pass' });
  assert.equal(ghost.status, 401);
  assert.equal(wrong.json.error.message, ghost.json.error.message);
});

test('הרשמה רגילה מקבלת viewer: קריאה כן, כתיבה וייצוא 403', async () => {
  const reg = await req('POST', '/api/auth/register', {
    name: 'צופה חדש', email: 'viewer@example.com', password: 'Viewer123!',
  });
  assert.equal(reg.status, 201);
  assert.equal(reg.json.user.role, 'viewer');
  const cookie = reg.cookie;
  assert.ok(cookie, 'הרשמה מחברת אוטומטית');

  assert.equal((await req('GET', '/api/dashboard', undefined, cookie)).status, 200);
  assert.equal((await req('GET', '/api/devices', undefined, cookie)).status, 200);
  const write = await req('POST', '/api/devices', { name: 'מזגן', type: 'מזגן' }, cookie);
  assert.equal(write.status, 403);
  assert.equal((await req('DELETE', '/api/devices/dev-ac', undefined, cookie)).status, 403);
  assert.equal((await req('POST', '/api/tasks/task-ac-filter/complete', {}, cookie)).status, 403);
  assert.equal((await req('GET', '/api/export/report.csv', undefined, cookie)).status, 403);
  assert.equal((await req('POST', '/api/members', { name: 'x', email: 'x@example.com' }, cookie)).status, 403);
});

test('הרשמה עם אימייל כפול מחזירה 409, וסיסמה קצרה 400', async () => {
  const dup = await req('POST', '/api/auth/register', {
    name: 'כפול', email: 'VIEWER@example.com', password: 'Viewer123!',
  });
  assert.equal(dup.status, 409);
  const short = await req('POST', '/api/auth/register', {
    name: 'קצר', email: 'short@example.com', password: '123',
  });
  assert.equal(short.status, 400);
});

test('מוזמן מראש מקבל את התפקיד שהוזמן (דייר מה־seed)', async () => {
  // ב־seed: roommate@example.com מוזמן כ"דייר"
  const reg = await req('POST', '/api/auth/register', {
    name: 'הדייר', email: 'roommate@example.com', password: 'Tenant123!',
  });
  assert.equal(reg.status, 201);
  assert.equal(reg.json.user.role, 'tenant');

  const cookie = reg.cookie;
  const created = await req('POST', '/api/devices', { name: 'מייבש', type: 'מייבש' }, cookie);
  assert.equal(created.status, 201);
  assert.equal((await req('GET', '/api/export/report.csv', undefined, cookie)).status, 200);
  // דייר לא מנהל חברי בית ולא מאפס נתונים
  assert.equal((await req('POST', '/api/members', { name: 'x', email: 'y@example.com' }, cookie)).status, 403);
  assert.equal((await req('PUT', '/api/members/mem-2', { role: 'בעלים' }, cookie)).status, 403);
  assert.equal((await req('POST', '/api/seed/reset', {}, cookie)).status, 403);
});

test('owner משדרג viewer דרך ניהול חברי בית, והתפקיד מתעדכן מיד', async () => {
  const owner = await login('owner@homefix.local', 'HomeFix123!');
  const members = await req('GET', '/api/members', undefined, owner.cookie);
  const viewerMember = members.json.members.find((m) => m.email === 'viewer@example.com');
  assert.ok(viewerMember, 'נרשם חדש מופיע כחבר בית');
  assert.equal(viewerMember.role, 'צופה');
  assert.equal(viewerMember.status, 'פעיל');

  const upgraded = await req('PUT', `/api/members/${viewerMember.id}`, { role: 'דייר' }, owner.cookie);
  assert.equal(upgraded.status, 200);

  const viewer = await login('viewer@example.com', 'Viewer123!');
  assert.equal(viewer.json.user.role, 'tenant');
  const created = await req('POST', '/api/devices', { name: 'תנור', type: 'תנור' }, viewer.cookie);
  assert.equal(created.status, 201);
});

test('owner מזמין חבר בית, וההרשמה עם אותו אימייל מקבלת את התפקיד', async () => {
  const owner = await login('owner@homefix.local', 'HomeFix123!');
  const invite = await req('POST', '/api/members', {
    name: 'שותפה', email: 'partner2@example.com', role: 'דייר',
  }, owner.cookie);
  assert.equal(invite.status, 201);
  assert.equal(invite.json.status, 'הוזמן');

  const reg = await req('POST', '/api/auth/register', {
    name: 'שותפה', email: 'partner2@example.com', password: 'Partner123!',
  });
  assert.equal(reg.status, 201);
  assert.equal(reg.json.user.role, 'tenant');
});

test('לא ניתן להוריד או להסיר את ה־owner האחרון', async () => {
  const owner = await login('owner@homefix.local', 'HomeFix123!');
  const members = await req('GET', '/api/members', undefined, owner.cookie);
  const ownerMember = members.json.members.find((m) => m.email === 'owner@homefix.local');
  assert.ok(ownerMember);
  const demote = await req('PUT', `/api/members/${ownerMember.id}`, { role: 'צופה' }, owner.cookie);
  assert.equal(demote.status, 409);
  const remove = await req('DELETE', `/api/members/${ownerMember.id}`, undefined, owner.cookie);
  assert.equal(remove.status, 409);
});

test('המשתמש הראשון במערכת ריקה הופך ל־owner', async () => {
  const auth = require('../src/auth');
  const db = { users: [], members: [] };
  assert.equal(auth.roleForRegistration(db, 'first@example.com'), 'owner');
  db.users.push({ email: 'a@example.com', role: 'owner' });
  assert.equal(auth.roleForRegistration(db, 'second@example.com'), 'viewer');
  db.members.push({ email: 'invited@example.com', role: 'דייר' });
  assert.equal(auth.roleForRegistration(db, 'invited@example.com'), 'tenant');
});

test('סיסמאות נשמרות כ־hash בלבד, ו־session נשמר כ־hash', async () => {
  const raw = fs.readFileSync(path.join(tmpDir, 'homefix.db'), 'latin1');
  assert.ok(!raw.includes('HomeFix123!'), 'סיסמת הדגמה לא בטקסט גלוי');
  assert.ok(!raw.includes('Viewer123!'), 'סיסמת משתמש לא בטקסט גלוי');
  const db = store.db;
  assert.ok(db.users.every((u) => u.passwordHash && u.passwordSalt && u.passwordAlgo === 'scrypt'));
  assert.ok(db.sessions.length >= 1);
  assert.ok(db.sessions.every((s) => /^[0-9a-f]{64}$/.test(s.tokenHash)));
});

test('מיגרציה: db.json ישן בלי משתמשים מיובא ל-SQLite, שומר נתונים ומקבל חשבון הדגמה', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'homefix-migration-'));
  const file = path.join(dir, 'db.json');
  fs.writeFileSync(file, JSON.stringify({
    devices: [{ id: 'dev-old', name: 'מכשיר ותיק', type: 'מקרר' }],
    tasks: [], incidents: [], guides: [],
    members: [{ id: 'mem-old', name: 'ותיק', email: 'old@example.com', role: 'דייר', status: 'הוזמן' }],
    history: [],
  }));
  const migrated = new Store(file, path.join(__dirname, '..', 'data', 'seed.json'));
  assert.equal(migrated.db.devices.length, 1);
  assert.equal(migrated.db.devices[0].name, 'מכשיר ותיק');
  assert.ok(migrated.db.members.some((m) => m.email === 'old@example.com'));
  const demo = migrated.db.users.find((u) => u.email === 'owner@homefix.local');
  assert.ok(demo && demo.role === 'owner');
  assert.ok(Array.isArray(migrated.db.sessions));
  assert.ok(fs.existsSync(path.join(dir, 'homefix.db')), 'נוצר מסד SQLite');
  assert.ok(fs.existsSync(file + '.bak'), 'ה-JSON הישן גובה');
  assert.ok(!fs.existsSync(file), 'ה-JSON הישן לא נשאר במקומו');
  migrated.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('הגבלת ניסיונות כניסה: אחרי 5 כשלונות מחזיר 429', async () => {
  for (let i = 0; i < 5; i++) {
    const r = await req('POST', '/api/auth/login', { email: 'brute@example.com', password: 'nope-nope' });
    assert.equal(r.status, 401);
  }
  const blocked = await req('POST', '/api/auth/login', { email: 'brute@example.com', password: 'nope-nope' });
  assert.equal(blocked.status, 429);
});
