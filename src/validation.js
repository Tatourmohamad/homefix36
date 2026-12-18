'use strict';
/**
 * HomeFix – ולידציה בצד שרת.
 * כל פונקציית validate* מחזירה { value, errors } כאשר errors היא רשימת
 * { field, message } בעברית. אם errors לא ריקה – הבקשה נדחית עם 400.
 */

const DEVICE_TYPES = ['מזגן', 'דוד', 'מדיח', 'מקרר', 'מכונת כביסה', 'מייבש', 'תנור', 'קומקום', 'גלאי עשן', 'אינסטלציה', 'חשמל', 'אחר'];
const PRIORITIES = ['גבוהה', 'בינונית', 'נמוכה'];
const TRIGGER_TYPES = ['time', 'usage'];
const INCIDENT_STATUSES = ['פתוח', 'בטיפול', 'טופל'];
const GUIDE_KINDS = ['PDF', 'קישור', 'טיפ'];
const MEMBER_ROLES = ['בעלים', 'דייר', 'צופה'];
const MEMBER_STATUSES = ['פעיל', 'הוזמן'];

function isISODate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function cleanString(v, max = 300) {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}

/** בודק שדה חובה טקסטואלי ומחזיר את הערך הנקי. */
function requiredString(input, field, label, errors, max = 200) {
  const v = cleanString(input[field], max);
  if (!v) errors.push({ field, message: `השדה "${label}" הוא חובה` });
  return v;
}

function optionalDate(input, field, label, errors) {
  const v = cleanString(input[field], 10);
  if (!v) return null;
  if (!isISODate(v)) {
    errors.push({ field, message: `השדה "${label}" חייב להיות תאריך תקין (YYYY-MM-DD)` });
    return null;
  }
  return v;
}

function enumField(input, field, label, allowed, fallback, errors) {
  const v = cleanString(input[field], 50) || fallback;
  if (!allowed.includes(v)) {
    errors.push({ field, message: `השדה "${label}" חייב להיות אחד מהערכים: ${allowed.join(', ')}` });
  }
  return v;
}

function validateDevice(input = {}) {
  const errors = [];
  const value = {
    name: requiredString(input, 'name', 'שם המכשיר', errors),
    type: enumField(input, 'type', 'סוג מכשיר', DEVICE_TYPES, 'אחר', errors),
    brand: cleanString(input.brand, 100),
    model: cleanString(input.model, 100),
    location: cleanString(input.location, 100),
    purchaseDate: optionalDate(input, 'purchaseDate', 'תאריך רכישה', errors),
    warrantyEnd: optionalDate(input, 'warrantyEnd', 'סיום אחריות', errors),
    serialNumber: cleanString(input.serialNumber, 100),
    notes: cleanString(input.notes, 1000),
  };
  if (value.purchaseDate && value.warrantyEnd && value.warrantyEnd < value.purchaseDate) {
    errors.push({ field: 'warrantyEnd', message: 'סיום האחריות לא יכול להיות לפני תאריך הרכישה' });
  }
  return { value, errors };
}

function validateTask(input = {}, deviceIds = []) {
  const errors = [];
  const frequencyDays = Number(input.frequencyDays);
  if (!Number.isInteger(frequencyDays) || frequencyDays < 1 || frequencyDays > 3650) {
    errors.push({ field: 'frequencyDays', message: 'התדירות חייבת להיות מספר ימים שלם בין 1 ל־3650' });
  }
  const triggerType = enumField(input, 'triggerType', 'סוג תזכורת', TRIGGER_TYPES, 'time', errors);
  let usageThreshold = null;
  if (triggerType === 'usage') {
    usageThreshold = Number(input.usageThreshold);
    if (!Number.isFinite(usageThreshold) || usageThreshold < 1) {
      errors.push({ field: 'usageThreshold', message: 'במטלה מבוססת שימוש חובה להגדיר סף שימוש חיובי' });
    }
  }
  const currentUsage = Number(input.currentUsage || 0);
  if (!Number.isFinite(currentUsage) || currentUsage < 0) {
    errors.push({ field: 'currentUsage', message: 'מונה השימוש לא יכול להיות שלילי' });
  }
  const deviceId = cleanString(input.deviceId, 100) || null;
  if (deviceId && deviceIds.length && !deviceIds.includes(deviceId)) {
    errors.push({ field: 'deviceId', message: 'המכשיר שנבחר לא קיים במערכת' });
  }
  const value = {
    title: requiredString(input, 'title', 'כותרת המטלה', errors),
    deviceId,
    category: cleanString(input.category, 100) || 'כללי',
    frequencyDays: Number.isInteger(frequencyDays) ? frequencyDays : 30,
    lastDone: optionalDate(input, 'lastDone', 'בוצע לאחרונה', errors),
    nextDue: optionalDate(input, 'nextDue', 'מועד יעד', errors),
    priority: enumField(input, 'priority', 'עדיפות', PRIORITIES, 'בינונית', errors),
    triggerType,
    usageThreshold,
    usageUnit: cleanString(input.usageUnit, 50),
    currentUsage: Number.isFinite(currentUsage) && currentUsage >= 0 ? currentUsage : 0,
    notes: cleanString(input.notes, 1000),
  };
  if (!value.nextDue && !errors.some((e) => e.field === 'nextDue')) {
    errors.push({ field: 'nextDue', message: 'השדה "מועד יעד" הוא חובה' });
  }
  return { value, errors };
}

