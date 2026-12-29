import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../_worker.js';
import { crypt, database, decode, sample, userscript } from './helpers.mjs';

const base = 'https://worker.test/compat';
const secret = 'test-only-transport';
const device = 'd'.repeat(43);
const record = { id: 'account', url: 'https://example.com/', cookies: [sample({ value: 'other' })] };

// Send the real userscript's requests to an isolated Worker. Faults and racing
// writes are injected between the preflight, record lookup and final write.
function setup({ permissions, intercept } = {}) {
  const env = { COOKIE_DB: database(), PATH_SECRET: 'compat', ADMIN_PASSWORD: 'test-admin', TRANSPORT_SECRET: secret };
  if (permissions) env.DEVICE_TOKENS = JSON.stringify([{ token: device, records: [record.id], permissions }]);
  const requests = [];
  const request = async (path, data) => worker.fetch(new Request(base + path, data), env);
  const seed = async () => {
    const body = JSON.stringify(await crypt(secret, record));
    assert.equal((await request('/send-cookies', { method: 'POST', body })).status, 200);
  };
  const client = userscript({ initial: [sample({ value: 'client' })], gmRequest(options) {
    const { url, method, headers, data: body } = options;
    const path = url.slice(base.length);
    const entry = { method, path };
    requests.push(entry);
    (async () => {
      if (await intercept?.(path, options, seed)) return;
      const response = await request(path, { method, headers, body });
      entry.status = response.status;
      options.onload({ status: response.status, responseText: await response.text(), finalUrl: url });
    })().catch(options.onerror);
    return { abort() { options.onabort?.(); } };
  } });
  client.saved.set('cookie_share_custom_url', base);
  if (permissions) client.saved.set('cookie_share_device_token', device);
  else client.saved.set('cookie_share_transport_secret', secret);
  client.context.console = { error() {} };
  const send = () => client.subject.api.sendCookies(record.id, base, client.subject.getTransportSecret());
  const read = () => request('/receive-cookies/' + record.id);
  return { ...client, env, seed, send, read, requests };
}

test('probe timeout stops the send, then a fresh probe and conditional create protect a racing record', async () => {
  let probes = 0;
  const c = setup({ async intercept(path, options, seed) {
    if (path === '/capabilities' && ++probes === 1) { options.ontimeout(); return true; }
    if (path === '/send-cookies') await seed();
  } });
  await assert.rejects(c.send(), /capabilities/);
  assert.deepEqual(c.requests.map(r => r.path), ['/capabilities']);
  await assert.rejects(c.send(), { status: 409 });
  assert.equal(probes, 2);
  assert.equal((await decode(await c.read(), secret)).cookies[0].value, 'other');
});

test('network errors, aborts, invalid capabilities and 5xx never become a cached legacy backend', async () => {
  for (const fail of [
    o => o.onerror(), o => o.onabort(), o => o.onload({ status: 503, responseText: '{}' }),
    o => o.onload({ status: 200, responseText: 'invalid' }),
    o => o.onload({ status: 200, responseText: '{"success":true,"protocolVersions":[]}' }),
  ]) {
    let probes = 0;
    const c = setup({ permissions: ['read'], intercept(path, options) {
      if (path === '/capabilities' && ++probes === 1) { fail(options); return true; }
    } });
    const list = () => c.subject.api.requestEncryptedJson({ method: 'GET', url: base + '/list-cookies-by-host/example.com' });
    await assert.rejects(list(), /capabilities/);
    assert.equal((await list()).success, true);
    assert.equal((await list()).success, true);
    assert.equal(probes, 2);
  }
});

test('a legacy probe response cannot discard a revision returned by the record lookup', async () => {
  const c = setup({ async intercept(path, options, seed) {
    if (path === '/capabilities') { options.onload({ status: 404, responseText: '' }); return true; }
    if (path === '/send-cookies') await seed();
  } });
  await c.seed();
  await assert.rejects(c.send(), { status: 409 });
  assert.equal((await decode(await c.read(), secret)).revision, 2);
});

test('a conditional backend must supply a revision before overwrite', async () => {
  const c = setup({ async intercept(path, options) {
    if (!path.startsWith('/receive-cookies/')) return;
    const envelope = await crypt(secret, { success: true, ...record });
    options.onload({ status: 200, responseText: JSON.stringify(envelope) });
    return true;
  } });
  await assert.rejects(c.send(), /Invalid data format/);
  assert.equal(c.requests.some(r => r.method === 'POST'), false);
});

test('a write-only token can create a new record but cannot overwrite without reading it', async () => {
  const c = setup({ permissions: ['write'] });
  assert.equal((await c.send()).success, true);
  await assert.rejects(c.send(), { status: 409 });
});

for (const [mode, permissions, expected] of [
  ['token with delete permission', ['read', 'delete'], 200],
  ['read-only token', ['read'], 403],
  ['legacy shared secret', undefined, 200],
]) {
  test('cloud delete button honors ' + mode, async () => {
    const c = setup({ permissions });
    await c.seed();
    if (permissions) c.env.REQUIRE_CLIENT_AUTH = 'true';
    const button = { dataset: { id: record.id, source: 'cloud' } };
    const { ui, notification } = c.subject;
    let refreshed = false;
    ui.confirmDelete = async () => true;
    ui.showCookieList = () => { refreshed = true; };
    notification.show = () => {};
    ui.attachButtonListeners({ querySelectorAll: sel => sel === '.cookie-share-delete' ? [button] : [] });
    await button.onclick();
    assert.deepEqual(c.requests.filter(r => r.method === 'DELETE').map(r => r.status), [expected]);
    assert.equal(refreshed, expected === 200);
    const remaining = c.env.COOKIE_DB.raw.prepare('SELECT COUNT(*) AS n FROM cookie_records').get().n;
    assert.equal(remaining, expected === 200 ? 0 : 1);
  });
}
