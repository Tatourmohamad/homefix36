'use strict';
/**
 * HomeFix – לוגיקה עסקית טהורה (ללא תלות בשרת או במסד נתונים).
 * כל הפונקציות כאן ניתנות לבדיקה יחידתית (unit tests) בקלות.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** מחזיר תאריך ISO (YYYY-MM-DD) עבור Date נתון, לפי UTC כדי למנוע הסטות אזור זמן. */
function toISODate(date) {
  return date.toISOString().slice(0, 10);
}

/** מוסיף ימים לתאריך ISO ומחזיר תאריך ISO חדש. */
function addDays(isoDate, days) {
  const d = new Date(isoDate + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return toISODate(d);
}

/** מספר הימים מ־fromIso עד toIso (חיובי אם toIso בעתיד). */
function daysBetween(fromIso, toIso) {
  const a = new Date(fromIso + 'T00:00:00Z').getTime();
  const b = new Date(toIso + 'T00:00:00Z').getTime();
  return Math.round((b - a) / DAY_MS);
}

/** סטטוס אחריות של מכשיר ביחס להיום. */
function warrantyStatus(device, todayIso) {
  if (!device.warrantyEnd) return { status: 'unknown', label: 'לא ידוע', daysLeft: null };
  const daysLeft = daysBetween(todayIso, device.warrantyEnd);
  if (daysLeft < 0) return { status: 'expired', label: 'האחריות פגה', daysLeft };
  if (daysLeft <= 30) return { status: 'expiring', label: 'האחריות עומדת לפוג', daysLeft };
  return { status: 'active', label: 'באחריות', daysLeft };
}

/** סטטוס מטלת תחזוקה: באיחור / קרוב / תקין, כולל תזכורת לפי שימוש. */
function taskStatus(task, todayIso) {
  const daysLeft = task.nextDue ? daysBetween(todayIso, task.nextDue) : null;
  const usageRatio =
    task.triggerType === 'usage' && task.usageThreshold > 0
      ? (task.currentUsage || 0) / task.usageThreshold
      : null;

  if (daysLeft !== null && daysLeft < 0) return { status: 'overdue', label: 'באיחור', daysLeft, usageRatio };
  if (usageRatio !== null && usageRatio >= 1) return { status: 'overdue', label: 'הגיע זמן טיפול (שימוש)', daysLeft, usageRatio };
  if (daysLeft !== null && daysLeft <= 7) return { status: 'due-soon', label: 'קרוב', daysLeft, usageRatio };
  if (usageRatio !== null && usageRatio >= 0.85) return { status: 'due-soon', label: 'מתקרב לטיפול (שימוש)', daysLeft, usageRatio };
  return { status: 'ok', label: 'תקין', daysLeft, usageRatio };
}

/**
 * סימון מטלה כבוצעה: מעדכן lastDone להיום, מקדם nextDue לפי התדירות,
 * ומאפס מונה שימוש במטלות מבוססות שימוש. מחזיר עותק חדש (לא משנה את המקור).
 */
function completeTask(task, todayIso) {
  return {
    ...task,
    lastDone: todayIso,
    nextDue: addDays(todayIso, task.frequencyDays),
    currentUsage: task.triggerType === 'usage' ? 0 : task.currentUsage || 0,
  };
}

/** בונה רשימת תזכורות חכמות: מטלות באיחור/קרובות + אחריות שעומדת לפוג/פגה. */
function buildReminders(db, todayIso) {
  const deviceName = (id) => {
    const d = db.devices.find((x) => x.id === id);
    return d ? d.name : null;
  };
  const reminders = [];

  for (const task of db.tasks) {
    const st = taskStatus(task, todayIso);
    if (st.status === 'ok') continue;
    let message;
    if (task.triggerType === 'usage' && st.usageRatio !== null && st.usageRatio >= 0.85) {
      message = `${task.title}: ${task.currentUsage}/${task.usageThreshold} ${task.usageUnit || 'שימושים'}`;
    } else if (st.daysLeft < 0) {
      message = `${task.title}: באיחור של ${Math.abs(st.daysLeft)} ימים`;
    } else {
      message = `${task.title}: בעוד ${st.daysLeft} ימים`;
    }
    reminders.push({
      id: 'rem-task-' + task.id,
      kind: 'task',
      severity: st.status === 'overdue' ? 'high' : 'medium',
      title: task.title,
      deviceName: deviceName(task.deviceId),
      message,
      dueDate: task.nextDue || null,
      priority: task.priority,
    });
  }

  for (const device of db.devices) {
    const w = warrantyStatus(device, todayIso);
    if (w.status === 'expiring') {
      reminders.push({
        id: 'rem-warranty-' + device.id,
        kind: 'warranty',
        severity: 'medium',
        title: `אחריות ${device.name} עומדת לפוג`,
        deviceName: device.name,
        message: `האחריות של ${device.name} מסתיימת בעוד ${w.daysLeft} ימים (${device.warrantyEnd})`,
        dueDate: device.warrantyEnd,
        priority: 'בינונית',
      });
    }
  }

  const rank = { high: 0, medium: 1, low: 2 };
  return reminders.sort((a, b) => rank[a.severity] - rank[b.severity]);
}

/**
 * ציון "בריאות הבית" 0–100.
 * ניכויים: מטלות באיחור (8, עד 40), מטלות קרובות (3, עד 15),
 * תקלות פתוחות/בטיפול (5/3, עד 20), אחריות שפגה (2, עד 10).
 */
function healthScore(db, todayIso) {
  let overdue = 0;
  let dueSoon = 0;
  for (const task of db.tasks) {
    const st = taskStatus(task, todayIso).status;
    if (st === 'overdue') overdue += 1;
    else if (st === 'due-soon') dueSoon += 1;
  }
  let incidentPenalty = 0;
  for (const inc of db.incidents) {
    if (inc.status === 'פתוח') incidentPenalty += 5;
    else if (inc.status === 'בטיפול') incidentPenalty += 3;
  }
  const expiredWarranties = db.devices.filter(
    (d) => warrantyStatus(d, todayIso).status === 'expired'
  ).length;

  const penalty =
    Math.min(overdue * 8, 40) +
    Math.min(dueSoon * 3, 15) +
    Math.min(incidentPenalty, 20) +
    Math.min(expiredWarranties * 2, 10);
  const score = Math.max(0, Math.min(100, 100 - penalty));
  const label = score >= 85 ? 'מצוין' : score >= 70 ? 'טוב' : score >= 50 ? 'דורש תשומת לב' : 'קריטי';
  return { score, label, overdue, dueSoon, expiredWarranties };
}

/** סיכומי עלויות תיקונים. */
function costSummary(db) {
  const totalRepairCost = db.incidents.reduce((sum, i) => sum + (Number(i.cost) || 0), 0);
  const openIncidents = db.incidents.filter((i) => i.status !== 'טופל').length;
  return { totalRepairCost, openIncidents, incidentsCount: db.incidents.length };
}

/** חיפוש חופשי + סינון מכשירים לפי סוג/מיקום/סטטוס אחריות. */
function filterDevices(devices, query, todayIso) {
  const q = (query.q || '').trim().toLowerCase();
  return devices.filter((d) => {
    if (query.type && d.type !== query.type) return false;
    if (query.location && d.location !== query.location) return false;
    if (query.warranty && warrantyStatus(d, todayIso).status !== query.warranty) return false;
    if (!q) return true;
    const haystack = [d.name, d.type, d.brand, d.model, d.location, d.serialNumber]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    return haystack.includes(q);
  });
}

/** ממיר מחרוזות "REL:+7" בנתוני ה־seed לתאריכי ISO יחסיים להיום. */
function resolveSeedDates(value, todayIso) {
  if (typeof value === 'string') {
    const m = value.match(/^REL:([+-]\d+)$/);
    return m ? addDays(todayIso, Number(m[1])) : value;
  }
  if (Array.isArray(value)) return value.map((v) => resolveSeedDates(v, todayIso));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = resolveSeedDates(v, todayIso);
    return out;
  }
  return value;
}

module.exports = {
  toISODate,
  addDays,
  daysBetween,
  warrantyStatus,
  taskStatus,
  completeTask,
  buildReminders,
  healthScore,
  costSummary,
  filterDevices,
  resolveSeedDates,
};
