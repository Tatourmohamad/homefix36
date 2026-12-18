'use strict';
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
let cookie;

test.before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'homefix-test-'));
  const store = new Store(
    path.join(tmpDir, 'homefix.db'),
    path.join(__dirname, '..', 'data', 'seed.json')
  );
  server = createServer({ store, publicDir: path.join(__dirname, '..', 'public') });
  await new Promise((resolve) => server.listen(0, resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  // ה־API מוגן: נכנסים עם חשבון ההדגמה (owner) ושומרים cookie לכל הבדיקות
  const login = await fetch(base + '/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'owner@homefix.local', password: 'HomeFix123!' }),
  });
  if (login.status !== 200) throw new Error('כניסת הדגמה נכשלה: ' + login.status);
  cookie = login.headers.get('set-cookie').split(';')[0];
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function req(method, urlPath, body) {
  const res = await fetch(base + urlPath, {
    method,
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* CSV/HTML */ }
  return { status: res.status, headers: res.headers, text, json };
}

test('GET /api/health מחזיר ok', async () => {
  const r = await req('GET', '/api/health');
  assert.equal(r.status, 200);
  assert.equal(r.json.status, 'ok');
});

test('GET /api/dashboard מחזיר ציון בריאות, תזכורות וסיכומים מנתוני ה־seed', async () => {
  const r = await req('GET', '/api/dashboard');
  assert.equal(r.status, 200);
  assert.ok(r.json.health.score >= 0 && r.json.health.score <= 100);
  assert.equal(r.json.counts.devices, 6);
  assert.ok(r.json.reminders.length >= 1);
  assert.equal(r.json.costs.totalRepairCost, 350);
});

test('CRUD מלא למכשיר כולל חיפוש וסינון', async () => {
  const created = await req('POST', '/api/devices', {
    name: 'מכונת כביסה',
    type: 'מכונת כביסה',
    brand: 'LG',
    model: 'F4V5',
    location: 'חדר שירות',
    purchaseDate: '2026-01-15',
    warrantyEnd: '2029-01-15',
  });
  assert.equal(created.status, 201);
  assert.equal(created.json.warranty.status, 'active');
  const id = created.json.id;

  const search = await req('GET', '/api/devices?q=' + encodeURIComponent('כביסה'));
  assert.ok(search.json.devices.some((d) => d.id === id));

  const updated = await req('PUT', `/api/devices/${id}`, { location: 'מרפסת שירות' });
  assert.equal(updated.status, 200);
  assert.equal(updated.json.location, 'מרפסת שירות');
  assert.equal(updated.json.name, 'מכונת כביסה');

  const removed = await req('DELETE', `/api/devices/${id}`);
  assert.equal(removed.status, 200);
  const missing = await req('GET', `/api/devices/${id}`);
  assert.equal(missing.status, 404);
});

test('ולידציה בצד שרת מחזירה 400 עם פירוט שדות', async () => {
  const r = await req('POST', '/api/devices', { type: 'מזגן' });
  assert.equal(r.status, 400);
  assert.ok(r.json.error.details.some((d) => d.field === 'name'));

  const badTask = await req('POST', '/api/tasks', { title: 'מטלה', frequencyDays: -3, nextDue: '2027-01-01' });
  assert.equal(badTask.status, 400);
});

test('סימון מטלה כבוצעה מקדם מועד ומוסיף להיסטוריה', async () => {
  const tasks = await req('GET', '/api/tasks');
  const overdue = tasks.json.tasks.find((t) => t.statusInfo.status === 'overdue');
  assert.ok(overdue, 'ב־seed אמורה להיות מטלה באיחור');

  const done = await req('POST', `/api/tasks/${overdue.id}/complete`, {});
  assert.equal(done.status, 200);
  assert.equal(done.json.statusInfo.status, 'ok');
  assert.ok(done.json.nextDue > done.json.lastDone);

  const history = await req('GET', '/api/history');
  assert.ok(history.json.history.some((h) => h.title === overdue.title && h.notes === 'סומן כבוצע'));
});

test('עדכון שימוש במטלה מבוססת שימוש ויצירת תזכורת', async () => {
  const tasks = await req('GET', '/api/tasks');
  const usageTask = tasks.json.tasks.find((t) => t.triggerType === 'usage');
  assert.ok(usageTask);
  const updated = await req('POST', `/api/tasks/${usageTask.id}/usage`, { amount: 5 });
  assert.equal(updated.status, 200);
  assert.equal(updated.json.currentUsage, usageTask.currentUsage + 5);
  assert.equal(updated.json.statusInfo.status, 'overdue');

  const bad = await req('POST', `/api/tasks/${usageTask.id}/usage`, { amount: -1 });
  assert.equal(bad.status, 400);
});

test('יצירת תקלה, מדריך וחבר בית + מניעת אימייל כפול', async () => {
  const incident = await req('POST', '/api/incidents', {
    title: 'בדיקת תקלה',
    date: '2026-12-10',
    status: 'פתוח',
    cost: 200,
    technicianName: 'טכנאי בדיקה',
    technicianPhone: '050-9999999',
  });
  assert.equal(incident.status, 201);

  const guide = await req('POST', '/api/guides', {
    title: 'מדריך בדיקה',
    deviceType: 'מזגן',
    kind: 'PDF',
    url: 'https://example.com/manual.pdf',
    tips: 'טיפ',
  });
  assert.equal(guide.status, 201);

  const member = await req('POST', '/api/members', { name: 'שותף', email: 'partner@example.com', role: 'דייר' });
  assert.equal(member.status, 201);
  assert.equal(member.json.status, 'הוזמן');

  const duplicate = await req('POST', '/api/members', { name: 'אחר', email: 'partner@example.com' });
  assert.equal(duplicate.status, 409);
});

test('ייצוא דוח CSV ו־HTML', async () => {
  const csv = await req('GET', '/api/export/report.csv');
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get('content-type'), /text\/csv/);
  // בדיקת BOM ברמת הבייטים (fetch().text() מסיר אותו בפענוח)
  const raw = Buffer.from(await (await fetch(base + '/api/export/report.csv', { headers: { Cookie: cookie } })).arrayBuffer());
  assert.deepEqual([...raw.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  assert.ok(csv.text.includes('היסטוריית טיפולים'));
  assert.ok(csv.text.includes('מזגן סלון'));

  const html = await req('GET', '/api/export/report.html');
  assert.equal(html.status, 200);
  assert.ok(html.text.includes('dir="rtl"'));
  assert.ok(html.text.includes('ציון בריאות הבית'));
});

test('נתיב לא קיים מחזיר 404 ו־JSON פגום מחזיר 400', async () => {
  const notFound = await req('GET', '/api/nope');
  assert.equal(notFound.status, 404);

  const res = await fetch(base + '/api/devices', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: '{not json',
  });
  assert.equal(res.status, 400);
});

test('ה־Frontend מוגש מהשורש', async () => {
  const res = await fetch(base + '/');
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.ok(html.includes('HomeFix'));
  assert.ok(html.includes('dir="rtl"'));
});
