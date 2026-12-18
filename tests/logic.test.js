'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const logic = require('../src/logic');
const validation = require('../src/validation');

const TODAY = '2026-12-18';

test('addDays ו־daysBetween מחשבים תאריכים נכון', () => {
  assert.equal(logic.addDays('2026-12-18', 30), '2027-01-17');
  assert.equal(logic.addDays('2026-01-01', -1), '2025-12-31');
  assert.equal(logic.daysBetween('2026-12-18', '2026-12-25'), 7);
  assert.equal(logic.daysBetween('2026-12-25', '2026-12-18'), -7);
});

test('warrantyStatus מזהה אחריות פעילה, עומדת לפוג ופגה', () => {
  assert.equal(logic.warrantyStatus({ warrantyEnd: '2027-06-01' }, TODAY).status, 'active');
  assert.equal(logic.warrantyStatus({ warrantyEnd: '2027-01-05' }, TODAY).status, 'expiring');
  assert.equal(logic.warrantyStatus({ warrantyEnd: '2026-01-01' }, TODAY).status, 'expired');
  assert.equal(logic.warrantyStatus({}, TODAY).status, 'unknown');
});

test('taskStatus מזהה איחור, מועד קרוב ותזכורת לפי שימוש', () => {
  assert.equal(logic.taskStatus({ nextDue: '2026-12-01', triggerType: 'time' }, TODAY).status, 'overdue');
  assert.equal(logic.taskStatus({ nextDue: '2026-12-22', triggerType: 'time' }, TODAY).status, 'due-soon');
  assert.equal(logic.taskStatus({ nextDue: '2027-03-01', triggerType: 'time' }, TODAY).status, 'ok');
  const usage = { nextDue: '2027-03-01', triggerType: 'usage', usageThreshold: 30, currentUsage: 27 };
  assert.equal(logic.taskStatus(usage, TODAY).status, 'due-soon');
  assert.equal(logic.taskStatus({ ...usage, currentUsage: 30 }, TODAY).status, 'overdue');
});

test('completeTask מקדם מועד הבא ומאפס מונה שימוש בלי לשנות את המקור', () => {
  const task = { title: 'ניקוי', frequencyDays: 30, nextDue: '2026-12-01', triggerType: 'usage', currentUsage: 29, usageThreshold: 30 };
  const done = logic.completeTask(task, TODAY);
  assert.equal(done.lastDone, TODAY);
  assert.equal(done.nextDue, '2027-01-17');
  assert.equal(done.currentUsage, 0);
  assert.equal(task.nextDue, '2026-12-01');
});

test('healthScore מנכה על איחורים ותקלות פתוחות ומוגבל ל־0–100', () => {
  const healthy = { devices: [], tasks: [], incidents: [] };
  assert.equal(logic.healthScore(healthy, TODAY).score, 100);

  const db = {
    devices: [{ warrantyEnd: '2020-01-01' }],
    tasks: [
      { nextDue: '2026-12-01', triggerType: 'time' },
      { nextDue: '2026-12-20', triggerType: 'time' },
    ],
    incidents: [{ status: 'פתוח' }, { status: 'בטיפול' }, { status: 'טופל' }],
  };
  const result = logic.healthScore(db, TODAY);
  // 100 - 8 (איחור) - 3 (קרוב) - 8 (תקלות) - 2 (אחריות פגה) = 79
  assert.equal(result.score, 79);
  assert.equal(result.label, 'טוב');
  assert.equal(result.overdue, 1);
});

