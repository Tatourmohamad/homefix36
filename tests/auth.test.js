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

async function req(method, urlPath, body, cookie, extraHeaders) {
  const res = await fetch(base + urlPath, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(cookie ? { Cookie: cookie } : {}),
      ...(extraHeaders || {}),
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

test('הרשמה ללא הזמנה: בית עצמאי משלו כ-owner, בלי גישה לבית ההדגמה', async () => {
  const reg = await req('POST', '/api/auth/register', {
    name: 'משתמש חדש', email: 'viewer@example.com', password: 'Viewer123!',
  });
  assert.equal(reg.status, 201);
  // לא עוד viewer בבית המשותף: בית חדש משלו והוא owner שלו.
  assert.equal(reg.json.user.role, 'owner');
  assert.equal(reg.json.households.length, 1);
  assert.equal(reg.json.households[0].name, 'הבית של משתמש חדש');
  assert.equal(reg.json.households[0].role, 'owner');
  assert.equal(reg.json.activeHouseholdId, reg.json.households[0].id);
  const cookie = reg.cookie;
  assert.ok(cookie, 'הרשמה מחברת אוטומטית');

  const state = await req('GET', '/api/state', undefined, cookie);
  assert.equal(state.status, 200);
  assert.deepEqual(state.json.devices, [], 'הבית החדש ריק ממכשירי בית ההדגמה');
  assert.equal(state.json.dashboard.counts.devices, 0);
  assert.ok(state.json.guides.length > 0, 'מדריכי ברירת מחדל בלבד');
  assert.deepEqual(state.json.members.map((m) => m.email), ['viewer@example.com']);

  // כתיבה וייצוא בבית שלו עובדים, ולא כוללים נתוני הדגמה.
  const write = await req('POST', '/api/devices', { name: 'מזגן שלי', type: 'מזגן' }, cookie);
  assert.equal(write.status, 201);
  assert.equal(write.json.householdId, reg.json.activeHouseholdId);
  const csv = await req('GET', '/api/export/report.csv', undefined, cookie);
  assert.equal(csv.status, 200);
  assert.ok(csv.text.includes('מזגן שלי'));
  assert.ok(!csv.text.includes('מזגן סלון'), 'ייצוא לא כולל מכשיר מבית ההדגמה');

  // גישה לבית ההדגמה (שאינו חבר בו): 404 גנרי בלי שם הבית.
  const foreign = { 'X-HomeFix-Household-Id': 'household-demo' };
  for (const [method, urlPath, body] of [
    ['GET', '/api/state', undefined],
    ['GET', '/api/devices', undefined],
    ['GET', '/api/export/report.csv', undefined],
    ['POST', '/api/devices', { name: 'x', type: 'אחר' }],
    ['POST', '/api/members', { name: 'x', email: 'x@example.com' }],
    ['DELETE', '/api/devices/dev-ac', undefined],
  ]) {
    const r = await req(method, urlPath, body, cookie, foreign);
    assert.equal(r.status, 404, `${method} ${urlPath} לבית זר`);
    assert.ok(!r.text.includes('בית ההדגמה'), 'אין דליפת שם הבית הזר');
    assert.ok(!r.text.includes('מזגן סלון'), 'אין דליפת נתוני הבית הזר');
  }
  // גם פריט של בית אחר בלי כותרת בית: 404 כמו פריט שלא קיים.
  assert.equal((await req('GET', '/api/devices/dev-ac', undefined, cookie)).status, 404);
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

test('owner משדרג viewer מוזמן דרך ניהול חברי בית, והתפקיד מתעדכן מיד', async () => {
  const owner = await login('owner@homefix.local', 'HomeFix123!');
  // viewer נוצר רק מהזמנה כצופה לבית מסוים.
  const invite = await req('POST', '/api/members', {
    name: 'צופה מוזמן', email: 'upgrade@example.com', role: 'צופה',
  }, owner.cookie);
  assert.equal(invite.status, 201);
  const reg = await req('POST', '/api/auth/register', {
    name: 'צופה מוזמן', email: 'upgrade@example.com', password: 'Upgrade123!',
  });
  assert.equal(reg.status, 201);
  assert.equal(reg.json.user.role, 'viewer');
  assert.deepEqual(reg.json.households.map((h) => h.id), ['household-demo']);
  // צופה בבית ההדגמה: קריאה כן, כתיבה/ייצוא/ניהול חברים/איפוס לא.
  assert.equal((await req('GET', '/api/devices', undefined, reg.cookie)).status, 200);
  assert.equal((await req('POST', '/api/devices', { name: 'x', type: 'אחר' }, reg.cookie)).status, 403);
  assert.equal((await req('DELETE', '/api/devices/dev-ac', undefined, reg.cookie)).status, 403);
  assert.equal((await req('GET', '/api/export/report.csv', undefined, reg.cookie)).status, 403);
  assert.equal((await req('POST', '/api/members', { name: 'x', email: 'x2@example.com' }, reg.cookie)).status, 403);
  assert.equal((await req('POST', '/api/seed/reset', {}, reg.cookie)).status, 403);

  const members = await req('GET', '/api/members', undefined, owner.cookie);
  const viewerMember = members.json.members.find((m) => m.email === 'upgrade@example.com');
  assert.ok(viewerMember, 'המוזמן מופיע כחבר בית בבית ההדגמה');
  assert.equal(viewerMember.role, 'צופה');
  assert.equal(viewerMember.status, 'פעיל');
  // הנרשם בלי הזמנה מהבדיקה הקודמת לא מופיע בבית ההדגמה.
  assert.ok(!members.json.members.some((m) => m.email === 'viewer@example.com'));

  const upgraded = await req('PUT', `/api/members/${viewerMember.id}`, { role: 'דייר' }, owner.cookie);
  assert.equal(upgraded.status, 200);

  const viewer = await login('upgrade@example.com', 'Upgrade123!');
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

test('תפקיד ראשוני: מוזמן מקבל את התפקיד שהוזמן, אחר הופך ל-owner של בית משלו', async () => {
  const auth = require('../src/auth');
  const db = { users: [], members: [] };
  assert.equal(auth.roleForRegistration(db, 'first@example.com'), 'owner');
  db.users.push({ email: 'a@example.com', role: 'owner' });
  // בלי הזמנה: owner של בית חדש משלו, לא viewer בבית של אחר.
  assert.equal(auth.roleForRegistration(db, 'second@example.com'), 'owner');
  db.members.push({ email: 'invited@example.com', role: 'דייר', householdId: 'h1' });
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
  assert.equal(migrated.db.households.length, 1, 'בית ברירת מחדל אחד לנתונים הישנים');
  assert.equal(migrated.db.devices[0].householdId, migrated.db.households[0].id);
  assert.ok(migrated.db.memberships.some(
    (m) => m.userId === demo.id && m.householdId === migrated.db.households[0].id && m.role === 'owner'));
  assert.ok(migrated.db.members.some(
    (m) => m.email === 'old@example.com' && m.status === 'הוזמן' &&
      m.householdId === migrated.db.households[0].id), 'הזמנה ממתינה נשמרה בבית ברירת המחדל');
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
