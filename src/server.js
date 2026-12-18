'use strict';
/**
 * HomeFix – נקודת כניסה.
 * הרצה: npm start   (ברירת מחדל: http://localhost:3000)
 * דרישה: Node.js 22.5+ (מומלץ 24 LTS) עבור node:sqlite.
 * משתני סביבה:
 *   PORT                 פורט השרת (בענן מוגדר אוטומטית)
 *   HOST                 כתובת האזנה (ברירת מחדל 0.0.0.0)
 *   HOMEFIX_DB_FILE      נתיב מסד ה-SQLite (ברירת מחדל data/homefix.db)
 *   HOMEFIX_DATA_FILE    נתיב db.json ישן (תאימות לאחור; ייובא ל-SQLite)
 *   HOMEFIX_TRUST_PROXY  1 מאחורי reverse proxy של ענן (cookie Secure)
 *   HOMEFIX_CORS_ORIGINS רשימת Origin מותרים ללקוחות API (פסיקים)
 */
const path = require('path');
const os = require('os');
const { Store } = require('./store');
const { createServer } = require('./app');

const rootDir = path.join(__dirname, '..');
const seedFile = path.join(rootDir, 'data', 'seed.json');
const publicDir = path.join(rootDir, 'public');
const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '0.0.0.0';

// HOMEFIX_DB_FILE קודם; HOMEFIX_DATA_FILE הישן עדיין נתמך ומצביע על
// קובץ ה-JSON שייובא ל-SQLite בהפעלה הראשונה.
const dbFile =
  process.env.HOMEFIX_DB_FILE ||
  process.env.HOMEFIX_DATA_FILE ||
  path.join(rootDir, 'data', 'homefix.db');
const legacyJsonFile = process.env.HOMEFIX_DB_FILE
  ? process.env.HOMEFIX_DATA_FILE || path.join(path.dirname(process.env.HOMEFIX_DB_FILE), 'db.json')
  : undefined;

const store = new Store(dbFile, seedFile, { legacyJsonFile });
const server = createServer({ store, publicDir });

function localNetworkAddresses() {
  const addresses = [];
  for (const interfaces of Object.values(os.networkInterfaces())) {
    for (const iface of interfaces || []) {
      if (iface.family === 'IPv4' && !iface.internal) addresses.push(iface.address);
    }
  }
  return addresses;
}

server.listen(port, host, () => {
  console.log(`HomeFix פועל בכתובת http://localhost:${port}`);
  for (const address of localNetworkAddresses()) {
    console.log(`מהטלפון (אותו Wi-Fi): http://${address}:${port}`);
  }
  console.log(`מסד נתונים SQLite: ${store.dbFile} (סכמה גרסה ${store.schemaVersion()})`);
  if (store.migratedFromJson) {
    console.log(
      `יובאו נתונים מקובץ JSON ישן (${store.migratedFromJson.from}); ` +
        `הקובץ גובה ל-${store.migratedFromJson.backup}`
    );
  }
});

let shuttingDown = false;
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`מתקבל ${signal} – סוגר שרת ומסד נתונים…`);
    server.close(() => {
      store.close();
      process.exit(0);
    });
    // לא נתקעים על חיבורים פתוחים בעת כיבוי בענן
    setTimeout(() => {
      try { store.close(); } catch { /* כבר סגור */ }
      process.exit(0);
    }, 5000).unref();
  });
}
