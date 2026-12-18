'use strict';
/* בדיקות הפרדת משקי בית (1.5.0): בידוד צולב, הרשמה עם/בלי הזמנה,
   מעבר בין בתים, ניהול חברים לפי בית, מיגרציה מ-1.4 ושמירה
   אינקרמנטלית ברמת שורה. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Store, MIGRATIONS } = require('../src/store');
const { createServer } = require('../src/app');
const auth = require('../src/auth');

const seedFile = path.join(__dirname, '..', 'data', 'seed.json');
let server;
let base;
let tmpDir;
let store;
// משתמשים/בתים משותפים בין הבדיקות (רצות בסדר)
const ctx = {};

test.before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'homefix-households-test-'));
  store = new Store(path.join(tmpDir, 'homefix.db'), seedFile);
  server = createServer({ store, publicDir: path.join(__dirname, '..', 'public') });
  await new Promise((resolve) => server.listen(0, resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function req(method, urlPath, body, cookie, householdId) {
  const res = await fetch(base + urlPath, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(cookie ? { Cookie: cookie } : {}),
      ...(householdId ? { 'X-HomeFix-Household-Id': householdId } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* CSV/HTML */ }
  const setCookie = res.headers.get('set-cookie');
  return { status: res.status, text, json, cookie: setCookie ? setCookie.split(';')[0] : null };
}

async function register(name, email) {
  const r = await req('POST', '/api/auth/register', { name, email, password: 'Password123!' });
  assert.equal(r.status, 201, `הרשמה ${email}`);
  return r;
}

async function login(email, password = 'Password123!') {
  const r = await req('POST', '/api/auth/login', { email, password });
  assert.equal(r.status, 200, `כניסה ${email}`);
  return r;
}

test('חוזה API: auth/state כוללים user, households ו-activeHouseholdId', async () => {
  const owner = await login('owner@homefix.local', 'HomeFix123!');
  ctx.ownerCookie = owner.cookie;
  assert.deepEqual(Object.keys(owner.json.user).sort(), ['email', 'id', 'name', 'role', 'roleLabel']);
  // חשבון ההדגמה הוא owner בבית ההדגמה בלבד.
  assert.deepEqual(owner.json.households, [{ id: 'household-demo', name: 'בית ההדגמה', role: 'owner' }]);
  assert.equal(owner.json.activeHouseholdId, 'household-demo');

  const me = await req('GET', '/api/auth/me', undefined, owner.cookie);
  assert.equal(me.json.activeHouseholdId, 'household-demo');
  assert.equal(me.json.households.length, 1);

  const state = await req('GET', '/api/state', undefined, owner.cookie);
  assert.equal(state.json.household.id, 'household-demo');
  assert.equal(state.json.devices.length, 6);
  assert.ok(state.json.members.some((m) => m.email === 'roommate@example.com' && m.status === 'הוזמן'));
  assert.ok(state.json.devices.every((d) => d.householdId === 'household-demo'));
});

