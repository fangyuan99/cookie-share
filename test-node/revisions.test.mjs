import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import worker from '../_worker.js';
import { database, crypt, decode, sample } from './helpers.mjs';

const url = 'https://example.com/';
function fixture() {
  const env = { PATH_SECRET: 'p', TRANSPORT_SECRET: 'client', ADMIN_PASSWORD: 'admin', COOKIE_DB: database() };
  async function call(path, method = 'GET', body) {
    const admin = path.startsWith('/admin/');
    const secret = admin ? env.ADMIN_PASSWORD : env.TRANSPORT_SECRET;
    return worker.fetch(new Request('https://worker.test/p' + path, {
      method, headers: admin ? { 'X-Admin-Password': secret } : {},
      body: body === undefined ? undefined : JSON.stringify(await crypt(secret, body)),
    }), env);
  }
  const save = (id, value, options) => call('/send-cookies', 'POST', { id, url, cookies: [sample({ value })], ...options });
  const read = async id => decode(await call('/receive-cookies/' + id), env.TRANSPORT_SECRET);
  return { env, call, save, read };
}

test('deleted record revisions stay retired after a restart, import and legacy recreation', async () => {
  const { env, call, save, read } = fixture();
  const db = env.COOKIE_DB.raw;
  db.exec(readFileSync(new URL('../migrations/0001_init.sql', import.meta.url), 'utf8'));
  db.prepare('INSERT INTO cookie_records VALUES (?,?,?,?,?,?)').run(
    'A', url, 'example.com', JSON.stringify([sample()]), '2025-01-01', '2025-01-01');
  assert.equal((await read('A')).revision, 1);
  assert.equal((await save('A', 'edit', { expectedRevision: 1 })).status, 200);
  const old = await read('A');
  assert.equal(old.revision, 2);
  for (let i = 0; i < 2; i++) assert.equal((await call('/delete', 'DELETE', { key: 'A' })).status, 200);
  assert.equal((await call('/receive-cookies/A')).status, 404);
  env.COOKIE_DB = { ...env.COOKIE_DB }; // new isolate with the same storage
  assert.equal((await call('/admin/import-all', 'POST', {
    records: [{ id: 'A', url, cookies: [sample({ value: 'imported' })], revision: 1 }],
  })).status, 200);
  assert.equal((await read('A')).revision, 3);
  assert.equal((await save('A', 'stale', { expectedRevision: old.revision })).status, 409);
  assert.equal((await read('A')).cookies[0].value, 'imported');
  assert.equal((await call('/admin/delete?key=A', 'DELETE')).status, 200);
  assert.equal((await save('A', 'legacy')).status, 200);
  assert.equal((await read('A')).revision, 4);
  assert.equal((await save('A', 'legacyOverwrite')).status, 200);
  assert.equal((await read('A')).revision, 5);
  await save('B', 'fresh', { createOnly: true });
  assert.equal((await read('B')).revision, 1);
});

test('a stale edit cannot overwrite a newly created record of the same name', async () => {
  const { call, save, read } = fixture();
  await save('A', 'old');
  const old = await read('A');
  await call('/delete', 'DELETE', { key: 'A' });
  assert.equal((await save('A', 'new', { createOnly: true })).status, 200);
  assert.equal((await save('A', 'stale', { expectedRevision: old.revision })).status, 409);
  assert.equal((await read('A')).cookies[0].value, 'new');
});

test('deletion and retiring its revision roll back together', async t => {
  const { env, call, save, read } = fixture();
  await save('A', 'before');
  t.mock.method(console, 'error', () => {});
  const db = env.COOKIE_DB.raw;
  db.exec("CREATE TRIGGER fail_delete BEFORE DELETE ON cookie_records BEGIN SELECT RAISE(ABORT, 'test'); END");
  assert.equal((await call('/delete', 'DELETE', { key: 'A' })).status, 500);
  assert.equal((await read('A')).cookies[0].value, 'before');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM cookie_revision_history').get().n, 0);
});

test('admin updates capture one form, serialize edits, preserve conflicts and clear saved revisions', async () => {
  const { env, call, save, read } = fixture();
  await save('A', 'old');
  await save('B', 'untouched');
  const html = await (await call('/admin')).text();
  const fields = {
    updateId: { value: 'A', focus() {} }, updateUrl: { value: url + 'original' },
    updateCookies: { value: JSON.stringify([sample({ value: 'editA' })]) },
    updateForm: { reset() { this.resets++; }, resets: 0 },
    themeSelect: { addEventListener() {} },
  };
  const ui = vm.createContext({
    document: {
      getElementById: id => fields[id], querySelector: () => ({ click() {} }),
      querySelectorAll: () => [], addEventListener() {},
    },
    TextEncoder, TextDecoder, localStorage: { getItem() { return null; } },
  });
  vm.runInContext(html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1], ui);
  const requests = [];
  const errors = [];
  ui.loadCookies = async () => {};
  ui.setStatus = () => {};
  ui.showError = e => errors.push(e.message);
  ui.requestEncryptedJson = async (path, options = {}) => {
    requests.push(path);
    const response = await call(path, options.method, options.body);
    if (!response.ok) throw new Error(String(response.status));
    return decode(response, env.ADMIN_PASSWORD);
  };
  const submit = () => ui.updateCookie({ preventDefault() {} });
  const pending = submit();
  assert.equal(fields.updateForm.inert, true);
  fields.updateId.value = 'B';
  fields.updateUrl.value = url + 'changed';
  fields.updateCookies.value = '[]';
  await Promise.all([submit(), ui.loadForEdit('B'), pending]);
  assert.deepEqual(requests, ['/admin/record/A', '/admin/update']);
  assert.deepEqual(errors, []);
  assert.equal((await read('A')).cookies[0].value, 'editA');
  assert.equal((await read('A')).url, url + 'original');
  assert.equal((await read('B')).cookies[0].value, 'untouched');
  assert.equal(fields.updateForm.inert, false);

  await ui.loadForEdit('A');
  await save('A', 'concurrent');
  await submit();
  assert.deepEqual(errors, ['409']);
  assert.equal(fields.updateForm.inert, false);
  assert.equal(fields.updateForm.resets, 1);
  assert.equal((await read('A')).cookies[0].value, 'concurrent');
  await ui.loadForEdit('A');
  await submit();
  assert.equal(fields.updateForm.resets, 2);
  assert.ok(vm.runInContext('editId === null && editRevision === null', ui));
});