test('buildReminders כולל מטלות ואחריות, ממוין לפי חומרה', () => {
  const db = {
    devices: [{ id: 'd1', name: 'דוד', warrantyEnd: '2027-01-02' }],
    tasks: [
      { id: 't1', title: 'מטלה באיחור', deviceId: 'd1', nextDue: '2026-12-01', triggerType: 'time', priority: 'גבוהה' },
      { id: 't2', title: 'מטלה תקינה', deviceId: null, nextDue: '2027-06-01', triggerType: 'time', priority: 'נמוכה' },
    ],
    incidents: [],
  };
  const reminders = logic.buildReminders(db, TODAY);
  assert.equal(reminders.length, 2);
  assert.equal(reminders[0].kind, 'task');
  assert.equal(reminders[0].severity, 'high');
  assert.equal(reminders[1].kind, 'warranty');
});

test('filterDevices מסנן לפי חיפוש, סוג וסטטוס אחריות', () => {
  const devices = [
    { name: 'מזגן סלון', type: 'מזגן', brand: 'Tadiran', model: 'Alpha', location: 'סלון', warrantyEnd: '2027-06-01' },
    { name: 'מקרר', type: 'מקרר', brand: 'Samsung', model: 'RB34', location: 'מטבח', warrantyEnd: '2025-01-01' },
  ];
  assert.equal(logic.filterDevices(devices, { q: 'alpha' }, TODAY).length, 1);
  assert.equal(logic.filterDevices(devices, { type: 'מקרר' }, TODAY).length, 1);
  assert.equal(logic.filterDevices(devices, { warranty: 'expired' }, TODAY)[0].name, 'מקרר');
  assert.equal(logic.filterDevices(devices, {}, TODAY).length, 2);
});

test('resolveSeedDates ממיר תאריכים יחסיים ב־seed', () => {
  const resolved = logic.resolveSeedDates({ a: 'REL:+7', b: [{ c: 'REL:-30' }], d: 'רגיל' }, TODAY);
  assert.equal(resolved.a, '2026-12-25');
  assert.equal(resolved.b[0].c, '2026-11-18');
  assert.equal(resolved.d, 'רגיל');
});

test('ולידציית מכשיר דוחה שם חסר ואחריות לפני רכישה', () => {
  assert.ok(validation.validateDevice({}).errors.some((e) => e.field === 'name'));
  const bad = validation.validateDevice({
    name: 'מזגן',
    type: 'מזגן',
    purchaseDate: '2026-06-01',
    warrantyEnd: '2026-01-01',
  });
  assert.ok(bad.errors.some((e) => e.field === 'warrantyEnd'));
  const good = validation.validateDevice({ name: 'מזגן', type: 'מזגן', purchaseDate: '2026-01-01', warrantyEnd: '2028-01-01' });
  assert.equal(good.errors.length, 0);
});

test('ולידציית מטלה דוחה תדירות לא תקינה וסף שימוש חסר', () => {
  const badFreq = validation.validateTask({ title: 'x', frequencyDays: 0, nextDue: '2027-01-01' });
  assert.ok(badFreq.errors.some((e) => e.field === 'frequencyDays'));
  const badUsage = validation.validateTask({
    title: 'x',
    frequencyDays: 30,
    nextDue: '2027-01-01',
    triggerType: 'usage',
  });
  assert.ok(badUsage.errors.some((e) => e.field === 'usageThreshold'));
  const badDevice = validation.validateTask(
    { title: 'x', frequencyDays: 30, nextDue: '2027-01-01', deviceId: 'nope' },
    ['dev-1']
  );
  assert.ok(badDevice.errors.some((e) => e.field === 'deviceId'));
});

test('ולידציית תקלה, מדריך וחבר בית', () => {
  assert.ok(
    validation.validateIncident({ title: 'נזילה', date: '2026-12-01', cost: -50 }).errors.some((e) => e.field === 'cost')
  );
  assert.ok(
    validation.validateGuide({ title: 'מדריך', url: 'לא-כתובת' }).errors.some((e) => e.field === 'url')
  );
  assert.ok(validation.validateMember({ name: 'דייר', email: 'bad-email' }).errors.some((e) => e.field === 'email'));
  assert.equal(validation.validateMember({ name: 'דייר', email: 'a@b.co.il' }).errors.length, 0);
});
