import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import worker from '../_worker.js';
import { crypt, database, sample } from './helpers.mjs';

const origin = 'https://worker.test';
const backupPassword = 'example-backup-password';
const record = (i) => ({ id: 'rec' + i, url: 'https://example.com/', cookies: [sample()] });

// Execute the HTML's own export/import functions, including the real session
// protocol. Stub the browser UI, file download, and the final table refresh.
async function adminPage() {
  const env = { PATH_SECRET: 'p', ADMIN_PASSWORD: 'test-admin', TRANSPORT_SECRET: 'transport', COOKIE_DB: database() };
  const html = await (await worker.fetch(new Request(origin + '/p/admin'), env)).text();
  const login = await worker.fetch(new Request(origin + '/p/admin/login', {
    method: 'POST', body: JSON.stringify({ password: env.ADMIN_PASSWORD }),
  }), env);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const fields = { importFile: { files: [] }, importAll: {}, themeSelect: { addEventListener() {} }, status: {} };
  const imports = [];
  const prompts = [];
  const page = vm.createContext({
    TextEncoder, TextDecoder, crypto, Blob, AbortSignal, btoa, atob,
    localStorage: { getItem() {} },
    URL: { createObjectURL(blob) { fields.importFile.files = [blob]; return 'blob:backup'; }, revokeObjectURL() {} },
    window: {
      prompt: () => backupPassword,
      confirm: (text) => { prompts.push(text); return true; },
    },
    document: {
      getElementById: (id) => fields[id], addEventListener() {}, querySelectorAll: () => [],
      createElement: () => ({ click() {}, remove() {} }), body: { appendChild() {} },
    },
    credentials: await login.json(),
    async fetch(path, init) {
      if (path === '/p/admin/import-all') {
        imports.push(Buffer.byteLength(init.body));
        if (imports.length === page.failAt) return Response.json({ message: 'interrupted' }, { status: 503 });
      }
      return worker.fetch(new Request(origin + path, { ...init, headers: { ...init.headers, cookie } }), env);
    },
  });
  vm.runInContext(html.match(/<script[^>]*>([\s\S]*?)<\/script>/)[1], page);
  vm.runInContext('adminPassword = credentials.encryptionSecret; csrfToken = credentials.csrfToken;', page);
  page.loadCookies = async () => {};
  const db = env.COOKIE_DB.raw;
  const count = () => db.prepare('SELECT COUNT(*) AS n FROM cookie_records').get().n;
  async function selectLegacy(records) {
    const data = await crypt(backupPassword, { version: 1, records });
    fields.importFile.files = [new Blob([JSON.stringify(data)])];
  }
  return { db, page, fields, imports, prompts, count, selectLegacy };
}

test('admin export of six large records round-trips as one v2 backup with bounded import requests', async () => {
  const { db, page, fields, imports, count } = await adminPage();
  const cookies = Array.from({ length: 300 }, (_, i) => sample({ name: 'n' + i, value: 'a'.repeat(3500) }));
  const insert = db.prepare('INSERT INTO cookie_records (id,url,host,cookies_json,created_at,updated_at) VALUES (?,?,?,?,?,?)');
  for (let i = 0; i < 6; i++) {
    cookies[0].value = 'record' + i;
    insert.run('rec' + i, 'https://example.com/', 'example.com', JSON.stringify(cookies), '2025-01-01', '2025-01-01');
  }
  await page.exportAll();
  const file = fields.importFile.files[0];
  assert.ok(file.size > 8 * 1024 * 1024);
  assert.equal(JSON.parse(await file.text()).backupVersion, 2);
  db.exec('DELETE FROM cookie_records');
  await page.importAll();
  assert.equal(imports.length, 2);
  assert.ok(imports.every(size => size <= 8 * 1024 * 1024));
  assert.equal(count(), 6);
  for (const row of db.prepare('SELECT id, cookies_json FROM cookie_records').all()) {
    const restored = JSON.parse(row.cookies_json);
    assert.equal(restored.length, 300);
    assert.equal(restored[0].value, 'record' + row.id.slice(3));
    assert.equal(restored[299].value, cookies[299].value);
  }
});

test('small legacy backup stays atomic, and rejecting confirmation sends nothing', async () => {
  const { page, imports, selectLegacy, count } = await adminPage();
  await selectLegacy([record(1), record(2)]);
  page.window.confirm = () => false;
  await page.importAll();
  assert.equal(imports.length, 0);
  page.window.confirm = () => true;
  await page.importAll();
  assert.equal(imports.length, 1);
  assert.equal(count(), 2);
});

test('a failed import reports confirmed rows and resumes the same file at its first unconfirmed batch', async () => {
  const { db, page, fields, prompts, imports, selectLegacy, count } = await adminPage();
  await selectLegacy(Array.from({ length: 41 }, (_, i) => record(i)));
  page.failAt = 2;
  await assert.rejects(page.importAll(), /已确认 40 条.*第 2 批.*interrupted/);
  assert.equal(count(), 40);
  assert.equal(fields.importAll.disabled, false);
  assert.equal(fields.importFile.disabled, false);
  const before = db.prepare('SELECT revision FROM cookie_records WHERE id=?').get('rec0').revision;
  await page.importAll();
  assert.match(prompts.at(-1), /第 2 批继续/);
  assert.equal(imports.length, 3);
  assert.equal(count(), 41);
  assert.equal(db.prepare('SELECT revision FROM cookie_records WHERE id=?').get('rec0').revision, before);
});

test('import preflight measures UTF-8 bytes and rejects an oversized single record before any request', async () => {
  const { page, imports } = await adminPage();
  const large = { text: '字'.repeat(1100000) };
  assert.equal(page.planImport([large, large]).length, 2);
  assert.throws(() => page.planImport([record(1), { text: large.text + large.text }]), /单条记录/);
  assert.equal(imports.length, 0);
});
