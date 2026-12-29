import test from 'node:test';
import assert from 'node:assert/strict';
import { sample, userscript } from './helpers.mjs';

const partitionKey = { topLevelSite: 'https://example.com', hasCrossSiteAncestor: true };

// The write completes in the browser, but the script manager loses its callback.
async function interruptWrite(client, incoming) {
  const { GM_cookie } = client.context;
  const original = GM_cookie.set;
  GM_cookie.set = details => original(details, () => {});
  client.context.setTimeout = fn => setTimeout(fn, 10);
  try {
    await assert.rejects(client.subject.cookieManager.replaceAll([incoming]), e => e.uncertain === true);
  } finally {
    GM_cookie.set = original;
    client.context.setTimeout = setTimeout;
  }
  assert.ok(client.cookies().some(c => c.value === incoming.value));
}

test('manual recovery removes a partial write on a new path and partition after reload', async () => {
  const before = userscript({ initial: [sample({ value: 'previous' })] });
  await interruptWrite(before, sample({ value: 'partial-write', path: '/team', partitionKey }));
  const key = before.subject.cookieManager.backupKey();
  const raw = before.saved.get(key);
  assert.ok(!raw.includes('partial-write'), 'do not persist incoming cookie values');
  const after = userscript({ initial: [...before.cookies(), sample({ name: 'new', path: '/team', value: 'unrelated' })] });
  after.saved.set(key, raw);
  await after.subject.cookieManager.restoreBackup();
  assert.deepEqual(after.cookies().map(c => c.value).sort(), ['previous', 'unrelated']);
  assert.ok(after.calls.some(([method, d]) => method === 'delete' && d.url === 'https://example.com/team' &&
    d.partitionKey?.topLevelSite === partitionKey.topLevelSite && d.partitionKey.hasCrossSiteAncestor));
  assert.equal(after.saved.has(key), false);
});

test('failed recovery never overwrites the original snapshot and can be retried', async () => {
  let rejectDelete = false;
  const client = userscript({ failDelete: () => rejectDelete });
  const manager = client.subject.cookieManager;
  await interruptWrite(client, sample({ path: '/team', value: 'partial' }));
  const raw = client.saved.get(manager.backupKey());
  let writes = 0;
  const save = client.context.GM_setValue;
  client.context.GM_setValue = (...args) => { writes++; return save(...args); };
  rejectDelete = true;
  await assert.rejects(manager.restoreBackup(), /delete denied/);
  assert.equal(writes, 0);
  assert.equal(client.saved.get(manager.backupKey()), raw);
  rejectDelete = false;
  await manager.restoreBackup();
  assert.deepEqual(client.cookies(), []);
});

test('recovery preserves the snapshot if an explicit partition cannot be read', async () => {
  let unsupported = false;
  const client = userscript({ failList: details => unsupported && Boolean(details.partitionKey?.topLevelSite) });
  const manager = client.subject.cookieManager;
  await interruptWrite(client, sample({ path: '/team', partitionKey }));
  unsupported = true;
  await assert.rejects(manager.restoreBackup(), /list denied/);
  assert.ok(client.saved.has(manager.backupKey()));
  assert.ok(!client.calls.some(([method]) => method === 'delete'));
});

test('recovery stops before an ambiguous same-name URL deletion', async () => {
  const client = userscript();
  const manager = client.subject.cookieManager;
  await interruptWrite(client, sample({ path: '/team' }));
  client.addCookie(sample({ path: '/team', domain: '.example.com', hostOnly: false }));
  await assert.rejects(manager.restoreBackup(), /shares the same name/);
  assert.ok(client.saved.has(manager.backupKey()));
  assert.ok(!client.calls.some(([method]) => method === 'delete'));
});

test('an empty second clear keeps the usable recovery snapshot', async () => {
  const client = userscript({ initial: [sample({ value: 'original' })] });
  const manager = client.subject.cookieManager;
  await manager.clearAll();
  const raw = client.saved.get(manager.backupKey());
  await manager.clearAll();
  assert.equal(client.saved.get(manager.backupKey()), raw);
  await manager.restoreBackup();
  assert.deepEqual(client.cookies().map(c => c.value), ['original']);
});

test('v1 recovery backups still restore using the current URL and saved paths', async () => {
  const client = userscript({ initial: [sample({ name: 'replacement' })] });
  const manager = client.subject.cookieManager;
  client.saved.set(manager.backupKey(), JSON.stringify({
    version: 1, url: 'https://example.com', createdAt: Date.now(), cookies: [sample({ path: '/legacy' })],
  }));
  await manager.restoreBackup();
  assert.deepEqual(client.cookies().map(c => [c.name, c.path]), [['session', '/legacy']]);
  assert.equal(client.saved.has(manager.backupKey()), false);
});

test('page rewrites cannot mask Secure, SameSite or session mismatches', async () => {
  const expected = sample({ httpOnly: false, sameSite: 'strict' });
  const expirationDate = Date.now() / 1000 + 3600;
  for (const change of [{ secure: false }, { sameSite: 'lax' }, { session: false, expirationDate }]) {
    const client = userscript({ initial: [{ ...expected, value: 'page', ...change }] });
    await assert.rejects(client.subject.cookieManager.verify([expected]), /verification failed/);
  }
  const client = userscript({ initial: [expected] });
  await assert.rejects(client.subject.cookieManager.verify([{ ...expected, session: false, expirationDate }]), /verification failed/);
  await client.subject.cookieManager.verify([{ ...expected, value: 'before' }]);
});