function validateIncident(input = {}, deviceIds = []) {
  const errors = [];
  const cost = Number(input.cost || 0);
  if (!Number.isFinite(cost) || cost < 0) {
    errors.push({ field: 'cost', message: 'עלות התיקון לא יכולה להיות שלילית' });
  }
  const deviceId = cleanString(input.deviceId, 100) || null;
  if (deviceId && deviceIds.length && !deviceIds.includes(deviceId)) {
    errors.push({ field: 'deviceId', message: 'המכשיר שנבחר לא קיים במערכת' });
  }
  const phone = cleanString(input.technicianPhone, 30);
  if (phone && !/^[0-9+\-\s()]{7,20}$/.test(phone)) {
    errors.push({ field: 'technicianPhone', message: 'מספר הטלפון של איש המקצוע אינו תקין' });
  }
  const value = {
    title: requiredString(input, 'title', 'כותרת התקלה', errors),
    deviceId,
    date: optionalDate(input, 'date', 'תאריך', errors),
    status: enumField(input, 'status', 'סטטוס', INCIDENT_STATUSES, 'פתוח', errors),
    cost: Number.isFinite(cost) && cost >= 0 ? cost : 0,
    technicianName: cleanString(input.technicianName, 100),
    technicianPhone: phone,
    description: cleanString(input.description, 2000),
    resolution: cleanString(input.resolution, 2000),
  };
  if (!value.date && !errors.some((e) => e.field === 'date')) {
    errors.push({ field: 'date', message: 'השדה "תאריך" הוא חובה' });
  }
  return { value, errors };
}

function validateGuide(input = {}) {
  const errors = [];
  const url = cleanString(input.url, 1000);
  if (url) {
    try {
      const parsed = new URL(url);
      if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('protocol');
    } catch {
      errors.push({ field: 'url', message: 'הקישור למדריך חייב להיות כתובת http/https תקינה' });
    }
  }
  const value = {
    title: requiredString(input, 'title', 'כותרת המדריך', errors),
    deviceType: cleanString(input.deviceType, 100),
    model: cleanString(input.model, 100),
    kind: enumField(input, 'kind', 'סוג מדריך', GUIDE_KINDS, 'קישור', errors),
    url,
    tips: cleanString(input.tips, 3000),
  };
  return { value, errors };
}

function validateMember(input = {}) {
  const errors = [];
  const email = cleanString(input.email, 200).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    errors.push({ field: 'email', message: 'כתובת האימייל אינה תקינה' });
  }
  const value = {
    name: requiredString(input, 'name', 'שם החבר', errors),
    email,
    role: enumField(input, 'role', 'תפקיד', MEMBER_ROLES, 'דייר', errors),
    status: enumField(input, 'status', 'סטטוס', MEMBER_STATUSES, 'הוזמן', errors),
  };
  return { value, errors };
}

module.exports = {
  DEVICE_TYPES,
  PRIORITIES,
  TRIGGER_TYPES,
  INCIDENT_STATUSES,
  GUIDE_KINDS,
  MEMBER_ROLES,
  MEMBER_STATUSES,
  isISODate,
  validateDevice,
  validateTask,
  validateIncident,
  validateGuide,
  validateMember,
};
