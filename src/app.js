'use strict';
/**
 * HomeFix – שרת HTTP ו־REST API (Node.js מובנה בלבד, ללא תלויות חיצוניות).
 * מגיש את ה־Frontend הסטטי מתיקיית public/ ומטפל בקריאות /api/*.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const logic = require('./logic');
const validation = require('./validation');
const auth = require('./auth');
const notifications = require('./notifications');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

const COLLECTION_CONFIG = {
  devices: { validate: (input) => validation.validateDevice(input) },
  tasks: { validate: (input, store) => validation.validateTask(input, store.list('devices').map((d) => d.id)) },
  incidents: { validate: (input, store) => validation.validateIncident(input, store.list('devices').map((d) => d.id)) },
  guides: { validate: (input) => validation.validateGuide(input) },
  members: { validate: (input) => validation.validateMember(input) },
};

function today() {
  return logic.toISODate(new Date());
}

function sendJson(res, status, body, extraHeaders) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...(extraHeaders || {}) });
  res.end(payload);
}

/* מאחורי reverse proxy של ענן (Render/Railway) ה-HTTPS מסתיים בפרוקסי,
   ורק אם HOMEFIX_TRUST_PROXY מופעל סומכים על X-Forwarded-Proto. */
function trustProxyEnabled(options) {
  if (options && typeof options.trustProxy === 'boolean') return options.trustProxy;
  return /^(1|true|yes)$/i.test(process.env.HOMEFIX_TRUST_PROXY || '');
}

function isSecureRequest(req, options) {
  if (req.socket && req.socket.encrypted) return true;
  return trustProxyEnabled(options) && req.headers['x-forwarded-proto'] === 'https';
}

/* CORS ללקוחות API ממקור אחר (אפליקציית האנדרואיד רצה מ-file:// ולכן
   שולחת Origin: null). ברירת מחדל מאשרת רק את 'null' של האפליקציה;
   אפשר להגדיר רשימה מפורשת ב-HOMEFIX_CORS_ORIGINS (מופרד בפסיקים),
   למשל "https://example.com,null". לא משתמשים ב-* ולא שולחים
   Access-Control-Allow-Credentials, כי האימות הוא Bearer token. */
function corsOrigins(options) {
  if (options && Array.isArray(options.corsOrigins)) return options.corsOrigins;
  const raw = process.env.HOMEFIX_CORS_ORIGINS;
  if (raw === undefined) return ['null'];
  return raw.split(',').map((o) => o.trim()).filter(Boolean);
}

function applyCors(req, res, options) {
  const origin = req.headers.origin;
  if (!origin || !corsOrigins(options).includes(origin)) return false;
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('Access-Control-Max-Age', '86400');
  return true;
}

/* הגבלת ניסיונות כניסה כושלים: עד 5 כשלונות ב־15 דקות לכל אימייל+IP. */
const LOGIN_MAX_FAILURES = 5;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const loginFailures = new Map();

function loginRateLimited(key, now = Date.now()) {
  const entry = loginFailures.get(key);
  if (!entry) return false;
  if (now - entry.firstAt > LOGIN_WINDOW_MS) {
    loginFailures.delete(key);
    return false;
  }
  return entry.count >= LOGIN_MAX_FAILURES;
}

function recordLoginFailure(key, now = Date.now()) {
  const entry = loginFailures.get(key);
  if (!entry || now - entry.firstAt > LOGIN_WINDOW_MS) {
    loginFailures.set(key, { count: 1, firstAt: now });
  } else {
    entry.count += 1;
  }
}