test('בידוד צולב: שני בתים לא רואים/כותבים/מייצאים/מקבלים התראות זה של זה', async () => {
  const a = await register('אלף', 'a@example.com');
  const b = await register('בית', 'b@example.com');
  ctx.a = a; ctx.b = b;
  ctx.houseA = a.json.activeHouseholdId;
  ctx.houseB = b.json.activeHouseholdId;
  assert.notEqual(ctx.houseA, ctx.houseB);
  assert.equal(a.json.households[0].name, 'הבית של אלף');

  const device = await req('POST', '/api/devices',
    { name: 'מכשיר סודי של אלף', type: 'מזגן' }, a.cookie);
  assert.equal(device.status, 201);
  ctx.deviceA = device.json.id;
  const task = await req('POST', '/api/tasks', {
    title: 'מטלה של אלף', deviceId: ctx.deviceA, frequencyDays: 30, nextDue: '2027-01-01',
  }, a.cookie);
  assert.equal(task.status, 201);
  const incident = await req('POST', '/api/incidents', {
    title: 'תקלה סודית של אלף', date: new Date().toISOString().slice(0, 10), status: 'פתוח',
  }, a.cookie);
  assert.equal(incident.status, 201);
  const guide = await req('POST', '/api/guides',
    { title: 'מדריך סודי של אלף', kind: 'טיפ', tips: 'טיפ' }, a.cookie);
  assert.equal(guide.status, 201);

  // B לא רואה דבר מזה בבית שלו: state, רשימות, ייצוא, התראות, חברים.
  const bState = await req('GET', '/api/state', undefined, b.cookie);
  assert.deepEqual(bState.json.devices, []);
  assert.deepEqual(bState.json.tasks, []);
  assert.deepEqual(bState.json.incidents, []);
  assert.ok(!bState.json.guides.some((g) => g.title.includes('סודי')));
  assert.deepEqual(bState.json.members.map((m) => m.email), ['b@example.com']);
  const bCsv = await req('GET', '/api/export/report.csv', undefined, b.cookie);
  assert.ok(!bCsv.text.includes('סודי של אלף'));
  const bNotif = await req('GET', '/api/notifications', undefined, b.cookie);
  assert.ok(!JSON.stringify(bNotif.json).includes('סודי של אלף'), 'התראות לא דולפות בין בתים');
  const aNotif = await req('GET', '/api/notifications', undefined, a.cookie);
  const incidentEvent = aNotif.json.notifications.find((n) => n.kind === 'incident-new');
  assert.ok(incidentEvent && incidentEvent.householdId === ctx.houseA);
  const bMark = await req('POST',
    `/api/notifications/${encodeURIComponent(incidentEvent.id)}/read`, {}, b.cookie);
  assert.equal(bMark.status, 404, 'סימון התראה של בית אחר לא אפשרי');

  // B עם כותרת הבית של A: 404 גנרי בכל סוג בקשה, בלי שם/נתונים.
  for (const [method, urlPath, body] of [
    ['GET', '/api/state', undefined],
    ['GET', '/api/devices', undefined],
    ['GET', `/api/devices/${ctx.deviceA}`, undefined],
    ['PUT', `/api/devices/${ctx.deviceA}`, { name: 'נפרץ' }],
    ['DELETE', `/api/devices/${ctx.deviceA}`, undefined],
    ['POST', '/api/devices', { name: 'נפרץ', type: 'אחר' }],
    ['GET', '/api/members', undefined],
    ['POST', '/api/members', { name: 'נפרץ', email: 'hack@example.com' }],
    ['GET', '/api/notifications', undefined],
    ['POST', '/api/seed/reset', {}],
  ]) {
    const r = await req(method, urlPath, body, b.cookie, ctx.houseA);
    assert.equal(r.status, 404, `${method} ${urlPath} לבית זר`);
    assert.ok(!r.text.includes('הבית של אלף'), 'אין דליפת שם בית');
    assert.ok(!r.text.includes('סודי'), 'אין דליפת נתונים');
  }
  // ייצוא דרך קישור עם ?householdId= של בית זר: אותו אימות.
  const bExport = await req('GET',
    `/api/export/report.csv?householdId=${ctx.houseA}`, undefined, b.cookie);
  assert.equal(bExport.status, 404);
  assert.ok(!bExport.text.includes('סודי'));
  // פריט של A בלי כותרת: 404; קישור מטלה למכשיר של בית אחר: 400.
  assert.equal((await req('GET', `/api/devices/${ctx.deviceA}`, undefined, b.cookie)).status, 404);
  const crossTask = await req('POST', '/api/tasks', {
    title: 'מטלה צולבת', deviceId: ctx.deviceA, frequencyDays: 30, nextDue: '2027-01-01',
  }, b.cookie);
  assert.equal(crossTask.status, 400);
  // רשימת הבתים עם כותרת זרה: מחזירה רק את בתי המשתמש (התאוששות לקוח).
  const bList = await req('GET', '/api/households', undefined, b.cookie, ctx.houseA);
  assert.equal(bList.status, 200);
  assert.deepEqual(bList.json.households.map((h) => h.id), [ctx.houseB]);
  // המכשיר של A לא שונה.
  const aDevice = await req('GET', `/api/devices/${ctx.deviceA}`, undefined, a.cookie);
  assert.equal(aDevice.json.name, 'מכשיר סודי של אלף');
});

