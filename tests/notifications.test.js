'use strict';
/* בדיקות מערכת עדכונים והתראות: יצירה, כפילויות, קריאה אישית, העדפות, הרשאות */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Store } = require('../src/store');
const { createServer } = require('../src/app');
const notifications = require('../src/notifications');

let server;
let base;
let tmpDir;
let store;
let ownerCookie;

test.before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'homefix-notif-test-'));
  store = new Store(
    path.join(tmpDir, 'homefix.db'),
    path.join(__dirname, '..', 'data', 'seed.json')
  );
  server = createServer({ store, publicDir: path.join(__dirname, '..', 'public') });
  await new Promise((resolve) => server.listen(0, resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  const login = await req('POST', '/api/auth/login', {
    email: 'owner@homefix.local', password: 'HomeFix123!',
  });
  assert.equal(login.status, 200);
  ownerCookie = login.cookie;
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
  try { json = JSON.parse(text); } catch { /* לא JSON */ }
  const setCookie = res.headers.get('set-cookie');
  return { status: res.status, json, cookie: setCookie ? setCookie.split(';')[0] : null };
}

test('יחידה: כל סוגי ההתראות הנגזרות נוצרים עם מפתח יציב', () => {
  const db = {
    devices: [
      { id: 'd1', name: 'דוד', warrantyEnd: '2026-12-25' },
      { id: 'd2', name: 'מקרר', warrantyEnd: '2026-11-01' },
    ],
    tasks: [
      { id: 't1', title: 'באיחור', deviceId: 'd1', nextDue: '2026-12-10', triggerType: 'time' },
      { id: 't2', title: 'קרובה', deviceId: null, nextDue: '2026-12-20', triggerType: 'time' },
      { id: 't3', title: 'שימוש מלא', deviceId: null, nextDue: '2027-02-01', triggerType: 'usage', usageThreshold: 30, currentUsage: 30, usageUnit: 'הפעלות', lastDone: '2026-11-01' },
      { id: 't4', title: 'שימוש קרוב', deviceId: null, nextDue: '2027-02-01', triggerType: 'usage', usageThreshold: 30, currentUsage: 27, usageUnit: 'הפעלות', lastDone: '2026-11-01' },
      { id: 't5', title: 'רחוקה', deviceId: null, nextDue: '2027-06-01', triggerType: 'time' },
    ],
    incidents: [
      { id: 'i1', title: 'ישנה', date: '2026-12-01', status: 'פתוח' },
      { id: 'i2', title: 'חדשה', date: '2026-12-17', status: 'פתוח' },
      { id: 'i3', title: 'סגורה ישנה', date: '2026-11-01', status: 'טופל' },
    ],
    activityEvents: [], notificationReads: [], notificationPreferences: [],
  };
  const user = { id: 'u1', role: 'owner' };
  const { notifications: list, unreadCount } =
    notifications.listNotifications(db, user, '2026-12-18');
  const kinds = list.map((n) => n.kind).sort();
  assert.deepEqual(kinds, [
    'incident-stale', 'task-due-soon', 'task-overdue', 'task-usage',
    'task-usage-soon', 'warranty-expired', 'warranty-expiring',
  ]);
  assert.equal(unreadCount, 7);
  assert.equal(new Set(list.map((n) => n.id)).size, list.length, 'אין כפילויות');
  // חלון צר מסנן התראות מתקרבות אבל לא איחורים
  notifications.savePreferences(db, 'u1', { enabled: true, taskWindowDays: 0, warrantyWindowDays: 0 });
  const narrow = notifications.listNotifications(db, user, '2026-12-18').notifications;
  assert.ok(!narrow.some((n) => n.kind === 'task-due-soon'));
  assert.ok(!narrow.some((n) => n.kind === 'warranty-expiring'));
  assert.ok(narrow.some((n) => n.kind === 'task-overdue'));
  assert.ok(narrow.some((n) => n.kind === 'warranty-expired'));
});

test('API: רשימת התראות מה-seed, סימון נקרא אישי לכל משתמש', async () => {
  const list = await req('GET', '/api/notifications', undefined, ownerCookie);
  assert.equal(list.status, 200);
  assert.ok(list.json.unreadCount > 0);
  const kinds = new Set(list.json.notifications.map((n) => n.kind));
  assert.ok(kinds.has('task-overdue'));
  assert.ok(kinds.has('task-due-soon'));
  assert.ok(kinds.has('warranty-expiring'));
  assert.ok(kinds.has('warranty-expired'));
  assert.ok(kinds.has('incident-stale'));
  assert.equal(
    new Set(list.json.notifications.map((n) => n.id)).size,
    list.json.notifications.length, 'אין כפילויות ברשימה');

  // משתמש שני (viewer מוזמן לבית ההדגמה) רואה אותן התראות כלא-נקראו
  // גם אחרי שהבעלים סימן. בלי הזמנה הוא היה מקבל בית משלו בלי ההתראות האלה.
  const invite = await req('POST', '/api/members', {
    name: 'צופה', email: 'viewer-notif@example.com', role: 'צופה',
  }, ownerCookie);
  assert.equal(invite.status, 201);
  const reg = await req('POST', '/api/auth/register', {
    name: 'צופה', email: 'viewer-notif@example.com', password: 'password123',
  });
  assert.equal(reg.status, 201);
  assert.equal(reg.json.user.role, 'viewer');
  const first = list.json.notifications[0];
  // ההרשמה עצמה יוצרת אירוע "חבר בית חדש", לכן מודדים מחדש לפני הסימון
  const beforeMark = await req('GET', '/api/notifications', undefined, ownerCookie);
  const marked = await req('POST',
    `/api/notifications/${encodeURIComponent(first.id)}/read`, {}, ownerCookie);
  assert.equal(marked.status, 200);
  assert.equal(marked.json.unreadCount, beforeMark.json.unreadCount - 1);

  const viewerList = await req('GET', '/api/notifications', undefined, reg.cookie);
  assert.equal(viewerList.status, 200);
  assert.equal(viewerList.json.notifications.find((n) => n.id === first.id).read, false,
    'מצב הקריאה אישי לכל משתמש');
  // viewer יכול לסמן התראות שלו, אבל לא לשנות נתוני בית
  const viewerMark = await req('POST',
    `/api/notifications/${encodeURIComponent(first.id)}/read`, {}, reg.cookie);
  assert.equal(viewerMark.status, 200);
  const write = await req('POST', '/api/devices', { name: 'x', type: 'אחר' }, reg.cookie);
  assert.equal(write.status, 403);
  // בלי כניסה אין התראות
  assert.equal((await req('GET', '/api/notifications')).status, 401);
});

test('API: סמן הכול כנקרא, התראה לא קיימת 404', async () => {
  const missing = await req('POST', '/api/notifications/nope%3A123/read', {}, ownerCookie);
  assert.equal(missing.status, 404);
  const all = await req('POST', '/api/notifications/read-all', {}, ownerCookie);
  assert.equal(all.status, 200);
  assert.equal(all.json.unreadCount, 0);
  const after = await req('GET', '/api/notifications', undefined, ownerCookie);
  assert.equal(after.json.unreadCount, 0);
  assert.ok(after.json.notifications.every((n) => n.read));
});

test('API: העדפות התראה – כיבוי, חלונות ימים וולידציה', async () => {
  const prefs = await req('GET', '/api/notifications/preferences', undefined, ownerCookie);
  assert.deepEqual(prefs.json.preferences, { enabled: true, taskWindowDays: 7, warrantyWindowDays: 30 });

  const bad = await req('PUT', '/api/notifications/preferences',
    { taskWindowDays: 999 }, ownerCookie);
  assert.equal(bad.status, 400);

  const off = await req('PUT', '/api/notifications/preferences',
    { enabled: false }, ownerCookie);
  assert.equal(off.status, 200);
  assert.equal(off.json.preferences.enabled, false);
  const empty = await req('GET', '/api/notifications', undefined, ownerCookie);
  assert.deepEqual(empty.json.notifications, []);
  assert.equal(empty.json.unreadCount, 0);

  const narrow = await req('PUT', '/api/notifications/preferences',
    { enabled: true, taskWindowDays: 0, warrantyWindowDays: 0 }, ownerCookie);
  assert.equal(narrow.status, 200);
  const list = await req('GET', '/api/notifications', undefined, ownerCookie);
  assert.ok(!list.json.notifications.some((n) => n.kind === 'warranty-expiring'));
  assert.ok(list.json.notifications.some((n) => n.kind === 'task-overdue'));

  // החזרה לברירת המחדל לשאר הבדיקות
  await req('PUT', '/api/notifications/preferences',
    { enabled: true, taskWindowDays: 7, warrantyWindowDays: 30 }, ownerCookie);
});

test('API: אירועי פעילות – תקלה חדשה, טיפול שהושלם, חבר בית ושינוי תפקיד', async () => {
  const incident = await req('POST', '/api/incidents', {
    title: 'דליפה חדשה', date: new Date().toISOString().slice(0, 10), status: 'פתוח',
  }, ownerCookie);
  assert.equal(incident.status, 201);

  const tasks = await req('GET', '/api/tasks', undefined, ownerCookie);
  const task = tasks.json.tasks[0];
  assert.equal((await req('POST', `/api/tasks/${task.id}/complete`, {}, ownerCookie)).status, 200);
  // סימון נוסף באותו יום לא יוצר התראה כפולה
  assert.equal((await req('POST', `/api/tasks/${task.id}/complete`, {}, ownerCookie)).status, 200);

  const member = await req('POST', '/api/members', {
    name: 'שכן', email: 'neighbor@example.com', role: 'צופה', status: 'הוזמן',
  }, ownerCookie);
  assert.equal(member.status, 201);
  const promoted = await req('PUT', `/api/members/${member.json.id}`,
    { role: 'דייר' }, ownerCookie);
  assert.equal(promoted.status, 200);

  const list = await req('GET', '/api/notifications', undefined, ownerCookie);
  const kinds = list.json.notifications.map((n) => n.kind);
  assert.ok(kinds.includes('incident-new'));
  assert.ok(kinds.includes('member'));
  const completions = list.json.notifications.filter(
    (n) => n.kind === 'task-completed' && n.entityId === task.id);
  assert.equal(completions.length, 1, 'אין כפילות לאירוע השלמה באותו יום');
  assert.ok(list.json.notifications.some((n) => n.title === 'שינוי תפקיד חבר בית'));
});

test('סכמה: מיגרציה 4 יוצרת טבלאות בתים והתראות ומצב קריאה נשמר במסד', async () => {
  assert.equal(store.schemaVersion(), 4);
  const tables = store.sqlite.prepare(
    "SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
  for (const t of ['households', 'memberships', 'activity_events', 'notification_preferences', 'notification_reads']) {
    assert.ok(tables.includes(t), `טבלה ${t} קיימת`);
  }
  const reads = store.sqlite.prepare('SELECT COUNT(*) AS n FROM notification_reads').get();
  assert.ok(reads.n > 0, 'סימוני קריאה נשמרו במסד');
});
