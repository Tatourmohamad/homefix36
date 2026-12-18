'use strict';
/**
 * HomeFix – מערכת עדכונים והתראות.
 * התראות נגזרות מהנתונים (מטלות, אחריות, תקלות) עם מפתח אירוע יציב
 * למניעת כפילויות, ומתמזגות עם אירועי פעילות שנרשמו בזמן אמת
 * (חבר בית חדש/שינוי תפקיד, תקלה חדשה, טיפול שהושלם).
 * מצב קריאה והעדפות נשמרים לכל משתמש בנפרד.
 */
const crypto = require('crypto');
const logic = require('./logic');

const DEFAULT_PREFERENCES = { enabled: true, taskWindowDays: 7, warrantyWindowDays: 30 };
const STALE_INCIDENT_DAYS = 7;
const ACTIVITY_LIMIT = 200;

function preferencesFor(db, userId) {
  const saved = (db.notificationPreferences || []).find((p) => p.userId === userId);
  if (!saved) return { ...DEFAULT_PREFERENCES };
  return {
    enabled: saved.enabled === undefined ? true : !!Number(saved.enabled),
    taskWindowDays: clampInt(saved.taskWindowDays, 0, 60, DEFAULT_PREFERENCES.taskWindowDays),
    warrantyWindowDays: clampInt(saved.warrantyWindowDays, 0, 365, DEFAULT_PREFERENCES.warrantyWindowDays),
  };
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isInteger(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function validatePreferences(input, current) {
  const errors = [];
  const value = { ...current };
  if (input.enabled !== undefined) {
    if (typeof input.enabled !== 'boolean') {
      errors.push({ field: 'enabled', message: 'השדה "התראות פעילות" חייב להיות true/false' });
    } else value.enabled = input.enabled;
  }
  if (input.taskWindowDays !== undefined) {
    const n = Number(input.taskWindowDays);
    if (!Number.isInteger(n) || n < 0 || n > 60) {
      errors.push({ field: 'taskWindowDays', message: 'חלון ההתראה למטלות חייב להיות מספר ימים שלם בין 0 ל־60' });
    } else value.taskWindowDays = n;
  }
  if (input.warrantyWindowDays !== undefined) {
    const n = Number(input.warrantyWindowDays);
    if (!Number.isInteger(n) || n < 0 || n > 365) {
      errors.push({ field: 'warrantyWindowDays', message: 'חלון ההתראה לאחריות חייב להיות מספר ימים שלם בין 0 ל־365' });
    } else value.warrantyWindowDays = n;
  }
  return { value, errors };
}

function savePreferences(db, userId, prefs) {
  if (!Array.isArray(db.notificationPreferences)) db.notificationPreferences = [];
  const record = {
    id: userId,
    userId,
    enabled: prefs.enabled ? 1 : 0,
    taskWindowDays: prefs.taskWindowDays,
    warrantyWindowDays: prefs.warrantyWindowDays,
    updatedAt: new Date().toISOString(),
  };
  const idx = db.notificationPreferences.findIndex((p) => p.userId === userId);
  if (idx === -1) db.notificationPreferences.push(record);
  else db.notificationPreferences[idx] = record;
  return preferencesFor(db, userId);
}

/** רושם אירוע פעילות (עדכון בית) עם מניעת כפילויות לפי מפתח יציב. */
function recordActivity(db, event) {
  if (!Array.isArray(db.activityEvents)) db.activityEvents = [];
  if (db.activityEvents.some((e) => e.eventKey === event.eventKey)) return null;
  const record = {
    id: crypto.randomUUID(),
    eventKey: event.eventKey,
    kind: event.kind,
    severity: event.severity || 'low',
    title: event.title,
    message: event.message,
    view: event.view || 'dashboard',
    entityId: event.entityId || null,
    createdAt: event.createdAt || new Date().toISOString(),
  };
  db.activityEvents.push(record);
  if (db.activityEvents.length > ACTIVITY_LIMIT) {
    db.activityEvents = db.activityEvents.slice(-ACTIVITY_LIMIT);
  }
  return record;
}

function derivedNotifications(db, prefs, todayIso) {
  const out = [];
  const deviceName = (id) => {
    const d = db.devices.find((x) => x.id === id);
    return d ? d.name : null;
  };

  for (const task of db.tasks) {
    const daysLeft = task.nextDue ? logic.daysBetween(todayIso, task.nextDue) : null;
    const usageRatio = task.triggerType === 'usage' && task.usageThreshold > 0
      ? (task.currentUsage || 0) / task.usageThreshold
      : null;
    const cycle = task.lastDone || task.nextDue || 'start';
    const name = deviceName(task.deviceId);
    if (usageRatio !== null && usageRatio >= 1) {
      out.push({
        id: `task-usage:${task.id}:${cycle}`,
        kind: 'task-usage', severity: 'high',
        title: `הגיע זמן טיפול: ${task.title}`,
        message: `${task.title} הגיעה לסף השימוש (${task.currentUsage}/${task.usageThreshold} ${task.usageUnit || 'שימושים'})${name ? ' · ' + name : ''}`,
        view: 'tasks', entityId: task.id, date: todayIso,
      });
    } else if (daysLeft !== null && daysLeft < 0) {
      out.push({
        id: `task-overdue:${task.id}:${task.nextDue}`,
        kind: 'task-overdue', severity: 'high',
        title: `מטלה באיחור: ${task.title}`,
        message: `${task.title} באיחור של ${Math.abs(daysLeft)} ימים${name ? ' · ' + name : ''}`,
        view: 'tasks', entityId: task.id, date: task.nextDue,
      });
    } else if (usageRatio !== null && usageRatio >= 0.85) {
      out.push({
        id: `task-usage-soon:${task.id}:${cycle}`,
        kind: 'task-usage-soon', severity: 'medium',
        title: `מתקרב לטיפול: ${task.title}`,
        message: `${task.title}: ${task.currentUsage}/${task.usageThreshold} ${task.usageUnit || 'שימושים'}${name ? ' · ' + name : ''}`,
        view: 'tasks', entityId: task.id, date: todayIso,
      });
    } else if (daysLeft !== null && daysLeft <= prefs.taskWindowDays) {
      out.push({
        id: `task-due-soon:${task.id}:${task.nextDue}`,
        kind: 'task-due-soon', severity: daysLeft <= 1 ? 'high' : 'medium',
        title: daysLeft === 0 ? `היום: ${task.title}` : `מטלה מתקרבת: ${task.title}`,
        message: daysLeft === 0
          ? `${task.title} מתוכננת להיום${name ? ' · ' + name : ''}`
          : `${task.title} בעוד ${daysLeft} ימים (${task.nextDue})${name ? ' · ' + name : ''}`,
        view: 'tasks', entityId: task.id, date: task.nextDue,
      });
    }
  }

  for (const device of db.devices) {
    if (!device.warrantyEnd) continue;
    const daysLeft = logic.daysBetween(todayIso, device.warrantyEnd);
    if (daysLeft < 0) {
      out.push({
        id: `warranty-expired:${device.id}:${device.warrantyEnd}`,
        kind: 'warranty-expired', severity: 'medium',
        title: `האחריות של ${device.name} פגה`,
        message: `האחריות של ${device.name} הסתיימה ב־${device.warrantyEnd}`,
        view: 'devices', entityId: device.id, date: device.warrantyEnd,
      });
    } else if (daysLeft <= prefs.warrantyWindowDays) {
      out.push({
        id: `warranty-expiring:${device.id}:${device.warrantyEnd}`,
        kind: 'warranty-expiring', severity: daysLeft <= 7 ? 'high' : 'medium',
        title: `האחריות של ${device.name} עומדת לפוג`,
        message: `האחריות של ${device.name} מסתיימת בעוד ${daysLeft} ימים (${device.warrantyEnd})`,
        view: 'devices', entityId: device.id, date: device.warrantyEnd,
      });
    }
  }

  for (const inc of db.incidents) {
    if (inc.status === 'טופל') continue;
    const openDays = logic.daysBetween(inc.date, todayIso);
    if (openDays >= STALE_INCIDENT_DAYS) {
      out.push({
        id: `incident-stale:${inc.id}:${inc.date}:${inc.status}`,
        kind: 'incident-stale', severity: 'high',
        title: `תקלה פתוחה זמן רב: ${inc.title}`,
        message: `התקלה "${inc.title}" במצב ${inc.status} כבר ${openDays} ימים`,
        view: 'incidents', entityId: inc.id, date: inc.date,
      });
    }
  }

  return out;
}

/**
 * רשימת ההתראות למשתמש: נגזרות + אירועי פעילות, עם מצב קריאה אישי.
 * כשההתראות כבויות בהעדפות מוחזרת רשימה ריקה (אלא אם includeDisabled).
 */
function listNotifications(db, user, todayIso, options = {}) {
  const prefs = preferencesFor(db, user.id);
  if (!prefs.enabled && !options.includeDisabled) {
    return { notifications: [], unreadCount: 0, preferences: prefs };
  }
  const readKeys = new Set(
    (db.notificationReads || []).filter((r) => r.userId === user.id).map((r) => r.eventKey)
  );
  const activity = (db.activityEvents || []).slice(-50).map((e) => ({
    id: e.eventKey,
    kind: e.kind,
    severity: e.severity || 'low',
    title: e.title,
    message: e.message,
    view: e.view || 'dashboard',
    entityId: e.entityId || null,
    date: String(e.createdAt || '').slice(0, 10) || todayIso,
    createdAt: e.createdAt,
  }));
  const seen = new Set();
  const merged = [];
  for (const n of [...derivedNotifications(db, prefs, todayIso), ...activity]) {
    if (seen.has(n.id)) continue;
    seen.add(n.id);
    merged.push({ ...n, read: readKeys.has(n.id) });
  }
  const rank = { high: 0, medium: 1, low: 2 };
  merged.sort((a, b) => {
    if (a.read !== b.read) return a.read ? 1 : -1;
    const bySeverity = rank[a.severity] - rank[b.severity];
    if (bySeverity !== 0) return bySeverity;
    return String(b.date).localeCompare(String(a.date));
  });
  return {
    notifications: merged,
    unreadCount: merged.filter((n) => !n.read).length,
    preferences: prefs,
  };
}

function markRead(db, userId, eventKey) {
  if (!Array.isArray(db.notificationReads)) db.notificationReads = [];
  if (!db.notificationReads.some((r) => r.userId === userId && r.eventKey === eventKey)) {
    db.notificationReads.push({
      id: `${userId}:${eventKey}`,
      userId,
      eventKey,
      readAt: new Date().toISOString(),
    });
  }
}

function markAllRead(db, user, todayIso) {
  const { notifications } = listNotifications(db, user, todayIso, { includeDisabled: true });
  for (const n of notifications) markRead(db, user.id, n.id);
  return notifications.length;
}

module.exports = {
  DEFAULT_PREFERENCES,
  STALE_INCIDENT_DAYS,
  preferencesFor,
  validatePreferences,
  savePreferences,
  recordActivity,
  derivedNotifications,
  listNotifications,
  markRead,
  markAllRead,
};