test('הרשמה עם כמה הזמנות: חברות בכל בית בתפקיד שהוזמן, הרשאות לפי בית', async () => {
  // הזמנה כצופה לבית ההדגמה ואז כדייר לבית של A.
  const inviteDemo = await req('POST', '/api/members',
    { name: 'רב־ביתי', email: 'multi@example.com', role: 'צופה' }, ctx.ownerCookie);
  assert.equal(inviteDemo.status, 201);
  const inviteA = await req('POST', '/api/members',
    { name: 'רב־ביתי', email: 'multi@example.com', role: 'דייר' }, ctx.a.cookie, ctx.houseA);
  assert.equal(inviteA.status, 201, 'אותו אימייל יכול להיות מוזמן לכמה בתים');

  const multi = await register('רב־ביתי', 'multi@example.com');
  ctx.multi = multi;
  assert.deepEqual(
    multi.json.households.map((h) => [h.id, h.role]),
    [['household-demo', 'viewer'], [ctx.houseA, 'tenant']],
    'שתי ההזמנות מומשו, כל אחת בתפקיד שלה'
  );
  assert.equal(multi.json.activeHouseholdId, 'household-demo');
  assert.equal(multi.json.user.role, 'viewer');

  // בבית ההדגמה צופה: אין כתיבה/ייצוא. בבית A דייר: כתיבה וייצוא כן.
  assert.equal((await req('POST', '/api/devices', { name: 'x', type: 'אחר' }, multi.cookie)).status, 403);
  assert.equal((await req('GET', '/api/export/report.csv', undefined, multi.cookie)).status, 403);
  const writeA = await req('POST', '/api/devices',
    { name: 'מכשיר של רב־ביתי', type: 'תנור' }, multi.cookie, ctx.houseA);
  assert.equal(writeA.status, 201);
  const exportA = await req('GET',
    `/api/export/report.csv?householdId=${ctx.houseA}`, undefined, multi.cookie);
  assert.equal(exportA.status, 200);
  assert.ok(exportA.text.includes('מכשיר סודי של אלף'));
  assert.ok(!exportA.text.includes('מזגן סלון'), 'ייצוא בית A לא כולל בית הדגמה');

  // מעבר בית מרענן state ותפקיד.
  const stateA = await req('GET', '/api/state', undefined, multi.cookie, ctx.houseA);
  assert.equal(stateA.json.household.id, ctx.houseA);
  assert.equal(stateA.json.user.role, 'tenant');
  assert.ok(stateA.json.devices.some((d) => d.id === ctx.deviceA));
  assert.ok(!stateA.json.devices.some((d) => d.id === 'dev-ac'));
  // בלי כותרת: הבית האחרון שהיה פעיל (A).
  const stateDefault = await req('GET', '/api/state', undefined, multi.cookie);
  assert.equal(stateDefault.json.activeHouseholdId, ctx.houseA);
});

test('יצירת בית נוסף, מעבר בין בתים ובית ברירת מחדל אחרון פעיל', async () => {
  const bad = await req('POST', '/api/households', { name: '  ' }, ctx.a.cookie);
  assert.equal(bad.status, 400);
  const created = await req('POST', '/api/households', { name: 'דירת אלף להשכרה' }, ctx.a.cookie);
  assert.equal(created.status, 201);
  assert.equal(created.json.household.role, 'owner');
  assert.equal(created.json.households.length, 2);
  assert.equal(created.json.activeHouseholdId, created.json.household.id);
  ctx.houseA2 = created.json.household.id;

  const list = await req('GET', '/api/households', undefined, ctx.a.cookie);
  assert.deepEqual(list.json.households.map((h) => h.id), [ctx.houseA, ctx.houseA2]);
  assert.equal(list.json.activeHouseholdId, ctx.houseA2);

  // הבית החדש ריק; הבית הראשון שומר את נתוניו.
  const stateNew = await req('GET', '/api/state', undefined, ctx.a.cookie);
  assert.equal(stateNew.json.household.id, ctx.houseA2);
  assert.deepEqual(stateNew.json.devices, []);
  const stateFirst = await req('GET', '/api/state', undefined, ctx.a.cookie, ctx.houseA);
  assert.ok(stateFirst.json.devices.some((d) => d.id === ctx.deviceA));

  // גם צופה בבית אחד יכול ליצור בית משלו ולהיות owner שם.
  const multiHouse = await req('POST', '/api/households', { name: 'הבית של רב־ביתי' }, ctx.multi.cookie);
  assert.equal(multiHouse.status, 201);
  assert.equal(multiHouse.json.user.role, 'owner');
  const write = await req('POST', '/api/devices', { name: 'מקרר', type: 'מקרר' }, ctx.multi.cookie);
  assert.equal(write.status, 201);
});

