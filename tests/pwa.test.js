'use strict';
/* בדיקות PWA: manifest, אייקונים, service worker והגשה מהשרת */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Store } = require('../src/store');
const { createServer } = require('../src/app');

const publicDir = path.join(__dirname, '..', 'public');
let server;
let base;
let tmpDir;

test.before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'homefix-pwa-test-'));
  const store = new Store(path.join(tmpDir, 'homefix.db'), path.join(__dirname, '..', 'data', 'seed.json'));
  server = createServer({ store, publicDir });
  await new Promise((resolve) => server.listen(0, resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function pngSize(filePath) {
  const buf = fs.readFileSync(filePath);
  assert.deepEqual([...buf.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'חתימת PNG');
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

test('manifest תקין עם כל שדות החובה להתקנה', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(publicDir, 'manifest.webmanifest'), 'utf8'));
  assert.match(manifest.name, /HomeFix/);
  assert.equal(manifest.short_name, 'HomeFix');
  assert.equal(manifest.lang, 'he');
  assert.equal(manifest.dir, 'rtl');
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.start_url, '/');
  assert.ok(manifest.theme_color);
  assert.ok(manifest.background_color);
  const sizes = manifest.icons.map((i) => i.sizes);
  assert.ok(sizes.includes('192x192'));
  assert.ok(sizes.includes('512x512'));
  assert.ok(manifest.icons.some((i) => i.purpose === 'maskable'));
  for (const icon of manifest.icons) {
    assert.equal(icon.type, 'image/png');
    assert.ok(fs.existsSync(path.join(publicDir, icon.src)), `אייקון קיים: ${icon.src}`);
  }
});

test('האייקונים הם PNG אמיתיים בגדלים המוצהרים', () => {
  assert.deepEqual(pngSize(path.join(publicDir, 'icons', 'icon-192.png')), { width: 192, height: 192 });
  assert.deepEqual(pngSize(path.join(publicDir, 'icons', 'icon-512.png')), { width: 512, height: 512 });
  assert.deepEqual(pngSize(path.join(publicDir, 'icons', 'maskable-512.png')), { width: 512, height: 512 });
  assert.deepEqual(pngSize(path.join(publicDir, 'icons', 'apple-touch-icon.png')), { width: 180, height: 180 });
});

test('service worker: precache, network-first ל־API ו־fallback offline', () => {
  const sw = fs.readFileSync(path.join(publicDir, 'sw.js'), 'utf8');
  assert.match(sw, /addEventListener\('install'/);
  assert.match(sw, /addEventListener\('activate'/);
  assert.match(sw, /addEventListener\('fetch'/);
  assert.match(sw, /\/api\//);
  assert.match(sw, /offline\.html/);
  assert.match(sw, /manifest\.webmanifest/);
  assert.ok(fs.existsSync(path.join(publicDir, 'offline.html')));
});

test('השרת מגיש manifest/SW/אייקונים עם MIME ו־headers נכונים', async () => {
  const manifestRes = await fetch(base + '/manifest.webmanifest');
  assert.equal(manifestRes.status, 200);
  assert.match(manifestRes.headers.get('content-type'), /application\/manifest\+json/);
  const manifest = await manifestRes.json();
  assert.equal(manifest.display, 'standalone');

  const swRes = await fetch(base + '/sw.js');
  assert.equal(swRes.status, 200);
  assert.match(swRes.headers.get('content-type'), /text\/javascript/);
  assert.match(swRes.headers.get('cache-control'), /no-store/);
  assert.equal(swRes.headers.get('service-worker-allowed'), '/');

  for (const iconPath of ['/icons/icon-192.png', '/icons/icon-512.png', '/icons/apple-touch-icon.png']) {
    const res = await fetch(base + iconPath);
    assert.equal(res.status, 200, iconPath);
    assert.match(res.headers.get('content-type'), /image\/png/);
    await res.arrayBuffer();
  }
});

test('דף הבית כולל קישור manifest, meta להתקנה וכפתור התקנה', async () => {
  const res = await fetch(base + '/');
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /rel="manifest"/);
  assert.match(html, /name="theme-color"/);
  assert.match(html, /apple-touch-icon/);
  assert.match(html, /mobile-web-app-capable/);
  assert.match(html, /id="install-app-btn"/);
  assert.match(html, /viewport-fit=cover/);

  const appJs = fs.readFileSync(path.join(publicDir, 'app.js'), 'utf8');
  assert.match(appJs, /serviceWorker\.register\('\/sw\.js'\)/);
  assert.match(appJs, /beforeinstallprompt/);
});
