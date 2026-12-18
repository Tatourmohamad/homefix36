'use strict';
/* HomeFix – Frontend (Vanilla JS, עברית RTL). מתקשר עם REST API ב־/api/* */

const state = {
  user: null,
  households: [],
  activeHouseholdId: null,
  view: 'dashboard',
  dashboard: null,
  devices: [],
  tasks: [],
  incidents: [],
  guides: [],
  members: [],
  filters: { deviceQ: '', deviceType: '', deviceWarranty: '', incidentQ: '', incidentStatus: '', guideQ: '' },
};

const DEVICE_TYPES = ['מזגן', 'דוד', 'מדיח', 'מקרר', 'מכונת כביסה', 'מייבש', 'תנור', 'קומקום', 'גלאי עשן', 'אינסטלציה', 'חשמל', 'אחר'];

function esc(s) {
  return String(s ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function fmtDate(iso) {
  if (!iso) return '—';
  const [y, m, d] = iso.split('-');
  return `${d}/${m}/${y}`;
}

function fmtMoney(n) {
  return '₪' + Number(n || 0).toLocaleString('he-IL');
}

function deviceName(id) {
  const d = state.devices.find((x) => x.id === id);
  return d ? d.name : 'כללי / תשתיות';
}

async function api(path, options = {}) {
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
  // כל בקשה ביתית נושאת את הבית הפעיל; השרת מאמת חברות בכל בקשה.
  if (state.activeHouseholdId) headers['X-HomeFix-Household-Id'] = state.activeHouseholdId;
  const res = await fetch(path, {
    ...options,
    headers,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const details = (data.error && data.error.details) || [];
    const message = details.length
      ? details.map((d) => d.message).join(' · ')
      : (data.error && data.error.message) || 'אירעה שגיאה';
    const error = new Error(message);
    error.status = res.status;
    // session פג/בוטל באמצע עבודה – חוזרים למסך הכניסה
    if (res.status === 401 && !path.startsWith('/api/auth/')) showAuthScreen();
    throw error;
  }
  return data;
}

function toast(message) {
  const el = document.getElementById('toast');
  el.textContent = message;
  el.classList.remove('hidden');
  setTimeout(() => el.classList.add('hidden'), 2600);
}

/* ---------- הרשאות בממשק (האכיפה האמיתית בשרת/בשכבת הנתונים) ---------- */
function canWrite() {
  return !!state.user && (state.user.role === 'tenant' || state.user.role === 'owner');
}
function isOwner() {
  return !!state.user && state.user.role === 'owner';
}
function writeOnly(html) {
  return canWrite() ? html : '';
}
function ownerOnly(html) {
  return isOwner() ? html : '';
}

function activeHousehold() {
  return state.households.find((h) => h.id === state.activeHouseholdId) || null;
}

function exportUrl(path) {
  return state.activeHouseholdId
    ? `${path}?householdId=${encodeURIComponent(state.activeHouseholdId)}`
    : path;
}

/** טוען את מצב הבית הפעיל בלבד מ-/api/state ומרענן תפקיד/בורר בית. */
async function loadAll() {
  const data = await api('/api/state');
  if (data.user) state.user = data.user;
  if (Array.isArray(data.households)) state.households = data.households;
  if (data.activeHouseholdId) state.activeHouseholdId = data.activeHouseholdId;
  state.dashboard = data.dashboard;
  state.devices = data.devices || [];
  state.tasks = data.tasks || [];
  state.incidents = data.incidents || [];
  state.guides = data.guides || [];
  state.members = data.members || [];
  updateChrome();
}

/* ---------- תגיות סטטוס ---------- */
function warrantyBadge(device) {
  const w = device.warranty || {};
  if (w.status === 'active') return `<span class="badge ok">באחריות · עוד ${w.daysLeft} ימים</span>`;
  if (w.status === 'expiring') return `<span class="badge warn">אחריות עומדת לפוג · עוד ${w.daysLeft} ימים</span>`;
  if (w.status === 'expired') return '<span class="badge bad">האחריות פגה</span>';
  return '<span class="badge">אחריות לא ידועה</span>';
}

function taskBadge(task) {
  const st = task.statusInfo || {};
  if (st.status === 'overdue') return `<span class="badge bad">${esc(st.label)}</span>`;
  if (st.status === 'due-soon') return `<span class="badge warn">${esc(st.label)}</span>`;
  return '<span class="badge ok">תקין</span>';
}

function incidentBadge(status) {
  if (status === 'טופל') return '<span class="badge ok">טופל</span>';
  if (status === 'בטיפול') return '<span class="badge warn">בטיפול</span>';
  return '<span class="badge bad">פתוח</span>';
}

/* ---------- תצוגות ---------- */
function renderDashboard() {
  const d = state.dashboard;
  const healthColor = d.health.score >= 85 ? 'var(--ok)' : d.health.score >= 70 ? '#5aa469' : d.health.score >= 50 ? 'var(--warn)' : 'var(--bad)';
  const alerts = d.reminders.length
    ? `<ul class="alert-list">${d.reminders
        .map((r) => `<li class="alert ${r.severity === 'high' ? 'high' : ''}"><strong>${esc(r.title)}</strong><br>${esc(r.message)}</li>`)
        .join('')}</ul>`
    : '<p class="empty">אין התראות פעילות. הבית במצב טוב!</p>';

  const upcoming = d.upcomingTasks.length
    ? `<div class="table-wrap"><table><tr><th>מטלה</th><th>מכשיר</th><th>מועד</th><th>סטטוס</th><th></th></tr>
       ${d.upcomingTasks
         .map(
           (t) => `<tr><td>${esc(t.title)}</td><td>${esc(deviceName(t.deviceId))}</td><td>${fmtDate(t.nextDue)}</td><td>${taskBadge(t)}</td>
           <td>${writeOnly(`<button class="btn btn-small" data-action="complete-task" data-id="${t.id}">בוצע ✓</button>`)}</td></tr>`
         )
         .join('')}</table></div>`
    : '<p class="empty">אין מטלות תחזוקה.</p>';

  const household = activeHousehold();
  return `
  ${household ? `<section class="panel"><h2>הבית הפעיל: ${esc(household.name)}</h2>
    <p class="empty">כל הנתונים במסך זה שייכים לבית זה בלבד. אפשר לעבור בית מהבורר בכותרת או ליצור בית נוסף.</p></section>` : ''}
  <section class="cards">
    <div class="card">
      <div class="label">ציון בריאות הבית</div>
      <div class="value">${d.health.score}<span style="font-size:16px;color:var(--muted)">/100</span></div>
      <div class="sub">${esc(d.health.label)}</div>
      <div class="health-bar"><div style="width:${d.health.score}%;background:${healthColor}"></div></div>
    </div>
    <div class="card"><div class="label">מטלות באיחור</div><div class="value">${d.health.overdue}</div><div class="sub">ועוד ${d.health.dueSoon} קרובות</div></div>
    <div class="card"><div class="label">תקלות פתוחות</div><div class="value">${d.counts.openIncidents}</div><div class="sub">מתוך ${d.costs.incidentsCount} תקלות ביומן</div></div>
    <div class="card"><div class="label">מכשירים במעקב</div><div class="value">${d.counts.devices}</div><div class="sub">${d.expiringWarranties.length} עם אחריות שפגה/עומדת לפוג</div></div>
    <div class="card"><div class="label">סך עלויות תיקונים</div><div class="value">${fmtMoney(d.costs.totalRepairCost)}</div><div class="sub">לפי יומן התקלות</div></div>
  </section>
  <section class="panel"><h2>תזכורות חכמות</h2>${alerts}</section>
  <section class="panel"><h2>מטלות תחזוקה קרובות</h2>${upcoming}</section>`;
}

function renderDevices() {
  const f = state.filters;
  let items = state.devices;
  if (f.deviceType) items = items.filter((d) => d.type === f.deviceType);
  if (f.deviceWarranty) items = items.filter((d) => d.warranty && d.warranty.status === f.deviceWarranty);
  if (f.deviceQ) {
    const q = f.deviceQ.toLowerCase();
    items = items.filter((d) => [d.name, d.type, d.brand, d.model, d.location].join(' ').toLowerCase().includes(q));
  }
  const cards = items.length
    ? `<div class="grid">${items
        .map(
          (d) => `<article class="item-card">
            <h3>${esc(d.name)}</h3>
            <p><span class="badge info">${esc(d.type)}</span> ${warrantyBadge(d)}</p>
            <p>יצרן ודגם: ${esc([d.brand, d.model].filter(Boolean).join(' ') || '—')}</p>
            <p>מיקום: ${esc(d.location || '—')}</p>
            <p>רכישה: ${fmtDate(d.purchaseDate)} · סיום אחריות: ${fmtDate(d.warrantyEnd)}</p>
            ${d.serialNumber ? `<p>מספר סידורי: ${esc(d.serialNumber)}</p>` : ''}
            ${d.notes ? `<p>${esc(d.notes)}</p>` : ''}
            ${writeOnly(`<div class="item-actions">
              <button class="btn btn-small" data-action="edit-device" data-id="${d.id}">עריכה</button>
              <button class="btn btn-small btn-danger" data-action="delete-device" data-id="${d.id}">מחיקה</button>
            </div>`)}
          </article>`
        )
        .join('')}</div>`
    : '<p class="empty">לא נמצאו מכשירים התואמים את הסינון.</p>';

  return `
  <section class="panel">
    <div class="panel-head"><h2>מלאי מכשירים</h2>
      ${writeOnly('<button class="btn btn-primary" data-action="add-device">+ הוספת מכשיר</button>')}</div>
    <div class="toolbar">
      <input type="search" id="device-q" placeholder="חיפוש לפי שם, דגם, מיקום…" value="${esc(f.deviceQ)}">
      <select id="device-type"><option value="">כל הסוגים</option>
        ${DEVICE_TYPES.map((t) => `<option ${f.deviceType === t ? 'selected' : ''}>${t}</option>`).join('')}</select>
      <select id="device-warranty">
        <option value="">כל מצבי האחריות</option>
        <option value="active" ${f.deviceWarranty === 'active' ? 'selected' : ''}>באחריות</option>
        <option value="expiring" ${f.deviceWarranty === 'expiring' ? 'selected' : ''}>עומדת לפוג</option>
        <option value="expired" ${f.deviceWarranty === 'expired' ? 'selected' : ''}>פגה</option>
      </select>
    </div>
    ${cards}
  </section>`;
}

function renderTasks() {
  const sorted = [...state.tasks].sort((a, b) => String(a.nextDue).localeCompare(String(b.nextDue)));
  const rows = sorted.length
    ? `<div class="table-wrap"><table>
       <tr><th>מטלה</th><th>מכשיר</th><th>תדירות</th><th>מועד הבא</th><th>עדיפות</th><th>סטטוס</th><th>פעולות</th></tr>
       ${sorted
         .map((t) => {
           const usage =
             t.triggerType === 'usage'
               ? `<br><small>שימוש: ${t.currentUsage}/${t.usageThreshold} ${esc(t.usageUnit)}</small>
                  ${writeOnly(`<button class="btn btn-small" data-action="usage-task" data-id="${t.id}">+ שימוש</button>`)}`
               : '';
           return `<tr>
             <td><strong>${esc(t.title)}</strong>${t.notes ? `<br><small>${esc(t.notes)}</small>` : ''}</td>
             <td>${esc(deviceName(t.deviceId))}</td>
             <td>כל ${t.frequencyDays} ימים</td>
             <td>${fmtDate(t.nextDue)}${usage}</td>
             <td>${esc(t.priority)}</td>
             <td>${taskBadge(t)}</td>
             <td>${writeOnly(`
               <button class="btn btn-small btn-primary" data-action="complete-task" data-id="${t.id}">בוצע ✓</button>
               <button class="btn btn-small" data-action="edit-task" data-id="${t.id}">עריכה</button>
               <button class="btn btn-small btn-danger" data-action="delete-task" data-id="${t.id}">מחיקה</button>`)}
             </td></tr>`;
         })
         .join('')}</table></div>`
    : '<p class="empty">אין מטלות תחזוקה. הוסיפו מטלה ראשונה.</p>';

  return `
  <section class="panel">
    <div class="panel-head"><h2>תחזוקה מונעת ותזכורות</h2>
      ${writeOnly('<button class="btn btn-primary" data-action="add-task">+ הוספת מטלה</button>')}</div>
    <p class="empty">סימון "בוצע" מקדם אוטומטית את המועד הבא לפי התדירות ומתעד את הטיפול בהיסטוריה. מטלות מבוססות שימוש מתריעות כשמתקרבים לסף.</p>
    ${rows}
  </section>`;
}

function renderIncidents() {
  const f = state.filters;
  let items = [...state.incidents].sort((a, b) => String(b.date).localeCompare(String(a.date)));
  if (f.incidentStatus) items = items.filter((i) => i.status === f.incidentStatus);
  if (f.incidentQ) {
    const q = f.incidentQ.toLowerCase();
    items = items.filter((i) => (i.title + ' ' + i.description).toLowerCase().includes(q));
  }
  const total = items.reduce((s, i) => s + (Number(i.cost) || 0), 0);
  const rows = items.length
    ? `<div class="table-wrap"><table>
       <tr><th>תאריך</th><th>תקלה</th><th>מכשיר</th><th>סטטוס</th><th>עלות</th><th>איש מקצוע</th><th>פעולות</th></tr>
       ${items
         .map(
           (i) => `<tr>
             <td>${fmtDate(i.date)}</td>
             <td><strong>${esc(i.title)}</strong>${i.description ? `<br><small>${esc(i.description)}</small>` : ''}${i.resolution ? `<br><small>פתרון: ${esc(i.resolution)}</small>` : ''}</td>
             <td>${esc(deviceName(i.deviceId))}</td>
             <td>${incidentBadge(i.status)}</td>
             <td>${fmtMoney(i.cost)}</td>
             <td>${esc(i.technicianName || '—')}${i.technicianPhone ? `<br><small>${esc(i.technicianPhone)}</small>` : ''}</td>
             <td>${writeOnly(`
               <button class="btn btn-small" data-action="edit-incident" data-id="${i.id}">עריכה</button>
               <button class="btn btn-small btn-danger" data-action="delete-incident" data-id="${i.id}">מחיקה</button>`)}
             </td></tr>`
         )
         .join('')}</table></div>
       <p><strong>סך עלויות בתצוגה: ${fmtMoney(total)}</strong></p>`
    : '<p class="empty">לא נמצאו תקלות התואמות את הסינון.</p>';

  return `
  <section class="panel">
    <div class="panel-head"><h2>יומן תקלות ותיקונים</h2>
      ${writeOnly('<button class="btn btn-primary" data-action="add-incident">+ דיווח תקלה</button>')}</div>
    <div class="toolbar">
      <input type="search" id="incident-q" placeholder="חיפוש תקלה…" value="${esc(f.incidentQ)}">
      <select id="incident-status">
        <option value="">כל הסטטוסים</option>
        ${['פתוח', 'בטיפול', 'טופל'].map((s) => `<option ${f.incidentStatus === s ? 'selected' : ''}>${s}</option>`).join('')}
      </select>
    </div>
    ${rows}
  </section>`;
}

function renderGuides() {
  const q = state.filters.guideQ.toLowerCase();
  let items = state.guides;
  if (q) items = items.filter((g) => [g.title, g.deviceType, g.model, g.tips].join(' ').toLowerCase().includes(q));
  const cards = items.length
    ? `<div class="grid">${items
        .map(
          (g) => `<article class="item-card">
            <h3>${esc(g.title)}</h3>
            <p><span class="badge info">${esc(g.kind)}</span> <span class="badge">${esc(g.deviceType || 'כללי')}</span></p>
            ${g.model ? `<p>דגם: ${esc(g.model)}</p>` : ''}
            ${g.tips ? `<p>${esc(g.tips)}</p>` : ''}
            <div class="item-actions">
              ${g.url ? `<a class="btn btn-small btn-primary" href="${esc(g.url)}" target="_blank" rel="noopener">פתיחת מדריך</a>` : ''}
              ${writeOnly(`<button class="btn btn-small" data-action="edit-guide" data-id="${g.id}">עריכה</button>
              <button class="btn btn-small btn-danger" data-action="delete-guide" data-id="${g.id}">מחיקה</button>`)}
            </div>
          </article>`
        )
        .join('')}</div>`
    : '<p class="empty">לא נמצאו מדריכים.</p>';

  return `
  <section class="panel">
    <div class="panel-head"><h2>מאגר מדריכי יצרן ופתרון תקלות נפוצות</h2>
      ${writeOnly('<button class="btn btn-primary" data-action="add-guide">+ הוספת מדריך</button>')}</div>
    <div class="toolbar">
      <input type="search" id="guide-q" placeholder="חיפוש לפי מכשיר, דגם או תקלה…" value="${esc(state.filters.guideQ)}">
    </div>
    ${cards}
  </section>`;
}

function renderMembers() {
  const rows = state.members.length
    ? `<div class="table-wrap"><table>
       <tr><th>שם</th><th>אימייל</th><th>תפקיד</th><th>סטטוס</th><th>פעולות</th></tr>
       ${state.members
         .map(
           (m) => `<tr><td>${esc(m.name)}</td><td dir="ltr" style="text-align:right">${esc(m.email)}</td>
             <td>${esc(m.role)}</td>
             <td>${m.status === 'פעיל' ? '<span class="badge ok">פעיל</span>' : '<span class="badge warn">הוזמן</span>'}</td>
             <td>${ownerOnly(`
               <button class="btn btn-small" data-action="edit-member" data-id="${m.id}">עריכה</button>
               <button class="btn btn-small btn-danger" data-action="delete-member" data-id="${m.id}">הסרה</button>`)}
             </td></tr>`
         )
         .join('')}</table></div>`
    : '<p class="empty">אין חברי בית עדיין.</p>';

  const household = activeHousehold();
  return `
  <section class="panel">
    <div class="panel-head"><h2>שיתוף הבית עם דיירים נוספים${household ? ' – ' + esc(household.name) : ''}</h2>
      ${ownerOnly('<button class="btn btn-primary" data-action="add-member">+ הזמנת חבר בית</button>')}</div>
    <p class="empty">ההזמנה היא לבית הנוכחי בלבד${household ? ' ("' + esc(household.name) + '")' : ''}. הבעלים מזמין חבר בית לפי אימייל וקובע את תפקידו בבית זה: בעלים – הכול, דייר – צפייה ועריכה, צופה – צפייה בלבד. משתמש קיים מצטרף מיד; מוזמן חדש מקבל את התפקיד כשירשם עם אותו אימייל. התפקיד בבית אחד לא משפיע על בתים אחרים.</p>
    ${rows}
  </section>
  <section class="panel">
    <h2>ייצוא דוח היסטוריית טיפולים</h2>
    <p class="empty">שימושי בעת מכירת דירה או השכרתה – הדוח כולל מכשירים, היסטוריית טיפולים, תקלות ועלויות.</p>
    ${canWrite()
      ? `<div class="item-actions">
      <a class="btn btn-primary" href="${exportUrl('/api/export/report.csv')}">הורדת דוח CSV</a>
      <a class="btn" href="${exportUrl('/api/export/report.html')}" target="_blank" rel="noopener">דוח להדפסה / PDF</a>
    </div>`
      : '<p class="empty">ייצוא דוחות זמין לדיירים ולבעלים בלבד.</p>'}
  </section>`;
}

const RENDERERS = {
  dashboard: renderDashboard,
  devices: renderDevices,
  tasks: renderTasks,
  incidents: renderIncidents,
  guides: renderGuides,
  members: renderMembers,
};

function render() {
  document.querySelectorAll('.tab').forEach((tab) => {
    tab.classList.toggle('active', tab.dataset.view === state.view);
  });
  document.getElementById('app').innerHTML = RENDERERS[state.view]();
  bindFilters();
}

function bindFilters() {
  const bind = (id, key) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener('input', () => {
      state.filters[key] = el.value;
      const pos = el.selectionStart;
      render();
      const next = document.getElementById(id);
      if (next) {
        next.focus();
        if (pos !== null && next.setSelectionRange) next.setSelectionRange(pos, pos);
      }
    });
  };
  bind('device-q', 'deviceQ');
  bind('device-type', 'deviceType');
  bind('device-warranty', 'deviceWarranty');
  bind('incident-q', 'incidentQ');
  bind('incident-status', 'incidentStatus');
  bind('guide-q', 'guideQ');
}

/* ---------- טפסים (מודאל) ---------- */
function deviceOptions(selected) {
  return (
    '<option value="">כללי / תשתיות</option>' +
    state.devices
      .map((d) => `<option value="${d.id}" ${selected === d.id ? 'selected' : ''}>${esc(d.name)}</option>`)
      .join('')
  );
}

const FORMS = {
  device: {
    title: 'מכשיר',
    collection: 'devices',
    fields: [
      { name: 'name', label: 'שם המכשיר *', type: 'text', required: true },
      { name: 'type', label: 'סוג', type: 'select', options: DEVICE_TYPES },
      { name: 'brand', label: 'יצרן', type: 'text' },
      { name: 'model', label: 'דגם', type: 'text' },
      { name: 'location', label: 'מיקום בבית', type: 'text' },
      { name: 'purchaseDate', label: 'תאריך רכישה', type: 'date' },
      { name: 'warrantyEnd', label: 'סיום אחריות', type: 'date' },
      { name: 'serialNumber', label: 'מספר סידורי', type: 'text' },
      { name: 'notes', label: 'הערות', type: 'textarea' },
    ],
  },
  task: {
    title: 'מטלת תחזוקה',
    collection: 'tasks',
    fields: [
      { name: 'title', label: 'כותרת המטלה *', type: 'text', required: true },
      { name: 'deviceId', label: 'מכשיר', type: 'device-select' },
      { name: 'category', label: 'קטגוריה', type: 'text' },
      { name: 'frequencyDays', label: 'תדירות (ימים) *', type: 'number', required: true },
      { name: 'nextDue', label: 'מועד יעד הבא *', type: 'date', required: true },
      { name: 'priority', label: 'עדיפות', type: 'select', options: ['גבוהה', 'בינונית', 'נמוכה'] },
      { name: 'triggerType', label: 'סוג תזכורת', type: 'select', options: [{ value: 'time', label: 'לפי זמן' }, { value: 'usage', label: 'לפי שימוש' }] },
      { name: 'usageThreshold', label: 'סף שימוש (למטלת שימוש)', type: 'number' },
      { name: 'usageUnit', label: 'יחידת שימוש (למשל: הפעלות)', type: 'text' },
      { name: 'currentUsage', label: 'שימוש נוכחי', type: 'number' },
      { name: 'notes', label: 'הערות', type: 'textarea' },
    ],
  },
  incident: {
    title: 'תקלה / תיקון',
    collection: 'incidents',
    fields: [
      { name: 'title', label: 'כותרת התקלה *', type: 'text', required: true },
      { name: 'deviceId', label: 'מכשיר', type: 'device-select' },
      { name: 'date', label: 'תאריך *', type: 'date', required: true },
      { name: 'status', label: 'סטטוס', type: 'select', options: ['פתוח', 'בטיפול', 'טופל'] },
      { name: 'cost', label: 'עלות תיקון (₪)', type: 'number' },
      { name: 'technicianName', label: 'שם איש המקצוע', type: 'text' },
      { name: 'technicianPhone', label: 'טלפון איש המקצוע', type: 'tel' },
      { name: 'description', label: 'תיאור התקלה', type: 'textarea' },
      { name: 'resolution', label: 'פתרון / מה בוצע', type: 'textarea' },
    ],
  },
  guide: {
    title: 'מדריך יצרן',
    collection: 'guides',
    fields: [
      { name: 'title', label: 'כותרת המדריך *', type: 'text', required: true },
      { name: 'deviceType', label: 'סוג מכשיר', type: 'text' },
      { name: 'model', label: 'דגם', type: 'text' },
      { name: 'kind', label: 'סוג', type: 'select', options: ['PDF', 'קישור', 'טיפ'] },
      { name: 'url', label: 'קישור למדריך (PDF/אתר יצרן)', type: 'url' },
      { name: 'tips', label: 'פתרון תקלות נפוצות', type: 'textarea' },
    ],
  },
  household: {
    title: 'בית חדש',
    collection: 'households',
    fields: [
      { name: 'name', label: 'שם הבית *', type: 'text', required: true },
    ],
  },
  member: {
    title: 'חבר בית',
    collection: 'members',
    fields: [
      { name: 'name', label: 'שם *', type: 'text', required: true },
      { name: 'email', label: 'אימייל *', type: 'email', required: true },
      { name: 'role', label: 'תפקיד', type: 'select', options: ['בעלים', 'דייר', 'צופה'] },
      { name: 'status', label: 'סטטוס', type: 'select', options: ['הוזמן', 'פעיל'] },
    ],
  },
};

let modalContext = null;

function openForm(kind, item) {
  const form = FORMS[kind];
  modalContext = { kind, id: item ? item.id : null };
  document.getElementById('modal-title').textContent =
    kind === 'household' && !item ? 'יצירת בית חדש' : (item ? 'עריכת ' : 'הוספת ') + form.title;
  document.getElementById('modal-error').classList.add('hidden');
  document.getElementById('modal-fields').innerHTML = form.fields
    .map((field) => {
      const value = item ? item[field.name] ?? '' : '';
      let control;
      if (field.type === 'select') {
        const options = field.options
          .map((opt) => {
            const v = typeof opt === 'string' ? opt : opt.value;
            const label = typeof opt === 'string' ? opt : opt.label;
            return `<option value="${esc(v)}" ${String(value) === String(v) ? 'selected' : ''}>${esc(label)}</option>`;
          })
          .join('');
        control = `<select name="${field.name}">${options}</select>`;
      } else if (field.type === 'device-select') {
        control = `<select name="${field.name}">${deviceOptions(value)}</select>`;
      } else if (field.type === 'textarea') {
        control = `<textarea name="${field.name}" rows="3">${esc(value)}</textarea>`;
      } else {
        control = `<input name="${field.name}" type="${field.type}" value="${esc(value)}" ${field.required ? 'required' : ''}>`;
      }
      return `<div class="field"><label>${esc(field.label)}</label>${control}</div>`;
    })
    .join('');
  document.getElementById('modal-backdrop').classList.remove('hidden');
}

function closeForm() {
  document.getElementById('modal-backdrop').classList.add('hidden');
  modalContext = null;
}

async function submitForm(event) {
  event.preventDefault();
  if (!modalContext) return;
  const form = FORMS[modalContext.kind];
  const formData = new FormData(event.target);
  const payload = {};
  for (const field of form.fields) {
    let value = formData.get(field.name);
    if (field.type === 'number') value = value === '' || value === null ? null : Number(value);
    payload[field.name] = value;
  }
  try {
    if (modalContext.kind === 'household') {
      const data = await api('/api/households', { method: 'POST', body: { name: payload.name } });
      if (data.user) state.user = data.user;
      if (Array.isArray(data.households)) state.households = data.households;
      state.activeHouseholdId = data.activeHouseholdId;
      toast(`הבית "${data.household.name}" נוצר ואתה הבעלים שלו`);
      closeForm();
      await loadAll();
      render();
      await refreshNotifications();
      return;
    }
    if (modalContext.id) {
      await api(`/api/${form.collection}/${modalContext.id}`, { method: 'PUT', body: payload });
      toast('הפריט עודכן בהצלחה');
    } else {
      await api(`/api/${form.collection}`, { method: 'POST', body: payload });
      toast('הפריט נוסף בהצלחה');
    }
    closeForm();
    await loadAll();
    render();
    await refreshNotifications();
  } catch (err) {
    const errorEl = document.getElementById('modal-error');
    errorEl.textContent = err.message;
    errorEl.classList.remove('hidden');
  }
}

/* ---------- פעולות ---------- */
const COLLECTION_OF = { device: 'devices', task: 'tasks', incident: 'incidents', guide: 'guides', member: 'members' };

async function handleAction(action, id) {
  const [verb, kind] = action.split('-');
  try {
    if (verb === 'add') return openForm(kind, null);
    if (verb === 'edit') {
      const item = state[COLLECTION_OF[kind]].find((x) => x.id === id);
      return openForm(kind, item);
    }
    if (verb === 'delete') {
      if (!confirm('למחוק את הפריט? לא ניתן לשחזר.')) return;
      await api(`/api/${COLLECTION_OF[kind]}/${id}`, { method: 'DELETE' });
      toast('הפריט נמחק');
    } else if (action === 'complete-task') {
      await api(`/api/tasks/${id}/complete`, { method: 'POST', body: {} });
      toast('המטלה סומנה כבוצעה והמועד הבא עודכן');
    } else if (action === 'usage-task') {
      await api(`/api/tasks/${id}/usage`, { method: 'POST', body: { amount: 1 } });
      toast('השימוש עודכן');
    }
    await loadAll();
    render();
    await refreshNotifications();
  } catch (err) {
    toast(err.message);
  }
}

document.addEventListener('click', (event) => {
  const tab = event.target.closest('.tab');
  if (tab) {
    state.view = tab.dataset.view;
    render();
    return;
  }
  const button = event.target.closest('[data-action]');
  if (button) handleAction(button.dataset.action, button.dataset.id);
});

document.getElementById('modal-form').addEventListener('submit', submitForm);
document.getElementById('modal-close').addEventListener('click', closeForm);
document.getElementById('modal-cancel').addEventListener('click', closeForm);
document.getElementById('modal-backdrop').addEventListener('click', (event) => {
  if (event.target.id === 'modal-backdrop') closeForm();
});


/* ---------- עדכונים והתראות ---------- */
state.notifications = [];
state.unreadNotifications = 0;
state.notificationPreferences = { enabled: true, taskWindowDays: 7, warrantyWindowDays: 30 };
let notificationsTimer = null;

const NOTIFICATION_ICONS = {
  'task-overdue': '⏰', 'task-due-soon': '🗓️', 'task-usage': '🔧', 'task-usage-soon': '🔧',
  'warranty-expiring': '🛡️', 'warranty-expired': '🛡️', 'incident-stale': '🚨',
  'incident-new': '⚠️', 'task-completed': '✅', member: '👥',
};

function relativeNotificationTime(notification) {
  const todayIso = new Date().toISOString().slice(0, 10);
  const date = notification.date || todayIso;
  const diff = Math.round((new Date(date + 'T00:00:00Z') - new Date(todayIso + 'T00:00:00Z')) / 86400000);
  if (diff === 0) return 'היום';
  if (diff === 1) return 'מחר';
  if (diff > 1) return `בעוד ${diff} ימים`;
  if (diff === -1) return 'אתמול';
  return `לפני ${Math.abs(diff)} ימים`;
}

function updateNotificationBadge() {
  const badge = document.getElementById('notifications-badge');
  if (!badge) return;
  badge.textContent = state.unreadNotifications > 99 ? '99+' : String(state.unreadNotifications);
  badge.classList.toggle('hidden', !state.user || state.unreadNotifications === 0);
}

function notificationPermissionState() {
  if (window.AndroidBridge && window.AndroidBridge.getNotificationPermission) {
    return window.AndroidBridge.getNotificationPermission();
  }
  if (!('Notification' in window)) return 'unsupported';
  return Notification.permission;
}

function updateNotificationStatus() {
  const el = document.getElementById('notifications-status');
  const btn = document.getElementById('notifications-browser-btn');
  if (!el || !btn) return;
  const isAndroid = !!(window.AndroidBridge && window.AndroidBridge.showNotification);
  btn.textContent = isAndroid ? 'אפשר התראות בטלפון' : 'אפשר התראות בדפדפן';
  const permission = notificationPermissionState();
  el.textContent =
    permission === 'granted' ? 'התראות מערכת מופעלות במכשיר זה.'
    : permission === 'denied' ? 'התראות מערכת חסומות בהגדרות המכשיר/דפדפן. מרכז ההתראות כאן עדיין עובד.'
    : permission === 'unsupported' ? 'הדפדפן הזה לא תומך בהתראות מערכת. מרכז ההתראות כאן עדיין עובד.'
    : 'אפשר להפעיל התראות מערכת כדי לקבל עדכון גם מחוץ למסך ההתראות.';
  btn.disabled = permission === 'granted' || permission === 'unsupported';
}

function renderNotifications() {
  const list = document.getElementById('notifications-list');
  if (!list) return;
  const prefs = state.notificationPreferences;
  document.getElementById('notif-enabled').checked = !!prefs.enabled;
  document.getElementById('notif-task-days').value = prefs.taskWindowDays;
  document.getElementById('notif-warranty-days').value = prefs.warrantyWindowDays;
  updateNotificationStatus();
  if (!prefs.enabled) {
    list.innerHTML = '<p class="empty">ההתראות כבויות בהגדרות. אפשר להפעיל אותן למטה.</p>';
    return;
  }
  if (!state.notifications.length) {
    list.innerHTML = '<p class="empty">אין התראות כרגע. הבית במצב טוב!</p>';
    return;
  }
  list.innerHTML = state.notifications.map((n) => `
    <button class="notification-item severity-${esc(n.severity)} ${n.read ? '' : 'unread'}"
      type="button" data-notification-id="${esc(n.id)}" data-notification-view="${esc(n.view || 'dashboard')}">
      <span class="notification-icon" aria-hidden="true">${NOTIFICATION_ICONS[n.kind] || '🔔'}</span>
      <span class="notification-body">
        <span class="notification-title">${esc(n.title)}</span>
        <span class="notification-message">${esc(n.message)}</span>
        <span class="notification-time">${relativeNotificationTime(n)}</span>
      </span>
      ${n.read ? '' : '<span class="notification-dot" aria-label="לא נקראה"></span>'}
    </button>`).join('');
}

function shownNotificationsKey() {
  return `homefix-shown-notifications:${state.user ? state.user.id : 'guest'}`;
}
function loadShownNotifications() {
  try { return new Set(JSON.parse(localStorage.getItem(shownNotificationsKey()) || '[]')); }
  catch { return new Set(); }
}
function saveShownNotifications(set) {
  try { localStorage.setItem(shownNotificationsKey(), JSON.stringify([...set].slice(-300))); }
  catch { /* אחסון חסום */ }
}

async function showSystemNotification(notification) {
  if (window.AndroidBridge && window.AndroidBridge.showNotification) {
    window.AndroidBridge.showNotification(notification.title, notification.message, notification.id);
    return true;
  }
  if (!('Notification' in window) || Notification.permission !== 'granted') return false;
  const options = {
    body: notification.message,
    tag: notification.id,
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    dir: 'rtl',
    lang: 'he',
    data: { view: notification.view || 'dashboard' },
  };
  try {
    const registration = navigator.serviceWorker
      ? await navigator.serviceWorker.getRegistration().catch(() => null)
      : null;
    if (registration && registration.showNotification) {
      await registration.showNotification(notification.title, options);
    } else {
      new Notification(notification.title, options);
    }
    return true;
  } catch {
    return false;
  }
}

async function presentNewSystemNotifications() {
  if (!state.user || !state.notificationPreferences.enabled) return;
  if (notificationPermissionState() !== 'granted') return;
  const shown = loadShownNotifications();
  let changed = false;
  for (const notification of state.notifications) {
    if (notification.read || shown.has(notification.id)) continue;
    if (await showSystemNotification(notification)) {
      shown.add(notification.id);
      changed = true;
    }
  }
  if (changed) saveShownNotifications(shown);
}

function scheduleAndroidNotifications() {
  if (!window.AndroidBridge || !window.AndroidBridge.scheduleNotifications) return;
  const prefs = state.notificationPreferences;
  if (!prefs.enabled) {
    window.AndroidBridge.scheduleNotifications('[]');
    return;
  }
  const now = Date.now();
  const atNine = (isoDate, offsetDays) => {
    const d = new Date(isoDate + 'T09:00:00');
    d.setDate(d.getDate() + (offsetDays || 0));
    return d.getTime();
  };
  const plan = [];
  for (const task of state.tasks) {
    if (!task.nextDue) continue;
    const triggerAt = atNine(task.nextDue, 0);
    if (triggerAt > now) {
      plan.push({
        id: `task-due:${task.id}:${task.nextDue}`,
        title: `היום: ${task.title}`,
        body: `${task.title} מתוכננת להיום`,
        triggerAt, view: 'tasks',
      });
    }
    const soonAt = atNine(task.nextDue, -prefs.taskWindowDays);
    if (prefs.taskWindowDays > 0 && soonAt > now) {
      plan.push({
        id: `task-soon:${task.id}:${task.nextDue}`,
        title: `מטלה מתקרבת: ${task.title}`,
        body: `${task.title} בעוד ${prefs.taskWindowDays} ימים`,
        triggerAt: soonAt, view: 'tasks',
      });
    }
  }
  for (const device of state.devices) {
    if (!device.warrantyEnd) continue;
    const warnAt = atNine(device.warrantyEnd, -prefs.warrantyWindowDays);
    if (warnAt > now) {
      plan.push({
        id: `warranty-warn:${device.id}:${device.warrantyEnd}`,
        title: `האחריות של ${device.name} עומדת לפוג`,
        body: `האחריות של ${device.name} מסתיימת ב־${fmtDate(device.warrantyEnd)}`,
        triggerAt: warnAt, view: 'devices',
      });
    }
  }
  window.AndroidBridge.scheduleNotifications(JSON.stringify(plan.slice(0, 100)));
}

async function refreshNotifications(options = {}) {
  if (!state.user) return;
  try {
    const data = await api('/api/notifications');
    state.notifications = data.notifications || [];
    state.unreadNotifications = data.unreadCount || 0;
    state.notificationPreferences = data.preferences || state.notificationPreferences;
    updateNotificationBadge();
    renderNotifications();
    scheduleAndroidNotifications();
    if (!options.skipSystem) await presentNewSystemNotifications();
  } catch {
    /* בדיקה תקופתית לא צריכה להציף בשגיאות */
  }
}

function startNotificationPolling() {
  stopNotificationPolling();
  notificationsTimer = setInterval(() => refreshNotifications(), 60000);
}
function stopNotificationPolling() {
  if (notificationsTimer) clearInterval(notificationsTimer);
  notificationsTimer = null;
}

function initNotifications() {
  const panel = document.getElementById('notifications-panel');
  const openBtn = document.getElementById('notifications-btn');
  if (!panel || !openBtn) return;
  openBtn.addEventListener('click', async () => {
    panel.classList.remove('hidden');
    await refreshNotifications();
  });
  document.getElementById('notifications-close').addEventListener('click', () => panel.classList.add('hidden'));
  panel.addEventListener('click', (event) => {
    if (event.target === panel) panel.classList.add('hidden');
  });
  document.getElementById('notifications-list').addEventListener('click', async (event) => {
    const item = event.target.closest('[data-notification-id]');
    if (!item) return;
    const id = item.dataset.notificationId;
    const view = item.dataset.notificationView || 'dashboard';
    try {
      await api(`/api/notifications/${encodeURIComponent(id)}/read`, { method: 'POST', body: {} });
    } catch { /* ניווט עדיין אפשרי */ }
    panel.classList.add('hidden');
    state.view = view;
    await loadAll();
    render();
    await refreshNotifications({ skipSystem: true });
  });
  document.getElementById('notifications-read-all').addEventListener('click', async () => {
    try {
      await api('/api/notifications/read-all', { method: 'POST', body: {} });
      const shown = loadShownNotifications();
      state.notifications.forEach((n) => shown.add(n.id));
      saveShownNotifications(shown);
      await refreshNotifications({ skipSystem: true });
      toast('כל ההתראות סומנו כנקראו');
    } catch (err) {
      toast(err.message);
    }
  });
  document.getElementById('notifications-save-prefs').addEventListener('click', async () => {
    try {
      const data = await api('/api/notifications/preferences', {
        method: 'PUT',
        body: {
          enabled: document.getElementById('notif-enabled').checked,
          taskWindowDays: Number(document.getElementById('notif-task-days').value),
          warrantyWindowDays: Number(document.getElementById('notif-warranty-days').value),
        },
      });
      state.notificationPreferences = data.preferences;
      await refreshNotifications({ skipSystem: true });
      toast('הגדרות ההתראות נשמרו');
    } catch (err) {
      toast(err.message);
    }
  });
  document.getElementById('notifications-browser-btn').addEventListener('click', async () => {
    // מסמנים את הקיימות כ"כבר הוצגו" כדי לא להציף בהפעלה הראשונה.
    const shown = loadShownNotifications();
    state.notifications.forEach((n) => shown.add(n.id));
    saveShownNotifications(shown);
    if (window.AndroidBridge && window.AndroidBridge.requestNotificationPermission) {
      window.AndroidBridge.requestNotificationPermission();
      setTimeout(updateNotificationStatus, 800);
      toast('אם תאשר הרשאת התראות, תקבל עדכונים גם מחוץ לאפליקציה');
      return;
    }
    if (!('Notification' in window)) {
      toast('הדפדפן הזה לא תומך בהתראות מערכת');
      return;
    }
    const permission = await Notification.requestPermission().catch(() => 'denied');
    updateNotificationStatus();
    toast(permission === 'granted'
      ? 'התראות הדפדפן הופעלו'
      : 'לא ניתנה הרשאת התראות. מרכז ההתראות כאן עדיין עובד');
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refreshNotifications();
  });
  // לחיצה על התראת מערכת באנדרואיד כשהאפליקציה כבר פתוחה
  window.__homefixOpenView = (view) => {
    if (RENDERERS[view]) {
      state.view = view;
      render();
      refreshNotifications({ skipSystem: true });
    }
  };
  window.__homefixNotificationPermissionChanged = () => {
    updateNotificationStatus();
    refreshNotifications();
  };
}


/* ---------- כניסה / הרשמה / יציאה ---------- */
let authMode = 'login';

function updateChrome() {
  const user = state.user;
  const chip = document.getElementById('user-chip');
  chip.textContent = user ? `${user.name} · ${user.roleLabel}` : '';
  chip.classList.toggle('hidden', !user);
  document.getElementById('logout-btn').classList.toggle('hidden', !user);
  document.getElementById('notifications-btn').classList.toggle('hidden', !user);
  updateNotificationBadge();
  document.getElementById('main-nav').classList.toggle('hidden', !user);
  document.querySelectorAll('.export-link').forEach((link) => {
    link.classList.toggle('hidden', !canWrite());
    const base = link.getAttribute('href').split('?')[0];
    link.setAttribute('href', exportUrl(base));
  });
  // בורר בית: שם הבית הפעיל תמיד מוצג, בורר כשיש יותר מבית אחד,
  // וכפתור יצירת בית נוסף תמיד זמין למשתמש מחובר.
  const switcher = document.getElementById('household-switcher');
  if (switcher) {
    const household = activeHousehold();
    switcher.classList.toggle('hidden', !user);
    document.getElementById('household-name').textContent =
      household ? `⌂ ${household.name}` : '';
    const select = document.getElementById('household-select');
    select.innerHTML = state.households
      .map((h) => `<option value="${esc(h.id)}" ${h.id === state.activeHouseholdId ? 'selected' : ''}>${esc(h.name)}</option>`)
      .join('');
    select.classList.toggle('hidden', state.households.length <= 1);
    const notifHousehold = document.getElementById('notifications-household');
    if (notifHousehold) {
      notifHousehold.textContent = household ? `התראות של הבית הפעיל: ${household.name}` : '';
    }
  }
}

function initHouseholds() {
  const select = document.getElementById('household-select');
  const createBtn = document.getElementById('household-create-btn');
  if (select) {
    select.addEventListener('change', async () => {
      state.activeHouseholdId = select.value;
      try {
        await loadAll();
        render();
        await refreshNotifications({ skipSystem: true });
        const household = activeHousehold();
        toast(household ? `עברת לבית "${household.name}"` : 'הבית הוחלף');
      } catch (err) {
        toast(err.message);
      }
    });
  }
  if (createBtn) {
    createBtn.addEventListener('click', () => openForm('household', null));
  }
}

function showAuthScreen() {
  state.user = null;
  state.households = [];
  state.activeHouseholdId = null;
  state.notifications = [];
  state.unreadNotifications = 0;
  stopNotificationPolling();
  document.getElementById('notifications-panel').classList.add('hidden');
  updateChrome();
  document.getElementById('auth-screen').classList.remove('hidden');
  document.getElementById('app').innerHTML = '';
}

async function enterApp(authData) {
  // authData הוא תגובת auth/state: { user, households, activeHouseholdId }
  const data = authData && authData.user ? authData : { user: authData };
  state.user = data.user;
  if (Array.isArray(data.households)) state.households = data.households;
  if (data.activeHouseholdId) state.activeHouseholdId = data.activeHouseholdId;
  document.getElementById('auth-screen').classList.add('hidden');
  updateChrome();
  await loadAll();
  render();
  await refreshNotifications();
  startNotificationPolling();
  if (window.AndroidBridge && window.AndroidBridge.getPendingView) {
    const pendingView = window.AndroidBridge.getPendingView();
    if (pendingView && RENDERERS[pendingView]) {
      state.view = pendingView;
      render();
    }
  }
}

function setAuthMode(mode) {
  authMode = mode;
  const isRegister = mode === 'register';
  document.getElementById('auth-tab-login').classList.toggle('active', !isRegister);
  document.getElementById('auth-tab-register').classList.toggle('active', isRegister);
  document.getElementById('auth-name-field').classList.toggle('hidden', !isRegister);
  document.getElementById('auth-confirm-field').classList.toggle('hidden', !isRegister);
  document.getElementById('auth-submit').textContent = isRegister ? 'הרשמה וכניסה' : 'כניסה';
  document.getElementById('auth-password').autocomplete = isRegister ? 'new-password' : 'current-password';
  document.getElementById('auth-error').classList.add('hidden');
}

document.getElementById('auth-tab-login').addEventListener('click', () => setAuthMode('login'));
document.getElementById('auth-tab-register').addEventListener('click', () => setAuthMode('register'));
document.getElementById('auth-demo-fill').addEventListener('click', () => {
  setAuthMode('login');
  document.getElementById('auth-email').value = 'owner@homefix.local';
  document.getElementById('auth-password').value = 'HomeFix123!';
});

document.getElementById('auth-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const errorEl = document.getElementById('auth-error');
  errorEl.classList.add('hidden');
  const email = document.getElementById('auth-email').value.trim();
  const password = document.getElementById('auth-password').value;
  const submitBtn = document.getElementById('auth-submit');
  const submitLabel = submitBtn.textContent;
  submitBtn.disabled = true;
  submitBtn.textContent = authMode === 'register' ? 'נרשם…' : 'מתחבר…';
  try {
    let data;
    if (authMode === 'register') {
      const name = document.getElementById('auth-name').value.trim();
      const confirm = document.getElementById('auth-confirm').value;
      if (password !== confirm) throw new Error('הסיסמאות אינן תואמות');
      data = await api('/api/auth/register', { method: 'POST', body: { name, email, password } });
      toast(`ברוך הבא, ${data.user.name}! התפקיד שלך: ${data.user.roleLabel}`);
    } else {
      data = await api('/api/auth/login', { method: 'POST', body: { email, password } });
      toast(`שלום, ${data.user.name}`);
    }
    await enterApp(data);
  } catch (err) {
    errorEl.textContent = err.message;
    errorEl.classList.remove('hidden');
  } finally {
    submitBtn.disabled = false;
    submitBtn.textContent = submitLabel;
  }
});

document.getElementById('logout-btn').addEventListener('click', async () => {
  try {
    await api('/api/auth/logout', { method: 'POST', body: {} });
  } catch {
    /* גם אם ה־session כבר פג, חוזרים למסך הכניסה */
  }
  showAuthScreen();
  toast('התנתקת מהמערכת');
});

async function initApp() {
  try {
    const data = await api('/api/auth/me');
    await enterApp(data);
  } catch (err) {
    if (err.status === 401) {
      showAuthScreen();
    } else {
      document.getElementById('app').innerHTML =
        `<section class="panel"><h2>שגיאה בטעינת הנתונים</h2><p class="empty">${esc(err.message)}</p></section>`;
    }
  }
}

/* ---------- הגדרות שרת (רק באפליקציית האנדרואיד) ---------- */
function refreshServerSettings() {
  const serverApi = window.HomeFixServer;
  if (!serverApi) return;
  document.getElementById('server-settings-btn').classList.remove('hidden');
  document.getElementById('auth-server-btn').classList.remove('hidden');
  const mode = serverApi.getMode();
  document.getElementById('server-mode').value = mode;
  document.getElementById('server-url').value = serverApi.getServerUrl() || '';
  document.getElementById('server-url-field').classList.toggle('hidden', mode !== 'remote');
  document.getElementById('server-status').textContent =
    mode === 'remote'
      ? `מחובר לשרת מרוחק: ${serverApi.getServerUrl()}`
      : 'מצב מקומי: הנתונים נשמרים בטלפון בלבד';
}

function initServerSettings() {
  const serverApi = window.HomeFixServer;
  if (!serverApi) return;
  const panel = document.getElementById('server-settings-panel');
  const toggle = () => {
    refreshServerSettings();
    panel.classList.toggle('hidden');
  };
  document.getElementById('server-settings-btn').addEventListener('click', toggle);
  document.getElementById('auth-server-btn').addEventListener('click', toggle);
  document.getElementById('server-close').addEventListener('click', () => panel.classList.add('hidden'));
  document.getElementById('server-mode').addEventListener('change', (event) => {
    document.getElementById('server-url-field')
      .classList.toggle('hidden', event.target.value !== 'remote');
  });
  document.getElementById('server-save').addEventListener('click', () => {
    const errorEl = document.getElementById('server-error');
    errorEl.classList.add('hidden');
    try {
      const mode = document.getElementById('server-mode').value;
      const url = document.getElementById('server-url').value;
      serverApi.setMode(mode, url);
      panel.classList.add('hidden');
      refreshServerSettings();
      showAuthScreen();
      toast(mode === 'remote' ? 'עברת למצב שרת מרוחק — התחבר עם חשבון האתר' : 'עברת למצב מקומי בטלפון');
    } catch (err) {
      errorEl.textContent = err.message;
      errorEl.classList.remove('hidden');
    }
  });
  refreshServerSettings();
}

initNotifications();
initHouseholds();
initServerSettings();

initApp();

/* ---------- PWA: רישום Service Worker וכפתור התקנה ---------- */
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {
      /* בלי HTTPS/localhost הדפדפן לא יאפשר SW – האתר ממשיך לעבוד רגיל */
    });
  });
}

(function initInstallPrompt() {
  const btn = document.getElementById('install-app-btn');
  const help = document.getElementById('install-help');
  if (!btn || !help) return;
  const isStandalone =
    window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  if (isStandalone) return; // כבר מותקנת – אין צורך בכפתור

  let deferredPrompt = null;
  btn.classList.remove('hidden');

  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    deferredPrompt = event;
    btn.classList.remove('hidden');
  });

  btn.addEventListener('click', async () => {
    if (deferredPrompt) {
      deferredPrompt.prompt();
      const choice = await deferredPrompt.userChoice.catch(() => null);
      deferredPrompt = null;
      if (choice && choice.outcome === 'accepted') {
        btn.classList.add('hidden');
        help.classList.add('hidden');
      }
    } else {
      // אין הנחיית התקנה אוטומטית (למשל iOS או HTTP ברשת הבית) – מסבירים ידנית
      help.classList.toggle('hidden');
    }
  });

  window.addEventListener('appinstalled', () => {
    btn.classList.add('hidden');
    help.classList.add('hidden');
    toast('HomeFix הותקנה בהצלחה');
  });

  document.getElementById('install-help-close').addEventListener('click', () => {
    help.classList.add('hidden');
  });
})();