test('משתמש קיים מוזמן לבית נוסף מצטרף מיד; ניהול חברים והגנת בעלים אחרון לפי בית', async () => {
  // B כבר רשום; A מזמין אותו כדייר לבית הראשון שלו.
  const invite = await req('POST', '/api/members',
    { name: 'בית', email: 'b@example.com', role: 'דייר' }, ctx.a.cookie, ctx.houseA);
  assert.equal(invite.status, 201);
  assert.equal(invite.json.status, 'פעיל', 'משתמש קיים מצטרף מיד, לא ממתין להרשמה');
  const bHouses = await req('GET', '/api/households', undefined, ctx.b.cookie);
  assert.ok(bHouses.json.households.some((h) => h.id === ctx.houseA && h.role === 'tenant'));
  const bStateA = await req('GET', '/api/state', undefined, ctx.b.cookie, ctx.houseA);
  assert.ok(bStateA.json.devices.some((d) => d.id === ctx.deviceA));

  // דייר לא מנהל חברים; רק owner של אותו בית.
  assert.equal((await req('POST', '/api/members',
    { name: 'x', email: 'x3@example.com' }, ctx.b.cookie, ctx.houseA)).status, 403);
  // owner של בית אחר (B בבית שלו) לא מנהל את בית A בלי חברות owner שם.
  const membersA = await req('GET', '/api/members', undefined, ctx.a.cookie, ctx.houseA);
  const bMember = membersA.json.members.find((m) => m.email === 'b@example.com');
  const aMember = membersA.json.members.find((m) => m.email === 'a@example.com');
  assert.equal((await req('PUT', `/api/members/${bMember.id}`,
    { role: 'בעלים' }, ctx.b.cookie, ctx.houseA)).status, 403);

  // הורדת B לצופה בבית A: כתיבה שם נחסמת, בבית שלו עדיין owner.
  const demote = await req('PUT', `/api/members/${bMember.id}`,
    { role: 'צופה' }, ctx.a.cookie, ctx.houseA);
  assert.equal(demote.status, 200);
  assert.equal((await req('POST', '/api/devices',
    { name: 'x', type: 'אחר' }, ctx.b.cookie, ctx.houseA)).status, 403);
  assert.equal((await req('POST', '/api/devices',
    { name: 'מכשיר של בית', type: 'דוד' }, ctx.b.cookie, ctx.houseB)).status, 201);

  // הגנת בעלים אחרון לכל בית: A בעלים גם בבית שני, אבל לא יכול
  // להוריד/להסיר את עצמו כבעלים אחרון של הבית הראשון.
  assert.equal((await req('PUT', `/api/members/${aMember.id}`,
    { role: 'צופה' }, ctx.a.cookie, ctx.houseA)).status, 409);
  assert.equal((await req('DELETE', `/api/members/${aMember.id}`,
    undefined, ctx.a.cookie, ctx.houseA)).status, 409);

  // הסרת B מבית A מבטלת גישה מיד; הבית שלו לא נפגע.
  assert.equal((await req('DELETE', `/api/members/${bMember.id}`,
    undefined, ctx.a.cookie, ctx.houseA)).status, 200);
  assert.equal((await req('GET', '/api/state', undefined, ctx.b.cookie, ctx.houseA)).status, 404);
  const bOwn = await req('GET', '/api/state', undefined, ctx.b.cookie, ctx.houseB);
  assert.equal(bOwn.status, 200);
  assert.ok(bOwn.json.devices.some((d) => d.name === 'מכשיר של בית'));
});

