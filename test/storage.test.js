import assert from 'node:assert/strict';
import { test } from 'node:test';
import 'fake-indexeddb/auto';
import { DB_VERSION, SUPERSEDED, isClosing, openDb } from '../src/core/db.js';
import { createHistory } from '../src/core/history.js';
import { PENDING_TTL_MS } from '../src/core/reconcile.js';
import { DEFAULTS, createSettings, followSetting, onSettingChange } from '../src/core/settings.js';

let n = 0;
const fresh = () => openDb({ name: `test-${++n}` });

/** Read one stored message directly, as the store holds it. */
const stored = (db, id) =>
  new Promise((resolve, reject) => {
    const req = db.transaction('messages').objectStore('messages').get(id);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

const msg = (over) => ({
  id: '1',
  roomID: '1',
  mTime: '100',
  user: 'alice',
  toUser: '',
  kind: 'public',
  avatar: 'a.gif',
  color: '#000',
  size: '12px',
  family: 'verdana',
  text: 'hi',
  ircFlag: '0',
  lineBreakFlag: '0',
  receivedAt: 1,
  ...over,
});

test('opens at version 6 with every store and index', async () => {
  const db = await fresh();
  assert.equal(db.version, DB_VERSION);
  assert.equal(DB_VERSION, 6);
  assert.deepEqual([...db.objectStoreNames].sort(), ['avatars', 'images', 'messages', 'seenUsers', 'settings', 'tags']);
  assert.equal(db.transaction('avatars').objectStore('avatars').keyPath, 'name');
  const seen = db.transaction('seenUsers').objectStore('seenUsers');
  assert.equal(seen.keyPath, 'uuID');
  assert.deepEqual([...seen.indexNames], ['at']);
  const t = db.transaction(['messages', 'images', 'tags'], 'readonly');
  const messages = t.objectStore('messages');
  assert.equal(messages.keyPath, 'id');
  assert.deepEqual([...messages.indexNames].sort(), [
    'mTime',
    'receivedAt',
    'roomID',
    'roomID_orderKey',
    'user',
  ]);
  assert.deepEqual(messages.index('roomID_orderKey').keyPath, ['roomID', 'orderKey', 'receivedAt']);
  assert.deepEqual([...t.objectStore('images').indexNames].sort(), ['hash', 'receivedAt', 'user']);
  assert.deepEqual([...t.objectStore('tags').indexNames].sort(), ['imageId', 'sourceMessageId']);
  db.close();
});

/** @param {IDBRequest | IDBTransaction} r */
const settled = (r) =>
  new Promise((resolve, reject) => {
    if ('oncomplete' in r) {
      r.oncomplete = () => resolve(undefined);
      r.onerror = () => reject(r.error);
    } else {
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    }
  });

/**
 * The version 1 schema, as TDF-0009.1 created it.
 * @param {string} name
 */
const openV1 = (name) => {
  const open = indexedDB.open(name, 1);
  open.onupgradeneeded = () => {
    const v1 = open.result;
    const messages = v1.createObjectStore('messages', { keyPath: 'id' });
    for (const i of ['roomID', 'mTime', 'user', 'receivedAt']) messages.createIndex(i, i);
    messages.createIndex('roomID_receivedAt', ['roomID', 'receivedAt']);
    v1.createObjectStore('settings', { keyPath: 'key' });
    const images = v1.createObjectStore('images', { keyPath: 'id' });
    images.createIndex('user', 'user');
    images.createIndex('receivedAt', 'receivedAt');
    const tags = v1.createObjectStore('tags', { keyPath: 'id', autoIncrement: true });
    tags.createIndex('imageId', 'imageId');
    tags.createIndex('sourceMessageId', 'sourceMessageId');
  };
  return /** @type {Promise<IDBDatabase>} */ (settled(open));
};

test('a version 1 database upgrades to the current version with its records intact and a hash index', async () => {
  const name = `test-v1-${++n}`;
  const v1 = await openV1(name);
  const w = v1.transaction(['messages', 'settings', 'images', 'tags'], 'readwrite');
  w.objectStore('messages').put(msg({ id: 'm1' }));
  w.objectStore('messages').put(msg({ id: 'w1', toUser: '_', kind: 'whisper' }));
  w.objectStore('settings').put({ key: 'theme', value: 'dark' });
  w.objectStore('images').put({ id: 'img1', user: 'alice', receivedAt: 1, favorite: true });
  w.objectStore('tags').put({ imageId: 'img1', tag: ':h', sourceMessageId: 'm1' });
  await settled(w);
  v1.close();

  const db = await openDb({ name });
  assert.equal(db.version, DB_VERSION);
  const t = db.transaction(['messages', 'settings', 'images', 'tags'], 'readonly');
  const images = t.objectStore('images');
  assert.deepEqual([...images.indexNames].sort(), ['hash', 'receivedAt', 'user']);
  assert.equal((await settled(t.objectStore('messages').get('m1'))).text, 'hi');
  assert.equal((await settled(t.objectStore('messages').get('w1'))).kind, 'public');
  assert.equal((await settled(t.objectStore('settings').get('theme'))).value, 'dark');
  assert.equal((await settled(images.get('img1'))).favorite, true);
  assert.equal((await settled(t.objectStore('tags').getAll())).length, 1);
  // A record from before the upgrade has no hash, so the index does not hold it.
  assert.equal(await settled(images.index('hash').count()), 0);
  db.close();
});

test('a version 2 database upgrades to the current version, reclassifying placeholder whispers as public', async () => {
  const name = `test-v2-${++n}`;
  // The version 2 schema: version 1 plus the images hash index (TDF-0009.13).
  const open = indexedDB.open(name, 2);
  open.onupgradeneeded = () => {
    const v2 = open.result;
    const messages = v2.createObjectStore('messages', { keyPath: 'id' });
    for (const i of ['roomID', 'mTime', 'user', 'receivedAt']) messages.createIndex(i, i);
    messages.createIndex('roomID_receivedAt', ['roomID', 'receivedAt']);
    v2.createObjectStore('settings', { keyPath: 'key' });
    const images = v2.createObjectStore('images', { keyPath: 'id' });
    for (const i of ['user', 'receivedAt', 'hash']) images.createIndex(i, i);
    const tags = v2.createObjectStore('tags', { keyPath: 'id', autoIncrement: true });
    tags.createIndex('imageId', 'imageId');
    tags.createIndex('sourceMessageId', 'sourceMessageId');
  };
  const v2 = /** @type {IDBDatabase} */ (await settled(open));
  const w = v2.transaction('messages', 'readwrite');
  const seed = [
    msg({ id: 'underscore', toUser: '_', kind: 'whisper' }),
    msg({ id: 'empty', toUser: '', kind: 'whisper' }),
    msg({ id: 'named', toUser: 'bob', kind: 'whisper' }),
    msg({ id: 'echo', toUser: '', kind: 'whisper', ircFlag: '1', text: ' &#187; bob: psst' }),
    msg({ id: 'public', toUser: '', kind: 'public' }),
    msg({ id: 'entry', toUser: '_', kind: 'entry', avatar: '1' }),
  ];
  for (const record of seed) w.objectStore('messages').put(record);
  await settled(w);
  v2.close();

  const db = await openDb({ name });
  assert.equal(db.version, DB_VERSION);
  const kinds = Object.fromEntries(
    (await settled(db.transaction('messages').objectStore('messages').getAll())).map((r) => [r.id, r.kind]),
  );
  assert.deepEqual(kinds, {
    underscore: 'public',
    empty: 'public',
    named: 'whisper',
    echo: 'whisper',
    public: 'public',
    entry: 'entry',
  });
  assert.equal((await stored(db, 'underscore')).text, 'hi');
  // The version 5 backfill runs in the same pass: both migrations land on every record.
  assert.equal((await stored(db, 'underscore')).orderKey, 100_000);
  assert.equal((await stored(db, 'named')).orderKey, 100_000);
  db.close();
});

test('a version 3 database upgrades to the current version, adding the avatars store and keeping every record', async () => {
  const name = `test-v3-${++n}`;
  // The version 3 schema: the same stores and indexes as version 2 (TDF-0012 migrated data only).
  const open = indexedDB.open(name, 3);
  open.onupgradeneeded = () => {
    const v3 = open.result;
    const messages = v3.createObjectStore('messages', { keyPath: 'id' });
    for (const i of ['roomID', 'mTime', 'user', 'receivedAt']) messages.createIndex(i, i);
    messages.createIndex('roomID_receivedAt', ['roomID', 'receivedAt']);
    v3.createObjectStore('settings', { keyPath: 'key' });
    const images = v3.createObjectStore('images', { keyPath: 'id' });
    for (const i of ['user', 'receivedAt', 'hash']) images.createIndex(i, i);
    const tags = v3.createObjectStore('tags', { keyPath: 'id', autoIncrement: true });
    tags.createIndex('imageId', 'imageId');
    tags.createIndex('sourceMessageId', 'sourceMessageId');
  };
  const v3 = /** @type {IDBDatabase} */ (await settled(open));
  const w = v3.transaction(['messages', 'settings', 'images', 'tags'], 'readwrite');
  w.objectStore('messages').put(msg({ id: 'm', kind: 'whisper', toUser: '_' }));
  w.objectStore('settings').put({ key: 'theme', value: 'dark' });
  w.objectStore('images').put({ id: 'i', user: 'bob', receivedAt: 1, hash: 'h' });
  w.objectStore('tags').put({ imageId: 'i', sourceMessageId: 'm', tag: 'x' });
  await settled(w);
  v3.close();

  const db = await openDb({ name });
  assert.equal(db.version, DB_VERSION);
  assert.ok(db.objectStoreNames.contains('avatars'));
  const r = db.transaction(['messages', 'settings', 'images', 'tags']);
  // Versions 4 and 5 do not rerun the version 3 rewrite.
  assert.equal((await settled(r.objectStore('messages').get('m'))).kind, 'whisper');
  assert.equal((await settled(r.objectStore('settings').get('theme'))).value, 'dark');
  assert.equal((await settled(r.objectStore('images').get('i'))).hash, 'h');
  assert.equal((await settled(r.objectStore('tags').getAll())).length, 1);
  db.close();
});

/**
 * The version 4 schema: version 3 plus the avatars store (TDF-0013).
 * @param {string} name
 */
const openV4 = (name) => {
  const open = indexedDB.open(name, 4);
  open.onupgradeneeded = () => {
    const v4 = open.result;
    const messages = v4.createObjectStore('messages', { keyPath: 'id' });
    for (const i of ['roomID', 'mTime', 'user', 'receivedAt']) messages.createIndex(i, i);
    messages.createIndex('roomID_receivedAt', ['roomID', 'receivedAt']);
    v4.createObjectStore('settings', { keyPath: 'key' });
    const images = v4.createObjectStore('images', { keyPath: 'id' });
    for (const i of ['user', 'receivedAt', 'hash']) images.createIndex(i, i);
    const tags = v4.createObjectStore('tags', { keyPath: 'id', autoIncrement: true });
    tags.createIndex('imageId', 'imageId');
    tags.createIndex('sourceMessageId', 'sourceMessageId');
    v4.createObjectStore('avatars', { keyPath: 'name' });
  };
  return /** @type {Promise<IDBDatabase>} */ (settled(open));
};

test('a version 4 database upgrades to the current version, backfilling orderKey and deleting no record', async () => {
  const name = `test-v4-${++n}`;
  const v4 = await openV4(name);
  const w = v4.transaction(['messages', 'avatars'], 'readwrite');
  // A backlog record another tab re-stored late, a newer message, a pending own echo, a
  // whisper (version 3 already ran on it) and another room's record.
  const seed = [
    msg({ id: 'old', mTime: '100', receivedAt: 9_000 }),
    msg({ id: 'new', mTime: '200', receivedAt: 5_000 }),
    msg({ id: 'local-1', mTime: '', receivedAt: 300_500, confirm: 'pending' }),
    msg({ id: 'w', mTime: '150', kind: 'whisper', toUser: '_', receivedAt: 6_000 }),
    msg({ id: 'other', roomID: '2', mTime: '50', receivedAt: 1 }),
  ];
  for (const record of seed) w.objectStore('messages').put(record);
  w.objectStore('avatars').put({ name: 'alice', url: null, at: 1 });
  await settled(w);
  v4.close();

  const db = await openDb({ name });
  assert.equal(db.version, DB_VERSION);
  const t = db.transaction(['messages', 'avatars']);
  const messages = t.objectStore('messages');
  assert.equal(messages.indexNames.contains('roomID_receivedAt'), false);
  assert.ok(messages.indexNames.contains('roomID_orderKey'));
  assert.ok(messages.indexNames.contains('receivedAt'), 'retention keeps its index');
  const all = /** @type {any[]} */ (await settled(messages.getAll()));
  assert.equal(all.length, seed.length, 'nothing deleted');
  const keys = Object.fromEntries(all.map((r) => [r.id, r.orderKey]));
  assert.deepEqual(keys, { old: 100_000, new: 200_000, 'local-1': 300_500, w: 150_000, other: 50_000 });
  assert.equal((await settled(t.objectStore('avatars').get('alice'))).at, 1);
  // Every other field is kept, including receipt time and the version 3 classification.
  assert.equal((await stored(db, 'old')).receivedAt, 9_000);
  assert.equal((await stored(db, 'w')).kind, 'whisper');
  // Replay now follows message time, not receipt.
  assert.deepEqual(
    (await createHistory(db).recent('1')).map((r) => r.id),
    ['old', 'w', 'new', 'local-1'],
  );
  db.close();
});

test('a version 5 database upgrades to version 6, adding the seenUsers store and keeping every record', async () => {
  const name = `test-v5-${++n}`;
  // The version 5 schema: version 4 with the roomID_orderKey index in place of roomID_receivedAt.
  const open = indexedDB.open(name, 5);
  open.onupgradeneeded = () => {
    const v5 = open.result;
    const messages = v5.createObjectStore('messages', { keyPath: 'id' });
    for (const i of ['roomID', 'mTime', 'user', 'receivedAt']) messages.createIndex(i, i);
    messages.createIndex('roomID_orderKey', ['roomID', 'orderKey', 'receivedAt']);
    v5.createObjectStore('settings', { keyPath: 'key' });
    const images = v5.createObjectStore('images', { keyPath: 'id' });
    for (const i of ['user', 'receivedAt', 'hash']) images.createIndex(i, i);
    const tags = v5.createObjectStore('tags', { keyPath: 'id', autoIncrement: true });
    tags.createIndex('imageId', 'imageId');
    tags.createIndex('sourceMessageId', 'sourceMessageId');
    v5.createObjectStore('avatars', { keyPath: 'name' });
  };
  const v5 = /** @type {IDBDatabase} */ (await settled(open));
  const w = v5.transaction(['messages', 'settings', 'images', 'tags', 'avatars'], 'readwrite');
  w.objectStore('messages').put(msg({ id: 'm', kind: 'whisper', toUser: '_', orderKey: 7 }));
  w.objectStore('settings').put({ key: 'theme', value: 'dark' });
  w.objectStore('images').put({ id: 'i', user: 'bob', receivedAt: 1, hash: 'h' });
  w.objectStore('tags').put({ imageId: 'i', sourceMessageId: 'm', tag: 'x' });
  w.objectStore('avatars').put({ name: 'alice', url: 'a.png', at: 1 });
  await settled(w);
  v5.close();

  const db = await openDb({ name });
  assert.equal(db.version, 6);
  assert.ok(db.objectStoreNames.contains('seenUsers'));
  const r = db.transaction(['messages', 'settings', 'images', 'tags', 'avatars', 'seenUsers']);
  // No earlier migration reruns: the whisper and its order key are as stored.
  const m = await settled(r.objectStore('messages').get('m'));
  assert.equal(m.kind, 'whisper');
  assert.equal(m.orderKey, 7);
  assert.equal((await settled(r.objectStore('settings').get('theme'))).value, 'dark');
  assert.equal((await settled(r.objectStore('images').get('i'))).hash, 'h');
  assert.equal((await settled(r.objectStore('tags').getAll())).length, 1);
  assert.equal((await settled(r.objectStore('avatars').get('alice'))).url, 'a.png');
  assert.equal((await settled(r.objectStore('seenUsers').getAll())).length, 0);
  db.close();
});

test('an open connection closes itself when a later version opens, so the bump is not blocked', async () => {
  const name = `test-bump-${++n}`;
  const db = await openDb({ name });
  const next = indexedDB.open(name, DB_VERSION + 1);
  let blocked = false;
  next.onblocked = () => {
    blocked = true;
  };
  const bumped = /** @type {IDBDatabase} */ (await settled(next));
  assert.equal(blocked, false);
  assert.equal(bumped.version, DB_VERSION + 1);
  bumped.close();
  db.close();
});

test('onVersionChange is called once, after the connection has closed', async () => {
  const name = `test-bump-notify-${++n}`;
  let calls = 0;
  let closed = false;
  const db = await openDb({
    name,
    onVersionChange: () => {
      calls += 1;
      try {
        db.transaction('messages');
      } catch (err) {
        closed = err.name === 'InvalidStateError';
      }
    },
  });
  const bumped = /** @type {IDBDatabase} */ (await settled(indexedDB.open(name, DB_VERSION + 1)));
  assert.equal(calls, 1);
  assert.equal(closed, true);
  bumped.close();
  const again = /** @type {IDBDatabase} */ (await settled(indexedDB.open(name, DB_VERSION + 2)));
  assert.equal(calls, 1);
  again.close();
});

test('a blocked open keeps waiting and resolves once the blocker closes', async () => {
  const name = `test-wait-${++n}`;
  // An older build's connection, which does not close itself on versionchange.
  const v1 = await openV1(name);
  let settledYet = false;
  const opening = openDb({ name }).then((db) => {
    settledYet = true;
    return db;
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(settledYet, false);
  v1.close();
  const db = await opening;
  assert.equal(db.version, DB_VERSION);
  db.close();
});

test('onBlocked is called once when a blocked open begins waiting, and the open still resolves', async () => {
  const name = `test-onblocked-${++n}`;
  const v1 = await openV1(name);
  let calls = 0;
  const opening = openDb({ name, onBlocked: () => (calls += 1) });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls, 1);
  v1.close();
  const db = await opening;
  assert.equal(db.version, DB_VERSION);
  assert.equal(calls, 1);
  db.close();
});

test('an open that is not blocked never calls onBlocked', async () => {
  let calls = 0;
  const db = await openDb({ name: `test-unblocked-${++n}`, onBlocked: () => (calls += 1) });
  assert.equal(calls, 0);
  db.close();
});

test('a connection closed by a later version fails every later write with one explanation', async () => {
  const name = `test-superseded-${++n}`;
  const db = await openDb({ name });
  const h = createHistory(db);
  const bumped = /** @type {IDBDatabase} */ (await settled(indexedDB.open(name, DB_VERSION + 1)));
  const errors = [];
  for (const id of ['a', 'b', 'c']) await h.put(msg({ id })).catch((err) => errors.push(err.message));
  assert.equal(errors.length, 3);
  assert.deepEqual(new Set(errors), new Set([SUPERSEDED]));
  await assert.rejects(createSettings(db).get('theme'), { message: SUPERSEDED });
  bumped.close();
});

test('isClosing is true only for an InvalidStateError', () => {
  assert.equal(isClosing({ name: 'InvalidStateError' }), true);
  assert.equal(isClosing(null), false);
  assert.equal(isClosing(undefined), false);
  assert.equal(isClosing(new Error('disk gone')), false);
  assert.equal(isClosing({ name: 'AbortError' }), false);
});

test('a stored whisper with no text survives the upgrade', async () => {
  const name = `test-textless-${++n}`;
  const open = indexedDB.open(name, 2);
  open.onupgradeneeded = () => {
    const v2 = open.result;
    const messages = v2.createObjectStore('messages', { keyPath: 'id' });
    for (const i of ['roomID', 'mTime', 'user', 'receivedAt']) messages.createIndex(i, i);
    messages.createIndex('roomID_receivedAt', ['roomID', 'receivedAt']);
    v2.createObjectStore('settings', { keyPath: 'key' });
    const images = v2.createObjectStore('images', { keyPath: 'id' });
    for (const i of ['user', 'receivedAt', 'hash']) images.createIndex(i, i);
    const tags = v2.createObjectStore('tags', { keyPath: 'id', autoIncrement: true });
    tags.createIndex('imageId', 'imageId');
    tags.createIndex('sourceMessageId', 'sourceMessageId');
  };
  const v2 = /** @type {IDBDatabase} */ (await settled(open));
  const { text: _, ...textless } = msg({ id: 'textless', kind: 'whisper', ircFlag: '1' });
  const w = v2.transaction('messages', 'readwrite');
  w.objectStore('messages').put(textless);
  await settled(w);
  v2.close();

  const db = await openDb({ name });
  assert.equal(db.version, DB_VERSION);
  const record = await stored(db, 'textless');
  assert.equal(record.kind, 'public');
  assert.equal('text' in record, false);
  db.close();
});

test('put upserts on the server id', async () => {
  const h = createHistory(await fresh());
  await h.put(msg({ text: 'first' }));
  await h.put(msg({ text: 'again' }));
  const all = await h.recent('1');
  assert.equal(all.length, 1);
  assert.equal(all[0].text, 'again');
});

test('a re-delivered message keeps its first-seen receivedAt', async () => {
  const db = await fresh();
  const h = createHistory(db);
  await h.put(msg({ id: 's1', receivedAt: 1_000, text: 'first' }));
  await h.put(msg({ id: 's1', receivedAt: 9_000, text: 'again' }));
  const record = await stored(db, 's1');
  assert.equal(record.receivedAt, 1_000);
  assert.equal(record.text, 'again', 'the rest of the record is the re-delivered copy');
  assert.equal(record.orderKey, 100_000);
});

test('recent orders by message time; one mTime second keeps first-seen arrival order', async () => {
  const h = createHistory(await fresh());
  await h.put(msg({ id: 'late-new', mTime: '300', receivedAt: 1 }));
  await h.put(msg({ id: 'tie-b', mTime: '200', receivedAt: 5 }));
  await h.put(msg({ id: 'tie-a', mTime: '200', receivedAt: 7 }));
  await h.put(msg({ id: 'early', mTime: '100', receivedAt: 9 }));
  assert.deepEqual(
    (await h.recent('1')).map((r) => r.id),
    ['early', 'tie-b', 'tie-a', 'late-new'],
  );
  // The replay window keeps the newest by message time.
  assert.deepEqual(
    (await h.recent('1', 2)).map((r) => r.id),
    ['tie-a', 'late-new'],
  );
});

test('recent bounds by count alone: receipt age skips nothing (TDF-0033.5)', async () => {
  const h = createHistory(await fresh());
  // Message time and receipt time disagree on purpose: the order is by message time.
  await h.put(msg({ id: 'old-late', mTime: '400', receivedAt: 100 }));
  await h.put(msg({ id: 'a', mTime: '100', receivedAt: 600 }));
  await h.put(msg({ id: 'b', mTime: '200', receivedAt: 500 }));
  await h.put(msg({ id: 'c', mTime: '300', receivedAt: 700 }));
  assert.deepEqual((await h.recent('1', Infinity)).map((r) => r.id), ['a', 'b', 'c', 'old-late']);
  assert.deepEqual((await h.recent('1', 2)).map((r) => r.id), ['c', 'old-late']);
});

test('recent by default returns the newest 25 records', async () => {
  const h = createHistory(await fresh());
  for (let i = 0; i < 120; i++) await h.put(msg({ id: `m${i}`, mTime: String(1000 + i), receivedAt: i + 1 }));
  const recent = await h.recent('1');
  assert.equal(recent.length, 25);
  assert.equal(recent[0].id, 'm95');
  assert.equal(recent.at(-1).id, 'm119');
});

test('a pending echo orders by receipt time, then takes its server time once confirmed', async () => {
  const db = await fresh();
  const h = createHistory(db);
  await h.put(msg({ id: 's1', mTime: '100' }));
  await h.put(msg({ id: 's3', mTime: '300' }));
  await h.addPending(msg({ id: 'local-1', mTime: '', receivedAt: 400_000 }));
  assert.equal((await stored(db, 'local-1')).orderKey, 400_000);
  assert.deepEqual(
    (await h.recent('1')).map((r) => r.id),
    ['s1', 's3', 'local-1'],
  );
  await h.confirmPending('local-1', msg({ id: 's2', mTime: '200', receivedAt: 400_000 }));
  assert.equal((await stored(db, 's2')).orderKey, 200_000);
  assert.deepEqual(
    (await h.recent('1')).map((r) => r.id),
    ['s1', 's2', 's3'],
  );
});

test('a send-confirmed own message with no mTime orders by its orderAt, else its receipt time', async () => {
  const db = await fresh();
  const h = createHistory(db);
  await h.put(msg({ id: 's1', mTime: '100' }));
  await h.put(msg({ id: 's3', mTime: '300' }));
  await h.addPending(msg({ id: 'local-1', mTime: '', receivedAt: 900_000 }));
  await h.addPending(msg({ id: 'local-2', mTime: '', receivedAt: 900_001 }));
  await h.confirmPending('local-1', msg({ id: 'local-1', mTime: '', receivedAt: 900_000, orderAt: 200_000 }));
  await h.confirmPending('local-2', msg({ id: 'local-2', mTime: '', receivedAt: 900_001 }));
  assert.equal((await stored(db, 'local-1')).orderKey, 200_000);
  assert.equal((await stored(db, 'local-2')).orderKey, 900_001);
  assert.deepEqual(
    (await h.recent('1')).map((r) => r.id),
    ['s1', 'local-1', 's3', 'local-2'],
  );
});

test('a second tab re-storing the backlog does not reorder replay or move receipt times', async () => {
  const name = `test-two-tabs-${++n}`;
  const first = createHistory(await openDb({ name }));
  const second = createHistory(await openDb({ name }));
  // The first tab saw the backlog, then a newer message.
  await first.put(msg({ id: 'b1', mTime: '100', receivedAt: 1_000 }));
  await first.put(msg({ id: 'b2', mTime: '101', receivedAt: 1_001 }));
  await first.put(msg({ id: 'n1', mTime: '200', receivedAt: 2_000 }));
  // A newly opened tab's first poll re-delivers the backlog with its own clock, while the
  // first tab keeps storing new messages: the writes interleave across connections.
  await Promise.all([
    second.put(msg({ id: 'b1', mTime: '100', receivedAt: 50_000 })),
    first.put(msg({ id: 'n2', mTime: '300', receivedAt: 50_001 })),
    second.put(msg({ id: 'b2', mTime: '101', receivedAt: 50_002 })),
  ]);
  for (const h of [first, second]) {
    assert.deepEqual(
      (await h.recent('1')).map((r) => r.id),
      ['b1', 'b2', 'n1', 'n2'],
    );
    assert.deepEqual(
      (await h.recent('1', 2)).map((r) => r.id),
      ['n1', 'n2'],
      'the newest stay in the replay window',
    );
  }
  assert.equal((await first.get('b1'))?.receivedAt, 1_000);
  assert.equal((await second.get('b2'))?.receivedAt, 1_001);
});

test('get returns the stored record by id, or undefined', async () => {
  const h = createHistory(await fresh());
  await h.put(msg({ id: 's1', text: 'hi' }));
  assert.equal((await h.get('s1'))?.text, 'hi');
  assert.equal(await h.get('missing'), undefined);
});

test('recent returns the room only, oldest first, limited', async () => {
  const h = createHistory(await fresh());
  for (let i = 1; i <= 5; i++) await h.put(msg({ id: `s${i}`, receivedAt: i }));
  await h.put(msg({ id: 'other', roomID: '2', receivedAt: 10 }));
  assert.deepEqual(
    (await h.recent('1', 3)).map((r) => r.id),
    ['s3', 's4', 's5'],
  );
  assert.deepEqual(
    (await h.recent('2')).map((r) => r.id),
    ['other'],
  );
});

test('a pending echo is swapped for its server copy', async () => {
  const db = await fresh();
  const h = createHistory(db);
  await h.addPending(msg({ id: 'local-5-0', mTime: '', receivedAt: 5 }));
  assert.equal((await stored(db, 'local-5-0')).confirm, 'pending');
  await h.confirmPending('local-5-0', msg({ id: '77', mTime: '200', receivedAt: 5 }));
  assert.equal(await stored(db, 'local-5-0'), undefined);
  assert.equal((await stored(db, '77')).confirm, undefined);
  assert.deepEqual(
    (await h.recent('1')).map((r) => r.id),
    ['77'],
  );
});

test('unconfirmed after 60 s: markUnconfirmed and expirePending', async () => {
  const db = await fresh();
  const h = createHistory(db);
  const now = 1_000_000;
  await h.addPending(msg({ id: 'local-old', receivedAt: now - PENDING_TTL_MS - 1 }));
  await h.addPending(msg({ id: 'local-new', receivedAt: now - 1000 }));
  // Another room's pending record, and records already settled, are not this room's scan.
  await h.addPending(msg({ id: 'local-room2', roomID: '2', receivedAt: now - PENDING_TTL_MS - 1 }));
  await h.put(msg({ id: 'local-gone', confirm: 'unconfirmed', receivedAt: now - PENDING_TTL_MS - 1 }));
  const { expired, pending } = await h.expirePending('1', now);
  assert.deepEqual(expired, ['local-old']);
  // A pending record still within its wait is handed back for the new page to adopt.
  assert.deepEqual(
    pending.map((r) => r.id),
    ['local-new'],
  );
  assert.equal((await stored(db, 'local-old')).confirm, 'unconfirmed');
  assert.equal((await stored(db, 'local-new')).confirm, 'pending');
  assert.equal((await stored(db, 'local-room2')).confirm, 'pending');
  assert.equal(await h.markUnconfirmed('local-new'), true);
  assert.equal((await stored(db, 'local-new')).confirm, 'unconfirmed');
  await h.put(msg({ id: 'server' }));
  assert.equal(await h.markUnconfirmed('server'), false);
});

test('deleteByMTime removes only the room\'s earliest-received record with that mTime', async () => {
  const h = createHistory(await fresh());
  // Ids sort opposite to receipt, so the choice is by receivedAt, not key order.
  await h.put(msg({ id: 'z', mTime: '100', receivedAt: 1 }));
  await h.put(msg({ id: 'b', mTime: '100', receivedAt: 2 }));
  await h.put(msg({ id: 'c', mTime: '101', receivedAt: 3 }));
  await h.put(msg({ id: 'd', mTime: '100', roomID: '2' }));
  assert.deepEqual(await h.deleteByMTime('1', '100'), ['z']);
  assert.deepEqual(
    (await h.recent('1')).map((r) => r.id),
    ['b', 'c'],
  );
  assert.deepEqual(await h.deleteByMTime('1', '999'), []);
  assert.deepEqual(
    (await h.recent('2')).map((r) => r.id),
    ['d'],
  );
});

test('settings return the contract defaults for absent keys', async () => {
  const s = createSettings(await fresh());
  assert.equal(await s.get('historyCount'), 25);
  assert.equal(await s.get('galleryLimitMB'), null);
  assert.equal(await s.get('storeImagesOffline'), false);
  assert.equal(await s.get('includeMyImages'), false);
  assert.equal(await s.get('likeIntervalSeconds'), 15);
  assert.equal(await s.get('theme'), null);
  assert.equal(await s.get('useMediaQuickview'), true);
  assert.deepEqual(await s.get('hiddenSenders'), []);
  assert.ok(Object.isFrozen(DEFAULTS.hiddenSenders), 'the default set is never mutated');
  await s.set('hiddenSenders', ['bob']);
  assert.deepEqual(await s.get('hiddenSenders'), ['bob']);
  await s.set('theme', 'dark');
  assert.equal(await s.get('theme'), 'dark');
  await assert.rejects(s.set('nope', 1), /unknown setting/);
  assert.ok(Object.isFrozen(DEFAULTS));
  assert.ok(!Object.hasOwn(DEFAULTS, 'historyEnabled') && !Object.hasOwn(DEFAULTS, 'likeEmoji'));
  assert.ok(!Object.hasOwn(DEFAULTS, 'retentionDays'), 'retired by TDF-0033.5');
  assert.ok(!Object.hasOwn(DEFAULTS, 'autoCollapseServerHistory'), 'retired by TDF-0090');
  await assert.rejects(s.set(/** @type {any} */ ('autoCollapseServerHistory'), true), /unknown setting/);
  await assert.rejects(s.set(/** @type {any} */ ('retentionDays'), 30), /unknown setting/);
});

// TDF-0033.5: Chat history (last 25, TDF-0056) replaces Chat history (days).

/** Write a raw settings row, as an older build stored it. @param {IDBDatabase} db */
const putRaw = (db, key, value) =>
  new Promise((resolve, reject) => {
    const t = db.transaction('settings', 'readwrite');
    t.objectStore('settings').put({ key, value });
    t.oncomplete = resolve;
    t.onerror = () => reject(t.error);
  });
/** @param {IDBDatabase} db */
const rawRow = (db, key) =>
  new Promise((resolve, reject) => {
    const req = db.transaction('settings').objectStore('settings').get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

test('migrateHistory turns a stored retentionDays into historyCount once, and deletes it', async () => {
  for (const [days, count] of [[0, 0], [30, 25], [1, 25], [null, 25]]) {
    const db = await fresh();
    await putRaw(db, 'retentionDays', days);
    const s = createSettings(db);
    await s.migrateHistory();
    assert.equal(await s.get('historyCount'), count, `${days} days`);
    assert.deepEqual(await rawRow(db, 'historyCount'), { key: 'historyCount', value: count });
    assert.equal(await rawRow(db, 'retentionDays'), undefined, 'retentionDays deleted');
    await s.migrateHistory();
    assert.equal(await s.get('historyCount'), count, 'a second run changes nothing');
  }
});

test('migrateHistory leaves a stored historyCount alone, still deleting retentionDays', async () => {
  const db = await fresh();
  await putRaw(db, 'historyCount', 0);
  await putRaw(db, 'retentionDays', 30);
  await createSettings(db).migrateHistory();
  assert.equal(await createSettings(db).get('historyCount'), 0);
  assert.equal(await rawRow(db, 'retentionDays'), undefined);
});

test('migrateHistory deletes a stored autoCollapseServerHistory, on or off, and leaves the rest (TDF-0090)', async () => {
  for (const value of [true, false]) {
    const db = await fresh();
    await putRaw(db, 'autoCollapseServerHistory', value);
    await putRaw(db, 'historyCount', 25);
    await createSettings(db).migrateHistory();
    assert.equal(await rawRow(db, 'autoCollapseServerHistory'), undefined, String(value));
    assert.equal(await createSettings(db).get('historyCount'), 25);
  }
});

test('a member who never set Chat history gets 25 (on), and migrateHistory writes nothing', async () => {
  const db = await fresh();
  const s = createSettings(db);
  await s.migrateHistory();
  assert.equal(await s.get('historyCount'), 25);
  assert.equal(await rawRow(db, 'historyCount'), undefined);
});

test('a stored historyCount other than 0, the old look-back 100 included, reads as 25 with no migration', async () => {
  for (const bad of [100, 50, -1, '0', null, true, 1e9]) {
    const db = await fresh();
    await putRaw(db, 'historyCount', bad);
    assert.equal(await createSettings(db).get('historyCount'), 25, String(bad));
  }
});

test('a committed set is announced to setting-change listeners, through any Settings', async () => {
  const db = await fresh();
  const seen = [];
  const off = onSettingChange((key, value) => seen.push([key, value]));
  await createSettings(db).set('historyCount', 0);
  await createSettings(db).set('theme', 'light');
  off();
  await createSettings(db).set('theme', 'dark');
  assert.deepEqual(seen, [['historyCount', 0], ['theme', 'light']]);
});

// TDF-0033.2: the backlog tag is first-seen, and block state lives in one settings row.

test('a record first stored from the backlog keeps its tag; a re-delivery keeps it too', async () => {
  const history = createHistory(await fresh());
  await history.put(msg({ id: '50', source: 'backlog', backlogBlock: 'load-a' }));
  await history.put(msg({ id: '50', source: 'backlog', backlogBlock: 'load-b', receivedAt: 9 }));
  const got = await history.get('50');
  assert.equal(got.source, 'backlog');
  assert.equal(got.backlogBlock, 'load-a', 'the first block keeps the record');
});

test('a record stored live is never tagged by a later backlog re-delivery', async () => {
  const history = createHistory(await fresh());
  await history.put(msg({ id: '51' }));
  await history.put(msg({ id: '51', source: 'backlog', backlogBlock: 'load-a', receivedAt: 9 }));
  const got = await history.get('51');
  assert.equal(got.source, undefined);
  assert.equal(got.backlogBlock, undefined);
  assert.equal(got.receivedAt, 1);
});

test('a live re-delivery of a backlog record does not untag it', async () => {
  const history = createHistory(await fresh());
  await history.put(msg({ id: '52', source: 'backlog', backlogBlock: 'load-a' }));
  await history.put(msg({ id: '52' }));
  assert.equal((await history.get('52')).backlogBlock, 'load-a');
});

test('block state round-trips, merges per block, prunes and clears', async () => {
  const { createBlockState, BLOCK_STATE_KEY } = await import('../src/core/blockState.js');
  const db = await fresh();
  const a = createBlockState(db);
  const b = createBlockState(db);
  assert.deepEqual(await a.load(), {});
  await Promise.all([a.set('x', true), b.set('y', false)]);
  assert.deepEqual(await a.load(), { x: true, y: false }, 'two writers keep both blocks');
  await a.set('x', false);
  assert.deepEqual(await b.load(), { x: false, y: false });
  await a.prune([]);
  assert.deepEqual(await a.load(), { x: false, y: false }, 'pruning nothing changes nothing');
  await a.prune(['x']);
  assert.deepEqual(await a.load(), { y: false });
  await a.clear();
  assert.deepEqual(await a.load(), {});
  const settings = createSettings(db);
  assert.equal(Object.hasOwn(DEFAULTS, BLOCK_STATE_KEY), false, 'not a member setting');
  assert.ok(settings);
});

test('followSetting reads synchronously: the default, then the stored value, then every committed set', async () => {
  const db = await fresh();
  await createSettings(db).set('useMediaQuickview', false);
  const read = followSetting(Promise.resolve(createSettings(db)), 'useMediaQuickview', assert.fail);
  assert.equal(read(), true, 'the default until the stored value is read');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(read(), false, 'then the stored value');
  await createSettings(db).set('useMediaQuickview', true);
  assert.equal(read(), true, 'then each committed set, through any Settings');
  await createSettings(db).set('theme', 'dark');
  assert.equal(read(), true, 'another key changes nothing');
});

test('followSetting keeps a set heard before its read resolves, and keeps the default when the read fails', async () => {
  const db = await fresh();
  /** @type {(s: unknown) => void} */
  let resolve = () => {};
  const read = followSetting(new Promise((r) => (resolve = r)), 'useMediaQuickview', assert.fail);
  await createSettings(db).set('useMediaQuickview', false);
  resolve({ get: async () => true });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(read(), false, 'the later set wins over the earlier read');

  /** @type {unknown[]} */
  const errors = [];
  const unopened = followSetting(Promise.reject(new Error('no db')), 'likeIntervalSeconds', (err) => errors.push(err));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(unopened(), 15);
  assert.deepEqual(errors, [], "a failed open is the caller's to report");

  const unread = new Error('read failed');
  const failed = followSetting(
    Promise.resolve(/** @type {any} */ ({ get: () => Promise.reject(unread) })),
    'likeIntervalSeconds',
    (err) => errors.push(err),
  );
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(failed(), 15, 'the default stays');
  assert.deepEqual(errors, [unread], 'a failed read reaches onError');
});