function sendError(res, status, message, details) {
  sendJson(res, status, { error: { status, message, details: details || [] } });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1024 * 1024) {
        reject(Object.assign(new Error('גוף הבקשה גדול מדי'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error('גוף הבקשה אינו JSON תקין'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function escapeHtml(s) {
  return String(s ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function csvCell(v) {
  const s = String(v ?? '');
  return /[",\n]/.test(s) ? '"' + s.replaceAll('"', '""') + '"' : s;
}

function buildCsvReport(store) {
  const db = store.db;
  const deviceName = (id) => (db.devices.find((d) => d.id === id) || {}).name || '';
  const lines = [];
  lines.push('דוח היסטוריית טיפולים ותיקונים – HomeFix');
  lines.push('תאריך הפקה,' + today());
  lines.push('');
  lines.push('מכשירים');
  lines.push(['שם', 'סוג', 'יצרן', 'דגם', 'מיקום', 'תאריך רכישה', 'סיום אחריות'].map(csvCell).join(','));
  for (const d of db.devices) {
    lines.push([d.name, d.type, d.brand, d.model, d.location, d.purchaseDate, d.warrantyEnd].map(csvCell).join(','));
  }
  lines.push('');
  lines.push('היסטוריית טיפולים ותיקונים');
  lines.push(['תאריך', 'סוג', 'כותרת', 'מכשיר', 'עלות (₪)', 'הערות'].map(csvCell).join(','));
  const history = [...db.history].sort((a, b) => String(a.date).localeCompare(String(b.date)));
  for (const h of history) {
    lines.push([h.date, h.type, h.title, deviceName(h.deviceId), h.cost, h.notes].map(csvCell).join(','));
  }
  lines.push('');
  lines.push('תקלות ותיקונים');
  lines.push(['תאריך', 'כותרת', 'מכשיר', 'סטטוס', 'עלות (₪)', 'איש מקצוע', 'טלפון', 'תיאור', 'פתרון'].map(csvCell).join(','));
  for (const i of db.incidents) {
    lines.push(
      [i.date, i.title, deviceName(i.deviceId), i.status, i.cost, i.technicianName, i.technicianPhone, i.description, i.resolution]
        .map(csvCell)
        .join(',')
    );
  }
  lines.push('');
  lines.push('מטלות תחזוקה מונעת');
  lines.push(['מטלה', 'מכשיר', 'תדירות (ימים)', 'בוצע לאחרונה', 'מועד הבא', 'עדיפות'].map(csvCell).join(','));
  for (const t of db.tasks) {
    lines.push([t.title, deviceName(t.deviceId), t.frequencyDays, t.lastDone, t.nextDue, t.priority].map(csvCell).join(','));
  }
  // BOM כדי ש־Excel יציג עברית כראוי
  return '\uFEFF' + lines.join('\r\n');
}

function buildHtmlReport(store) {
  const db = store.db;
  const t = today();
  const health = logic.healthScore(db, t);
  const costs = logic.costSummary(db);
  const deviceName = (id) => escapeHtml((db.devices.find((d) => d.id === id) || {}).name || '—');
  const rows = (items, cells) =>
    items.map((item) => '<tr>' + cells(item).map((c) => `<td>${escapeHtml(c ?? '—')}</td>`).join('') + '</tr>').join('');
  return `<!DOCTYPE html>
<html lang="he" dir="rtl">
<head><meta charset="utf-8"><title>דוח HomeFix</title>
<style>
body{font-family:system-ui,Arial,sans-serif;margin:32px;color:#1c2430}
h1{margin-bottom:4px} h2{margin-top:28px;border-bottom:2px solid #0e7c86;padding-bottom:4px}
table{border-collapse:collapse;width:100%;margin-top:8px}
th,td{border:1px solid #ccd3dc;padding:6px 10px;text-align:right;font-size:14px}
th{background:#eef4f5}
.meta{color:#5a6572}
@media print{button{display:none}}
</style></head>
<body>
<h1>דוח היסטוריית טיפולים ותיקונים – HomeFix</h1>
<p class="meta">הופק בתאריך ${t} · ציון בריאות הבית: ${health.score}/100 (${health.label}) · סך עלויות תיקונים: ₪${costs.totalRepairCost}</p>
<button onclick="window.print()">הדפסה / שמירה כ־PDF</button>
<h2>מכשירים</h2>
<table><tr><th>שם</th><th>סוג</th><th>דגם</th><th>מיקום</th><th>רכישה</th><th>סיום אחריות</th></tr>
${rows(db.devices, (d) => [d.name, d.type, `${d.brand} ${d.model}`.trim(), d.location, d.purchaseDate, d.warrantyEnd])}
</table>
<h2>היסטוריית טיפולים</h2>
<table><tr><th>תאריך</th><th>סוג</th><th>כותרת</th><th>מכשיר</th><th>עלות (₪)</th><th>הערות</th></tr>
${[...db.history].sort((a, b) => String(a.date).localeCompare(String(b.date))).map((h) => `<tr><td>${escapeHtml(h.date)}</td><td>${escapeHtml(h.type)}</td><td>${escapeHtml(h.title)}</td><td>${deviceName(h.deviceId)}</td><td>${escapeHtml(h.cost)}</td><td>${escapeHtml(h.notes)}</td></tr>`).join('')}
</table>
<h2>תקלות ותיקונים</h2>
<table><tr><th>תאריך</th><th>כותרת</th><th>מכשיר</th><th>סטטוס</th><th>עלות (₪)</th><th>איש מקצוע</th></tr>
${db.incidents.map((i) => `<tr><td>${escapeHtml(i.date)}</td><td>${escapeHtml(i.title)}</td><td>${deviceName(i.deviceId)}</td><td>${escapeHtml(i.status)}</td><td>${escapeHtml(i.cost)}</td><td>${escapeHtml(i.technicianName)}</td></tr>`).join('')}
</table>
</body></html>`;
}

function dashboard(store) {
  const db = store.db;
  const t = today();
  const health = logic.healthScore(db, t);
  const reminders = logic.buildReminders(db, t);
  const costs = logic.costSummary(db);
  const upcoming = db.tasks
    .map((task) => ({ ...task, statusInfo: logic.taskStatus(task, t) }))
    .sort((a, b) => String(a.nextDue).localeCompare(String(b.nextDue)))
    .slice(0, 5);
  return {
    date: t,
    health,
    reminders,
    counts: {
      devices: db.devices.length,
      tasks: db.tasks.length,
      openIncidents: costs.openIncidents,
      members: db.members.length,
      guides: db.guides.length,
    },
    costs,
    upcomingTasks: upcoming,
    expiringWarranties: db.devices
      .map((d) => ({ ...d, warranty: logic.warrantyStatus(d, t) }))
      .filter((d) => d.warranty.status === 'expiring' || d.warranty.status === 'expired'),
  };
}

function enrich(collection, item, t) {
  if (collection === 'devices') return { ...item, warranty: logic.warrantyStatus(item, t) };
  if (collection === 'tasks') return { ...item, statusInfo: logic.taskStatus(item, t) };
  return item;
}


async function handleAuth(req, res, store, parts, options) {
  const db = store.db;
  const secure = isSecureRequest(req, options);
  const action = parts[2];

  if (action === 'register' && req.method === 'POST') {
    const body = await readBody(req);
    const name = typeof body.name === 'string' ? body.name.trim().slice(0, 200) : '';
    const email = auth.normalizeEmail(body.email);
    const password = typeof body.password === 'string' ? body.password : '';
    const errors = [];
    if (!name) errors.push({ field: 'name', message: 'השדה "שם" הוא חובה' });
    if (!auth.isValidEmail(email)) errors.push({ field: 'email', message: 'כתובת האימייל אינה תקינה' });
    if (password.length < 8) {
      errors.push({ field: 'password', message: 'הסיסמה חייבת להכיל לפחות 8 תווים' });
    }
    if (errors.length) return sendError(res, 400, 'הנתונים אינם תקינים', errors);
    if (db.users.some((u) => u.email === email)) {
      return sendError(res, 409, 'משתמש עם אימייל זה כבר קיים', [
        { field: 'email', message: 'משתמש עם אימייל זה כבר קיים' },
      ]);
    }
    const user = {
      id: crypto.randomUUID(),
      name,
      email,
      role: auth.roleForRegistration(db, email),
      ...auth.hashPassword(password),
      createdAt: new Date().toISOString(),
    };
    const token = store.transaction(() => {
      db.users.push(user);
      auth.syncMemberForUser(db, user);
      notifications.recordActivity(db, {
        eventKey: `member-joined:${user.id}`, kind: 'member', severity: 'low',
        title: 'חבר בית חדש הצטרף',
        message: `${user.name} נרשם למערכת בתפקיד ${auth.publicUser(user).roleLabel}`,
        view: 'members', entityId: user.id,
      });
      return auth.createSession(db, user.id);
    });
    return sendJson(res, 201, { user: auth.publicUser(user), token }, {
      'Set-Cookie': auth.sessionCookie(token, { secure }),
    });
  }

  if (action === 'login' && req.method === 'POST') {
    const body = await readBody(req);
    const email = auth.normalizeEmail(body.email);
    const key = `${req.socket.remoteAddress || ''}|${email}`;
    if (loginRateLimited(key)) {
      return sendError(res, 429, 'יותר מדי ניסיונות כניסה כושלים. נסו שוב בעוד כמה דקות');
    }
    const user = db.users.find((u) => u.email === email) || null;
    // הודעה גנרית: לא מסגירים אם האימייל קיים או שהסיסמה שגויה.
    if (!auth.verifyPassword(body.password, user)) {
      recordLoginFailure(key);
      return sendError(res, 401, 'אימייל או סיסמה שגויים');
    }
    loginFailures.delete(key);
    const token = auth.createSession(db, user.id);
    store.save();
    // token בגוף התשובה ללקוחות API (אנדרואיד); הדפדפן משתמש ב-cookie.
    return sendJson(res, 200, { user: auth.publicUser(user), token }, {
      'Set-Cookie': auth.sessionCookie(token, { secure }),
    });
  }

  if (action === 'me' && req.method === 'GET') {
    const user = auth.userFromRequest(db, req);
    if (!user) return sendError(res, 401, 'יש להתחבר כדי להמשיך');
    return sendJson(res, 200, { user: auth.publicUser(user) });
  }

  if (action === 'logout' && req.method === 'POST') {
    const user = auth.userFromRequest(db, req);
    if (!user) return sendError(res, 401, 'יש להתחבר כדי להמשיך');
    auth.destroySession(db, req);
    store.save();
    return sendJson(res, 200, { ok: true }, {
      'Set-Cookie': auth.clearSessionCookie({ secure }),
    });
  }

  return sendError(res, 404, 'הנתיב לא נמצא');
}

/** התפקיד המינימלי הנדרש לבקשה, לפי מודל ההרשאות. */
function requiredRole(req, parts) {
  if (parts[1] === 'notifications') return 'viewer'; // התראות אישיות: כל משתמש מחובר
  if (parts[1] === 'export') return 'tenant'; // ייצוא דוח: דייר ומעלה
  if (req.method === 'GET') return 'viewer'; // קריאה: כל משתמש מחובר
  if (parts[1] === 'members' || parts[1] === 'seed') return 'owner';
  return 'tenant'; // כתיבה למכשירים/מטלות/תקלות/מדריכים
}

async function handleApi(req, res, store, url, options) {
  const parts = url.pathname.split('/').filter(Boolean); // ['api', ...]
  const t = today();

  if (parts[1] === 'health' && req.method === 'GET') {
    return sendJson(res, 200, { status: 'ok', app: 'HomeFix', date: t });
  }
  if (parts[1] === 'auth') {
    return handleAuth(req, res, store, parts, options);
  }
  // כל שאר ה־API מוגן: בלי session תקין 401, בלי הרשאה מספקת 403.
  const currentUser = auth.userFromRequest(store.db, req);
  if (!currentUser) return sendError(res, 401, 'יש להתחבר כדי להמשיך');
  if (!auth.hasRole(currentUser, requiredRole(req, parts))) {
    return sendError(res, 403, 'אין לך הרשאה לבצע פעולה זו');
  }
  if (parts[1] === 'dashboard' && req.method === 'GET') {
    return sendJson(res, 200, dashboard(store));
  }
  if (parts[1] === 'reminders' && req.method === 'GET') {
    return sendJson(res, 200, { reminders: logic.buildReminders(store.db, t) });
  }
  if (parts[1] === 'notifications') {
    if (!parts[2] && req.method === 'GET') {
      return sendJson(res, 200, notifications.listNotifications(store.db, currentUser, t));
    }
    if (parts[2] === 'preferences' && req.method === 'GET') {
      return sendJson(res, 200, { preferences: notifications.preferencesFor(store.db, currentUser.id) });
    }
    if (parts[2] === 'preferences' && req.method === 'PUT') {
      const body = await readBody(req);
      const current = notifications.preferencesFor(store.db, currentUser.id);
      const { value, errors } = notifications.validatePreferences(body, current);
      if (errors.length) return sendError(res, 400, 'הנתונים אינם תקינים', errors);
      const saved = store.transaction(() =>
        notifications.savePreferences(store.db, currentUser.id, value));
      return sendJson(res, 200, { preferences: saved });
    }
    if (parts[2] === 'read-all' && req.method === 'POST') {
      const count = store.transaction(() =>
        notifications.markAllRead(store.db, currentUser, t));
      return sendJson(res, 200, { ok: true, marked: count, unreadCount: 0 });
    }
    if (parts[2] && parts[3] === 'read' && req.method === 'POST') {
      const eventKey = decodeURIComponent(parts[2]);
      const known = notifications
        .listNotifications(store.db, currentUser, t, { includeDisabled: true })
        .notifications.some((n) => n.id === eventKey);
      if (!known) return sendError(res, 404, 'ההתראה לא נמצאה');
      store.transaction(() => notifications.markRead(store.db, currentUser.id, eventKey));
      const after = notifications.listNotifications(store.db, currentUser, t);
      return sendJson(res, 200, { ok: true, unreadCount: after.unreadCount });
    }
    return sendError(res, 404, 'הנתיב לא נמצא');
  }
  if (parts[1] === 'export' && parts[2] === 'report.csv' && req.method === 'GET') {
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="homefix-report.csv"',
    });
    return res.end(buildCsvReport(store));
  }
  if (parts[1] === 'export' && parts[2] === 'report.html' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(buildHtmlReport(store));
  }
  if (parts[1] === 'history' && req.method === 'GET') {
    const history = [...store.list('history')].sort((a, b) => String(b.date).localeCompare(String(a.date)));
    return sendJson(res, 200, { history });
  }
  if (parts[1] === 'seed' && parts[2] === 'reset' && req.method === 'POST') {
    store.seed();
    return sendJson(res, 200, { ok: true, message: 'הנתונים אופסו לנתוני הדוגמה' });
  }

  const collection = parts[1];
  const config = COLLECTION_CONFIG[collection];
  if (!config) return sendError(res, 404, 'הנתיב לא נמצא');

  // פעולות מיוחדות על מטלות
  if (collection === 'tasks' && parts[2] && parts[3] === 'complete' && req.method === 'POST') {
    const task = store.get('tasks', parts[2]);
    if (!task) return sendError(res, 404, 'המטלה לא נמצאה');
    const updated = store.transaction(() => {
      const done = store.update('tasks', task.id, logic.completeTask(task, t));
      store.insert('history', {
        id: crypto.randomUUID(),
        date: t,
        type: 'תחזוקה',
        title: task.title,
        deviceId: task.deviceId,
        cost: 0,
        notes: 'סומן כבוצע',
      });
      notifications.recordActivity(store.db, {
        eventKey: `task-completed:${task.id}:${t}`, kind: 'task-completed', severity: 'low',
        title: 'טיפול הושלם',
        message: `${currentUser.name} סימן כבוצע: ${task.title}`,
        view: 'tasks', entityId: task.id,
      });
      return done;
    });
    return sendJson(res, 200, enrich('tasks', updated, t));
  }
  if (collection === 'tasks' && parts[2] && parts[3] === 'usage' && req.method === 'POST') {
    const task = store.get('tasks', parts[2]);
    if (!task) return sendError(res, 404, 'המטלה לא נמצאה');
    const body = await readBody(req);
    const amount = Number(body.amount ?? 1);
    if (!Number.isFinite(amount) || amount <= 0) {
      return sendError(res, 400, 'כמות השימוש חייבת להיות מספר חיובי', [
        { field: 'amount', message: 'כמות השימוש חייבת להיות מספר חיובי' },
      ]);
    }
    const updated = store.update('tasks', task.id, { currentUsage: (task.currentUsage || 0) + amount });
    return sendJson(res, 200, enrich('tasks', updated, t));
  }

  if (!parts[2]) {
    if (req.method === 'GET') {
      let items = store.list(collection);
      const query = Object.fromEntries(url.searchParams.entries());
      if (collection === 'devices') items = logic.filterDevices(items, query, t);
      if (collection === 'incidents') {
        if (query.status) items = items.filter((i) => i.status === query.status);
        if (query.q) {
          const q = query.q.toLowerCase();
          items = items.filter((i) => (i.title + ' ' + i.description).toLowerCase().includes(q));
        }
      }
      if (collection === 'guides' && query.q) {
        const q = query.q.toLowerCase();
        items = items.filter((g) =>
          [g.title, g.deviceType, g.model, g.tips].join(' ').toLowerCase().includes(q)
        );
      }
      if (collection === 'tasks' && query.status) {
        items = items.filter((task) => logic.taskStatus(task, t).status === query.status);
      }
      return sendJson(res, 200, { [collection]: items.map((i) => enrich(collection, i, t)) });
    }
    if (req.method === 'POST') {
      const body = await readBody(req);
      const { value, errors } = config.validate(body, store);
      if (errors.length) return sendError(res, 400, 'הנתונים אינם תקינים', errors);
      if (collection === 'members') {
        const duplicate = store.list('members').some((m) => m.email === value.email);
        if (duplicate) {
          return sendError(res, 409, 'חבר בית עם אימייל זה כבר קיים', [
            { field: 'email', message: 'חבר בית עם אימייל זה כבר קיים' },
          ]);
        }
      }
      const item = store.transaction(() => {
        const created = store.insert(collection, { id: crypto.randomUUID(), ...value });
        if (collection === 'members') {
          // הזמנה/שדרוג של משתמש שכבר רשום מעדכנת מיד את תפקידו.
          auth.syncUserForMember(store.db, created);
          notifications.recordActivity(store.db, {
            eventKey: `member-invited:${created.id}`, kind: 'member', severity: 'low',
            title: 'חבר בית חדש',
            message: `${created.name} נוסף לבית בתפקיד ${created.role}`,
            view: 'members', entityId: created.id,
          });
        }
        if (collection === 'incidents') {
          notifications.recordActivity(store.db, {
            eventKey: `incident-new:${created.id}`, kind: 'incident-new', severity: 'medium',
            title: 'תקלה חדשה דווחה',
            message: `${currentUser.name} דיווח: ${created.title}`,
            view: 'incidents', entityId: created.id,
          });
        }
        return created;
      });
      return sendJson(res, 201, enrich(collection, item, t));
    }
    return sendError(res, 405, 'השיטה אינה נתמכת בנתיב זה');
  }

  const id = decodeURIComponent(parts[2]);
  const existing = store.get(collection, id);
  if (!existing) return sendError(res, 404, 'הפריט לא נמצא');

  if (req.method === 'GET') return sendJson(res, 200, enrich(collection, existing, t));
  if (req.method === 'PUT') {
    const body = await readBody(req);
    const { value, errors } = config.validate({ ...existing, ...body }, store);
    if (errors.length) return sendError(res, 400, 'הנתונים אינם תקינים', errors);
    if (collection === 'members') {
      const duplicate = store.list('members').some((m) => m.id !== id && m.email === value.email);
      if (duplicate) {
        return sendError(res, 409, 'חבר בית עם אימייל זה כבר קיים', [
          { field: 'email', message: 'חבר בית עם אימייל זה כבר קיים' },
        ]);
      }
      if (auth.wouldRemoveLastOwner(store.db, existing, value.role)) {
        return sendError(res, 409, 'לא ניתן להוריד את הבעלים האחרון במערכת');
      }
    }
    const updated = store.transaction(() => {
      const changed = store.update(collection, id, value);
      if (collection === 'members') {
        auth.syncUserForMember(store.db, changed);
        if (existing.role !== changed.role) {
          notifications.recordActivity(store.db, {
            eventKey: `member-role:${changed.id}:${changed.role}:${Date.now()}`,
            kind: 'member', severity: 'low',
            title: 'שינוי תפקיד חבר בית',
            message: `התפקיד של ${changed.name} שונה ל${changed.role}`,
            view: 'members', entityId: changed.id,
          });
        }
      }
      return changed;
    });
    return sendJson(res, 200, enrich(collection, updated, t));
  }
  if (req.method === 'DELETE') {
    if (collection === 'members' && auth.wouldRemoveLastOwner(store.db, existing, null)) {
      return sendError(res, 409, 'לא ניתן להסיר את הבעלים האחרון במערכת');
    }
    store.transaction(() => {
      store.remove(collection, id);
      if (collection === 'members') {
        const linked = store.db.users.find((u) => u.email === existing.email);
        if (linked) linked.role = 'viewer';
      }
      // ניתוק קשרים: מטלות/תקלות/היסטוריה של מכשיר שנמחק נשארות בלי מכשיר
      // (גם מפתח זר ON DELETE SET NULL במסד אוכף זאת).
      if (collection === 'devices') {
        for (const task of store.list('tasks')) {
          if (task.deviceId === id) store.update('tasks', task.id, { deviceId: null });
        }
        for (const inc of store.list('incidents')) {
          if (inc.deviceId === id) store.update('incidents', inc.id, { deviceId: null });
        }
        for (const h of store.list('history')) {
          if (h.deviceId === id) store.update('history', h.id, { deviceId: null });
        }
      }
    });
    return sendJson(res, 200, { ok: true });
  }
  return sendError(res, 405, 'השיטה אינה נתמכת בנתיב זה');
}

function serveStatic(req, res, publicDir, url) {
  const requested = url.pathname === '/' ? '/index.html' : url.pathname;
  const filePath = path.normalize(path.join(publicDir, requested));
  if (!filePath.startsWith(publicDir)) return sendError(res, 403, 'גישה אסורה');
  fs.readFile(filePath, (err, content) => {
    if (err) return sendError(res, 404, 'הקובץ לא נמצא');
    const headers = { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' };
    const base = path.basename(filePath);
    if (base === 'sw.js') {
      // ה־Service Worker חייב להיטען תמיד בגרסה עדכנית, בלי cache אגרסיבי
      headers['Cache-Control'] = 'no-cache, no-store, must-revalidate';
      headers['Service-Worker-Allowed'] = '/';
    } else if (base === 'manifest.webmanifest' || base === 'index.html' || base === 'offline.html') {
      headers['Cache-Control'] = 'no-cache';
    } else if (path.extname(filePath) === '.png') {
      headers['Cache-Control'] = 'public, max-age=604800';
    }
    res.writeHead(200, headers);
    res.end(req.method === 'HEAD' ? undefined : content);
  });
}

function createServer({ store, publicDir, trustProxy, corsOrigins: corsOriginList }) {
  const options = { trustProxy, corsOrigins: corsOriginList };
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname.startsWith('/api/')) {
        const corsAllowed = applyCors(req, res, options);
        if (req.method === 'OPTIONS') {
          res.writeHead(corsAllowed ? 204 : 403);
          return res.end();
        }
        await handleApi(req, res, store, url, options);
      } else if (req.method === 'GET' || req.method === 'HEAD') {
        serveStatic(req, res, publicDir, url);
      } else {
        sendError(res, 405, 'השיטה אינה נתמכת');
      }
    } catch (err) {
      sendError(res, err.status || 500, err.message || 'שגיאת שרת פנימית');
    }
  });
}

module.exports = { createServer, buildCsvReport, buildHtmlReport, dashboard };