test('איפוס seed מאפס רק את הבית הפעיל', async () => {
  const demoBefore = await req('GET', '/api/state', undefined, ctx.ownerCookie);
  const reset = await req('POST', '/api/seed/reset', {}, ctx.a.cookie, ctx.houseA2);
  assert.equal(reset.status, 200);
  const stateA2 = await req('GET', '/api/state', undefined, ctx.a.cookie, ctx.houseA2);
  assert.equal(stateA2.json.devices.length, 6, 'נתוני דוגמה בבית שאופס');
  assert.ok(stateA2.json.devices.every((d) => d.householdId === ctx.houseA2));
  const stateA = await req('GET', '/api/state', undefined, ctx.a.cookie, ctx.houseA);
  assert.ok(stateA.json.devices.some((d) => d.id === ctx.deviceA), 'הבית הראשון לא אופס');
  const demoAfter = await req('GET', '/api/state', undefined, ctx.ownerCookie);
  assert.equal(demoAfter.json.devices.length, demoBefore.json.devices.length, 'בית ההדגמה לא אופס');
});

test('מיגרציה מ-DB בסכמת 1.4: בית ברירת מחדל, כל הנתונים והחברים נשמרים', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'homefix-v14-'));
  const dbFile = path.join(dir, 'homefix.db');
  // בונים מסד בדיוק כמו גרסה 1.4: מיגרציות 1-3 בלבד + נתונים.
  const { DatabaseSync } = require('node:sqlite');
  const old = new DatabaseSync(dbFile);
  old.exec(`CREATE TABLE schema_migrations (
    version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)`);
  for (const migration of MIGRATIONS.slice(0, 3)) {
    old.exec(migration.sql);
    old.prepare('INSERT INTO schema_migrations VALUES (?, ?, ?)')
      .run(migration.version, migration.name, new Date().toISOString());
  }
  const seed = JSON.parse(fs.readFileSync(seedFile, 'utf8'));
  const demo = seed.users[0];
  const tenantHash = auth.hashPassword('Tenant123!');
  old.prepare(`INSERT INTO users (id,name,email,role,password_algo,password_salt,password_hash,
    local_password_algo,local_password_salt,local_password_hash,local_password_iterations,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(demo.id, demo.name, demo.email, demo.role, demo.passwordAlgo, demo.passwordSalt,
      demo.passwordHash, demo.localPasswordAlgo, demo.localPasswordSalt,
      demo.localPasswordHash, demo.localPasswordIterations, null);
  old.prepare('INSERT INTO users (id,name,email,role,password_algo,password_salt,password_hash) VALUES (?,?,?,?,?,?,?)')
    .run('user-tenant', 'דייר ותיק', 'tenant14@example.com', 'tenant',
      tenantHash.passwordAlgo, tenantHash.passwordSalt, tenantHash.passwordHash);
  old.prepare('INSERT INTO members (id,name,email,role,status,user_id) VALUES (?,?,?,?,?,?)')
    .run('mem-1', 'בעל הבית', 'owner@homefix.local', 'בעלים', 'פעיל', 'user-demo');
  old.prepare('INSERT INTO members (id,name,email,role,status,user_id) VALUES (?,?,?,?,?,?)')
    .run('mem-2', 'דייר ותיק', 'tenant14@example.com', 'דייר', 'פעיל', 'user-tenant');
  old.prepare('INSERT INTO members (id,name,email,role,status,user_id) VALUES (?,?,?,?,?,?)')
    .run('mem-3', 'מוזמן ותיק', 'invited14@example.com', 'צופה', 'הוזמן', null);
  old.prepare("INSERT INTO devices (id,name,type,brand) VALUES ('dev-old','מכשיר ותיק','מקרר','Bosch')").run();
  old.prepare(`INSERT INTO tasks (id,title,device_id,frequency_days,next_due)
    VALUES ('task-old','מטלה ותיקה','dev-old',30,'2027-01-01')`).run();
  old.prepare(`INSERT INTO incidents (id,title,device_id,date,status,cost)
    VALUES ('inc-old','תקלה ותיקה','dev-old','2026-12-01','פתוח',100)`).run();
  old.prepare("INSERT INTO guides (id,title,kind) VALUES ('guide-old','מדריך ותיק','טיפ')").run();
  old.prepare(`INSERT INTO history (id,date,type,title,device_id,cost)
    VALUES ('hist-old','2026-11-01','תחזוקה','טיפול ותיק','dev-old',0)`).run();
  old.prepare(`INSERT INTO activity_events (id,event_key,kind,severity,title,message,view,entity_id,created_at)
    VALUES ('act-old','incident-new:inc-old','incident-new','medium','תקלה','הודעה','incidents','inc-old',?)`)
    .run(new Date().toISOString());
  old.close();

  const migrated = new Store(dbFile, seedFile);
  try {
    assert.equal(migrated.schemaVersion(), 4);
    assert.equal(migrated.db.households.length, 1);
    const house = migrated.db.households[0];
    assert.equal(house.name, 'בית ההדגמה');
    for (const c of ['devices', 'tasks', 'incidents', 'guides', 'history', 'activityEvents', 'members']) {
      assert.ok(migrated.db[c].length > 0, `${c} נשמר`);
      assert.ok(migrated.db[c].every((item) => item.householdId === house.id), `${c} שויך לבית ברירת המחדל`);
    }
    assert.deepEqual(
      migrated.db.memberships.map((m) => [m.userId, m.role]).sort(),
      [['user-demo', 'owner'], ['user-tenant', 'tenant']],
      'חברויות עם התפקידים מ-1.4'
    );
    const pending = migrated.db.members.find((m) => m.email === 'invited14@example.com');
    assert.equal(pending.status, 'הוזמן', 'הזמנה ממתינה נשמרה');
    assert.equal(migrated.db.users.length, 2);
    assert.equal(migrated.sqlite.prepare('PRAGMA foreign_key_check').all().length, 0);
    // אימייל חבר ייחודי בתוך בית, לא גלובלית: אותו אימייל בבית אחר תקין.
    migrated.db.households.push({ id: 'house-2', name: 'בית שני', createdAt: new Date().toISOString() });
    migrated.insert('members', {
      id: 'mem-other-house', householdId: 'house-2', userId: null,
      name: 'מוזמן ותיק', email: 'invited14@example.com', role: 'דייר', status: 'הוזמן',
    });
    assert.equal(migrated.db.members.filter((m) => m.email === 'invited14@example.com').length, 2);
  } finally {
    migrated.close();
  }

  // אחרי מיגרציה: דייר ותיק נכנס ורואה את הנתונים; מוזמן ותיק נרשם
  // ומצטרף לבתים שהוזמן אליהם בתפקידים שהוזמנו.
  const reopened = new Store(dbFile, seedFile);
  const srv = createServer({ store: reopened, publicDir: path.join(__dirname, '..', 'public') });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  try {
    const localBase = `http://127.0.0.1:${srv.address().port}`;
    const loginRes = await fetch(localBase + '/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'tenant14@example.com', password: 'Tenant123!' }),
    });
    assert.equal(loginRes.status, 200);
    const loginJson = await loginRes.json();
    assert.equal(loginJson.user.role, 'tenant');
    assert.equal(loginJson.households.length, 1);
    const cookie = loginRes.headers.get('set-cookie').split(';')[0];
    const stateRes = await fetch(localBase + '/api/state', { headers: { Cookie: cookie } });
    const stateJson = await stateRes.json();
    assert.ok(stateJson.devices.some((d) => d.id === 'dev-old'), 'נתוני 1.4 נגישים אחרי מיגרציה');

    const regRes = await fetch(localBase + '/api/auth/register', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'מוזמן ותיק', email: 'invited14@example.com', password: 'Password123!' }),
    });
    assert.equal(regRes.status, 201);
    const regJson = await regRes.json();
    assert.deepEqual(regJson.households.map((h) => h.role).sort(), ['tenant', 'viewer']);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
    reopened.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('שמירה אינקרמנטלית: שינוי קטן כותב רק את השורה שהשתנתה', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'homefix-incremental-'));
  const incremental = new Store(path.join(dir, 'homefix.db'), seedFile);
  try {
    // מונה כתיבות ברמת המסד: trigger על כל INSERT/UPDATE/DELETE.
    incremental.sqlite.exec(`
      CREATE TABLE write_log (tbl TEXT, op TEXT);
      CREATE TRIGGER log_devices_i AFTER INSERT ON devices BEGIN INSERT INTO write_log VALUES ('devices','insert'); END;
      CREATE TRIGGER log_devices_u AFTER UPDATE ON devices BEGIN INSERT INTO write_log VALUES ('devices','update'); END;
      CREATE TRIGGER log_devices_d AFTER DELETE ON devices BEGIN INSERT INTO write_log VALUES ('devices','delete'); END;
      CREATE TRIGGER log_tasks_i AFTER INSERT ON tasks BEGIN INSERT INTO write_log VALUES ('tasks','insert'); END;
      CREATE TRIGGER log_tasks_u AFTER UPDATE ON tasks BEGIN INSERT INTO write_log VALUES ('tasks','update'); END;
      CREATE TRIGGER log_users_u AFTER UPDATE ON users BEGIN INSERT INTO write_log VALUES ('users','update'); END;
      CREATE TRIGGER log_guides_d AFTER DELETE ON guides BEGIN INSERT INTO write_log VALUES ('guides','delete'); END;
    `);
    const rowidsBefore = incremental.sqlite
      .prepare('SELECT rowid, id FROM devices ORDER BY id').all()
      .map((r) => [r.id, r.rowid]);

    incremental.update('devices', 'dev-ac', { notes: 'הערה חדשה' });
    assert.deepEqual(incremental.lastSaveStats, { upserts: 1, deletes: 0 });
    assert.deepEqual(
      incremental.sqlite.prepare('SELECT tbl, op FROM write_log').all().map((r) => [r.tbl, r.op]),
      [['devices', 'update']],
      'רק שורת המכשיר שהשתנה נכתבה'
    );
    const rowidsAfter = incremental.sqlite
      .prepare('SELECT rowid, id FROM devices ORDER BY id').all()
      .map((r) => [r.id, r.rowid]);
    assert.deepEqual(rowidsAfter, rowidsBefore, 'rowid של כל השורות נשמר (לא נכתבו מחדש)');

    incremental.sqlite.exec('DELETE FROM write_log');
    incremental.insert('tasks', {
      id: 'task-inc', householdId: 'household-demo', title: 'מטלה חדשה', deviceId: null,
      category: 'כללי', frequencyDays: 30, lastDone: null, nextDue: '2027-01-01',
      priority: 'בינונית', triggerType: 'time', usageThreshold: null, usageUnit: '',
      currentUsage: 0, notes: '',
    });
    assert.deepEqual(incremental.lastSaveStats, { upserts: 1, deletes: 0 });
    assert.deepEqual(
      incremental.sqlite.prepare('SELECT tbl, op FROM write_log').all().map((r) => [r.tbl, r.op]),
      [['tasks', 'insert']]
    );

    incremental.sqlite.exec('DELETE FROM write_log');
    incremental.remove('guides', 'guide-1');
    assert.deepEqual(incremental.lastSaveStats, { upserts: 0, deletes: 1 });
    assert.deepEqual(
      incremental.sqlite.prepare('SELECT tbl, op FROM write_log').all().map((r) => [r.tbl, r.op]),
      [['guides', 'delete']]
    );

    // שמירה בלי שינוי לא כותבת כלום.
    incremental.sqlite.exec('DELETE FROM write_log');
    incremental.save();
    assert.deepEqual(incremental.lastSaveStats, { upserts: 0, deletes: 0 });
    assert.equal(incremental.sqlite.prepare('SELECT COUNT(*) AS n FROM write_log').get().n, 0);

    // בקוד: אין DELETE של טבלה שלמה במסלול שמירה (רק DELETE עם WHERE).
    const storeSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'store.js'), 'utf8');
    for (const line of storeSource.split('\n')) {
      if (line.includes('DELETE FROM')) {
        assert.ok(line.includes('WHERE'), `DELETE בלי WHERE: ${line.trim()}`);
      }
    }
  } finally {
    incremental.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
