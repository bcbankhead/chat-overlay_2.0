import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { IDBFactory, IDBKeyRange, IDBObjectStore } from 'fake-indexeddb';
import { Window } from 'happy-dom';
import { build } from '../build.mjs';
import { CLOAK_FADE_MS, CLOAK_ID, CLOAK_MS } from '../src/core/cloak.js';
import { DB_VERSION, openDb } from '../src/core/db.js';
import { createSettings } from '../src/core/settings.js';

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
/** The page clock's start: epoch 10 000 s, after every fixture's mTime and within 3 hours of them. */
const PAGE_EPOCH_MS = 10_000_000;
const settle = () => new Promise((r) => setTimeout(r, 50));

/**
 * A page with the engine's globals, a shared IndexedDB, and the built userscript loaded.
 * `early` messages are polled right after the script runs, while its startup is still async.
 * `noBody` makes document.body read as null when the script runs, as in <head> before the body
 * is parsed; `beforeEval` runs just before the script does.
 */
async function page(
  bundle,
  indexedDB,
  { body, omit = [], globals = {}, early = [], loading = false, noBody = false, beforeEval, firstLogin = false } = {},
) {
  const window = new Window({ url: 'https://chat.example.com/forum/chat/' });
  const { document } = window;
  // The fixtures' mTimes are small epoch seconds, so the page's clock runs from PAGE_EPOCH_MS,
  // inside the 3-hour look-back of all of them (TDF-0090).
  const shift = PAGE_EPOCH_MS - Date.now();
  window.Date.now = () => Date.now() + shift;
  // A heartbeat just now makes the load a reconnect, whose replay shows every seen line open, as
  // before the look-back gate; `firstLogin` leaves none.
  if (!firstLogin) window.localStorage.setItem('tdfChat2.lastAlive.1', String(window.Date.now()));
  if (loading) Object.defineProperty(document, 'readyState', { value: 'loading', configurable: true });
  document.body.innerHTML =
    body ?? '<div id="chatContainer" style="height:300px"></div><input type="checkbox" id="autoScrollID" checked>';
  Object.assign(window, {
    indexedDB,
    IDBKeyRange,
    roomID: 1,
    userName: 'alice',
    showMessages: 0,
    publicEntry: 'has joined the room ...',
    publicExit: 'has left the room ...',
    receiveMesReq: { readyState: 4, responseXML: null },
    createMessageDiv(mStatus, mUID, mDiv, mID, message, sfx, mUser, mToUser, mTime) {
      const div = document.createElement('div');
      div.id = mTime;
      document.getElementById(mDiv).appendChild(div);
      window.showMessages += 1;
    },
    handleMessages() {
      for (const node of window.receiveMesReq.responseXML.getElementsByTagName('usermessage')) {
        const f = node.textContent.split('}{');
        window.createMessageDiv('0', f[1], f[2], window.showMessages + 1, f[5], f[7], f[3], f[4], f[8]);
      }
    },
  });
  Object.assign(window, globals);
  for (const key of omit) delete window[key];
  const poll = (...raw) => {
    window.receiveMesReq.responseXML = { getElementsByTagName: () => raw.map((textContent) => ({ textContent })) };
    window.handleMessages();
  };
  if (noBody) Object.defineProperty(document, 'body', { get: () => null, configurable: true });
  beforeEval?.(window);
  window.eval(bundle);
  if (early.length) poll(...early);
  await settle();
  return { window, document, poll };
}

/**
 * The site include placed in <head>: the script runs while the document is still loading and
 * the body has not been parsed, so document.body is null. `ready()` parses the body and fires
 * DOMContentLoaded, then the engine's polling, which renders `onload` messages. `load()`
 * fires window load. happy-dom fires its own as soon as the window is created, long before a
 * real page's images and adverts would let it; that one is held back from the script.
 */
async function headPage(bundle, indexedDB, { body, globals = {}, onload = [], beforeEval } = {}) {
  let loading = true;
  const holdLoad = (window) => {
    window.addEventListener('load', (event) => loading && event.stopImmediatePropagation());
    beforeEval?.(window);
  };
  const shell = await page(bundle, indexedDB, { body: '', globals, loading: true, noBody: true, beforeEval: holdLoad });
  const { window, document, poll } = shell;
  const ready = async () => {
    delete (/** @type {any} */ (document)).body;
    document.body.innerHTML =
      body ??
      '<div id="chatContainer" style="height:300px"></div><input type="checkbox" id="autoScrollID" checked>' +
        '<div id="userContainer"></div><textarea id="optionsBar"></textarea>';
    Object.defineProperty(document, 'readyState', { value: 'interactive', configurable: true });
    document.dispatchEvent(new window.Event('DOMContentLoaded'));
    if (onload.length) poll(...onload);
    await settle();
  };
  const load = async () => {
    loading = false;
    Object.defineProperty(document, 'readyState', { value: 'complete', configurable: true });
    window.dispatchEvent(new window.Event('load'));
    await settle();
  };
  return { ...shell, ready, load };
}

/**
 * Whether the pre-mount cloak is still hiding the body. Once lifted it stays a moment longer
 * while the body fades in, then goes.
 */
const cloaked = (document) => /body \{ opacity: 0 !important; pointer-events: none !important; visibility: hidden !important; \}/.test(document.getElementById(CLOAK_ID)?.textContent ?? '');
/**
 * The text of the bootstrap's banners, which sit directly on <body> (the rail keeps a
 * role="status" box of its own). Strings, so a failed assertion never inspects a DOM node.
 */
const banners = (document) =>
  [...(document.body?.children ?? [])].filter((el) => el.getAttribute('role') === 'status').map((el) => el.textContent);

/** The ids of the overlay's rendered messages, in order. */
const shownIds = (document) => [...document.querySelectorAll('#tdf-chat .tdf-msg[data-id]')].map((el) => el.dataset.id);

const um = (id, user, text, mTime) =>
  `${id}}{9}{chatContainer}{${user}}{}{${encodeURI(`av.gif|#ff0000|20px|georgia|${text}|0|0`)}}{x}{beep_high.mp3}{${mTime}`;

/** @type {{ userscript: string, include: string } | undefined} */
let built;
async function outputs() {
  if (!built) {
    const dir = mkdtempSync(path.join(tmpdir(), 'tdf-smoke-'));
    const { outputs: files } = await build({ match: 'https://chat.example.com/forum/chat/*', root: repo, outfile: path.join(dir, 'tdf-chat.user.js') });
    built = { userscript: readFileSync(files.userscript, 'utf8'), include: readFileSync(files.include, 'utf8') };
    rmSync(dir, { recursive: true, force: true });
  }
  return built;
}
const bundled = async () => (await outputs()).userscript;
const included = async () => (await outputs()).include;

test('the built userscript overlays the chat, stores messages and replays them on reload', async () => {
  const bundle = await bundled();
  const indexedDB = new IDBFactory();

  const first = await page(bundle, indexedDB);
  const overlay = first.document.getElementById('tdf-chat');
  assert.ok(overlay, 'overlay mounted');
  assert.equal(first.document.getElementById('chatContainer').style.visibility, 'hidden');
  first.poll(um('1', 'bob', 'hello [[script]]alert(1)[[/script]]', '100'), um('2', 'carol', 'second', '101'));
  await settle();
  const entries = [...overlay.querySelectorAll('.tdf-msg')];
  assert.equal(entries.length, 2);
  assert.equal(overlay.querySelector('script'), null);
  const line = entries[0].querySelector('.tdf-line');
  // #ff0000 is under 4.5:1 on both backgrounds: darker on light, lighter on dark.
  assert.equal(line.style.getPropertyValue('--tdf-ink-light'), '#ec0000');
  assert.equal(line.style.getPropertyValue('--tdf-ink-dark'), '#ff2117');
  assert.equal(line.style.fontFamily, '');
  assert.equal(line.style.fontSize, '');

  // With no stored choice <html> follows the system; the overlay has no theme button, and
  // its list has a floating scrollbar.
  assert.equal(first.document.documentElement.dataset.tdfTheme, 'light');
  assert.equal(overlay.querySelector('.tdf-theme-toggle'), null);
  const list = overlay.querySelector('.tdf-list');
  assert.ok(list.classList.contains('tdf-scroll'));
  assert.ok(list.nextElementSibling.classList.contains('tdf-thumb'));
  // The scrollbar was attached before the overlay was inserted; its stylesheet position stands.
  assert.equal(overlay.style.position, '');

  // A second copy of the script (userscript + site include) does nothing.
  first.window.eval(bundle);
  await settle();
  assert.equal(first.document.querySelectorAll('#tdf-chat').length, 1);

  // A stored choice applies after a reload.
  const db = await openDb({ indexedDB });
  await createSettings(db).set('theme', 'dark');
  db.close();

  const second = await page(bundle, indexedDB);
  const replayed = [...second.document.querySelectorAll('#tdf-chat .tdf-msg')].map((el) => el.dataset.id);
  assert.deepEqual(replayed, ['1', '2']);
  assert.equal(second.document.documentElement.dataset.tdfTheme, 'dark');
  second.poll(um('3', 'bob', 'live', '102'));
  await settle();
  const after = [...second.document.querySelectorAll('#tdf-chat .tdf-msg')].map((el) => el.dataset.id);
  assert.deepEqual(after, ['1', '2', '3']);
});

test('a page without the chat container is left alone', async () => {
  const { document } = await page(await bundled(), new IDBFactory(), { body: '<p>login</p>' });
  assert.equal(document.getElementById('tdf-chat'), null);
  assert.equal(document.querySelector('[role="status"]'), null);
});

test('an unrecognised engine shows why and leaves the chat visible', async () => {
  const { document } = await page(await bundled(), new IDBFactory(), { omit: ['receiveMesReq'] });
  assert.equal(document.getElementById('tdf-chat'), null);
  assert.equal(document.getElementById('chatContainer').style.visibility, '');
  assert.match(document.querySelector('[role="status"]').textContent, /did not start \(the chat engine was not recognised\)/);
});

test('a database that will not open shows why and leaves the chat visible', async () => {
  const broken = { open: () => { throw new Error('IndexedDB disabled'); } };
  const { document } = await page(await bundled(), broken);
  assert.equal(document.getElementById('tdf-chat'), null);
  assert.equal(document.getElementById('chatContainer').style.visibility, '');
  const banner = document.querySelector('[role="status"]');
  assert.match(banner.textContent, /did not start \(IndexedDB disabled\)/);
  banner.click();
  assert.equal(document.querySelector('[role="status"]'), null);
});

test('an own echo still pending at reload is confirmed by its server copy, stored once', async () => {
  const bundle = await bundled();
  const indexedDB = new IDBFactory();
  const first = await page(bundle, indexedDB);
  first.window.createMessageDiv('0', '9', 'chatContainer', 1, 'av.gif|#000|12px|verdana|before reload|0|0', 'beep_high.mp3', 'alice', '', '');
  await settle();
  assert.equal(first.document.querySelectorAll('#tdf-chat .tdf-pending').length, 1);

  const second = await page(bundle, indexedDB);
  assert.equal(second.document.querySelectorAll('#tdf-chat .tdf-pending').length, 1);
  second.poll(um('5', 'alice', 'before reload', '105'));
  await settle();
  assert.deepEqual(shownIds(second.document), ['5']);
  assert.equal(second.document.querySelector('#tdf-chat .tdf-pending'), null);

  const third = await page(bundle, indexedDB);
  assert.deepEqual(shownIds(third.document), ['5']);
  assert.equal(third.document.querySelector('#tdf-chat .tdf-pending, #tdf-chat .tdf-unconfirmed'), null);
  for (const { window } of [first, second, third]) await window.happyDOM.close();
});

test('a message the engine renders during startup is shown after the replay and stored', async () => {
  const bundle = await bundled();
  const indexedDB = new IDBFactory();
  const first = await page(bundle, indexedDB);
  first.poll(um('1', 'bob', 'stored', '100'));
  await settle();

  // The engine re-delivers the replayed message and a new one before startup finishes.
  const second = await page(bundle, indexedDB, { early: [um('1', 'bob', 'stored', '100'), um('2', 'carol', 'early', '101')] });
  assert.deepEqual(shownIds(second.document), ['1', '2']);

  const third = await page(bundle, indexedDB);
  assert.deepEqual(shownIds(third.document), ['1', '2']);
});

test('with Chat history off messages are shown but never stored, and nothing replays', async () => {
  const bundle = await bundled();
  const indexedDB = new IDBFactory();
  const db = await openDb({ indexedDB });
  await createSettings(db).set('historyCount', 0);
  const count = () =>
    new Promise((resolve) => {
      const req = db.transaction('messages').objectStore('messages').count();
      req.onsuccess = () => resolve(req.result);
    });

  const first = await page(bundle, indexedDB);
  first.poll(um('1', 'bob', 'hello', '100'));
  await settle();
  assert.deepEqual(shownIds(first.document), ['1']);
  assert.equal(await count(), 0);

  // A line stored before Chat history was turned off is not replayed.
  const t = db.transaction('messages', 'readwrite');
  t.objectStore('messages').put({
    id: 'legacy', roomID: '1', mTime: '99', user: 'bob', toUser: '', kind: 'public', avatar: '', color: '',
    size: '', family: '', text: 'old', ircFlag: '0', lineBreakFlag: '0', receivedAt: Date.now(), orderKey: 99_000,
  });
  await new Promise((resolve) => (t.oncomplete = resolve));
  db.close();
  const second = await page(bundle, indexedDB);
  assert.deepEqual(shownIds(second.document), []);
});

test('with Chat history on, replay shows the newest 25 lines and live messages grow the view up to 200, with no day window (TDF-0033.5, TDF-0056)', async () => {
  const DAY = 86_400_000;
  let clock = PAGE_EPOCH_MS;
  const indexedDB = new IDBFactory();
  const db = await openDb({ indexedDB });
  // The old look-back's on value, as an earlier build stored it: it reads as on with no migration.
  await createSettings(db).set('historyCount', 100);
  const base = { roomID: '1', user: 'bob', toUser: '', kind: 'public', avatar: '', color: '', size: '', family: '', text: 'hi', ircFlag: '0', lineBreakFlag: '0' };
  const t = db.transaction('messages', 'readwrite');
  // More than 25 lines, received over the last 24 days; storage keeps the newest 50 per room
  // (STORAGE_LINES, TDF-0084) and replay shows 25.
  for (let i = 0; i < 120; i++) {
    const mTime = String(1000 + i);
    t.objectStore('messages').put({ ...base, id: `m${i}`, mTime, receivedAt: clock - 24 * DAY + i * 4 * 3_600_000, orderKey: Number(mTime) * 1000 });
  }
  await new Promise((resolve) => (t.oncomplete = resolve));
  db.close();

  const { document, poll } = await page(await bundled(), indexedDB, {
    beforeEval: (window) => {
      window.Date.now = () => clock;
    },
  });
  // 120 records take fake-indexeddb longer than one settle to read.
  for (let i = 0; i < 100 && shownIds(document).length === 0; i++) await settle();
  const replayed = shownIds(document);
  assert.equal(replayed.length, 25, 'the newest 25 lines replay');
  assert.equal(replayed[0], 'm95');
  // Two days on, a day window would have aged rows out; live lines grow the view past the
  // look-back, nothing trimmed until the live ceiling.
  clock += 2 * DAY;
  poll(um('9999', 'carol', 'live', '2000'));
  await settle();
  let shown = shownIds(document);
  assert.equal(shown.length, 26, 'a live line is kept beside the 25 replayed');
  assert.equal(shown[0], 'm95');
  assert.equal(shown.at(-1), '9999');
  // 174 more lines fill the view to its live ceiling of 200; one more trims the oldest.
  poll(...Array.from({ length: 174 }, (_, i) => um(String(7000 + i), 'carol', `live ${i}`, String(2001 + i))));
  await settle();
  shown = shownIds(document);
  assert.equal(shown.length, 200, 'the view keeps 200 live rows');
  assert.equal(shown[0], 'm95');
  poll(um('8000', 'bob', 'one more', '3000'));
  await settle();
  shown = shownIds(document);
  assert.equal(shown.length, 200, 'the live ceiling binds at 200');
  assert.equal(shown[0], 'm96', 'the oldest went first');
  assert.equal(shown.at(-1), '8000');
});

test('stored entry and exit lines from an earlier load are not replayed (TDF-0066)', async () => {
  const indexedDB = new IDBFactory();
  const db = await openDb({ indexedDB });
  await createSettings(db).set('historyCount', 25);
  const base = { roomID: '1', user: 'bob', toUser: '', avatar: '', color: '', size: '', family: '', ircFlag: '0', lineBreakFlag: '0' };
  const now = Date.now();
  const t = db.transaction('messages', 'readwrite');
  for (const [i, kind, text] of /** @type {const} */ ([
    [0, 'public', 'hi'],
    [1, 'entry', '** bob has joined the room ...'],
    [2, 'public', 'there'],
    [3, 'exit', '** bob has left the room ...'],
  ])) {
    const mTime = String(1000 + i);
    t.objectStore('messages').put({ ...base, id: `m${i}`, mTime, kind, text, receivedAt: now - 60_000 + i, orderKey: Number(mTime) * 1000 });
  }
  await new Promise((resolve) => (t.oncomplete = resolve));
  db.close();

  const { document } = await page(await bundled(), indexedDB);
  for (let i = 0; i < 20 && shownIds(document).length === 0; i++) await settle();
  assert.deepEqual(shownIds(document), ['m0', 'm2']);
});

test('60 stored lines: replay shows the newest 25 whatever their age, and the load-time prune leaves 50 per room (TDF-0084)', async () => {
  const DAY = 86_400_000;
  const indexedDB = new IDBFactory();
  const db = await openDb({ indexedDB });
  await createSettings(db).set('historyCount', 25);
  const base = { roomID: '1', user: 'bob', toUser: '', kind: 'public', avatar: '', color: '', size: '', family: '', text: 'hi', ircFlag: '0', lineBreakFlag: '0' };
  const t = db.transaction('messages', 'readwrite');
  for (let i = 0; i < 60; i++) {
    const mTime = String(1000 + i);
    // The newest three by message time were received 40 days ago: no age bound skips them.
    const receivedAt = Date.now() - (i < 57 ? 1 : 40) * DAY + i * 1000;
    t.objectStore('messages').put({ ...base, id: `m${i}`, mTime, receivedAt, orderKey: Number(mTime) * 1000 });
  }
  // A quiet second room, below the busy room's newest 50 by order: bounded on its own.
  for (let i = 0; i < 3; i++) t.objectStore('messages').put({ ...base, roomID: '2', id: `q${i}`, mTime: String(i), receivedAt: Date.now(), orderKey: i });
  await new Promise((resolve) => (t.oncomplete = resolve));
  db.close();

  const { document, window } = await page(await bundled(), indexedDB);
  for (let i = 0; i < 40 && shownIds(document).length === 0; i++) await settle();
  const shown = shownIds(document);
  assert.equal(shown.length, 25, 'replay shows HISTORY_ON lines, not the cap');
  assert.equal(shown[0], 'm35');
  assert.equal(shown.at(-1), 'm59');
  /** @returns {Promise<string[]>} */
  const storedIds = async () => {
    const after = await openDb({ indexedDB });
    const ids = await new Promise((resolve) => {
      const req = after.transaction('messages').objectStore('messages').getAllKeys();
      req.onsuccess = () => resolve(req.result);
    });
    after.close();
    return /** @type {string[]} */ (ids);
  };
  let stored = await storedIds();
  for (let i = 0; i < 40 && stored.length > 53; i++) {
    await settle();
    stored = await storedIds();
  }
  assert.equal(stored.filter((id) => id.startsWith('m')).length, 50, 'the busy room keeps its newest 50');
  assert.ok(!stored.includes('m9') && stored.includes('m10'));
  assert.deepEqual(stored.filter((id) => id.startsWith('q')).sort(), ['q0', 'q1', 'q2'], 'the quiet room keeps every line');
  await window.happyDOM.close();
});

test('entry and exit lines count toward neither the load-time prune nor replay: 25 chat lines replay and 50 are kept (TDF-0084)', async () => {
  const indexedDB = new IDBFactory();
  const db = await openDb({ indexedDB });
  await createSettings(db).set('historyCount', 25);
  const base = { roomID: '1', user: 'bob', toUser: '', avatar: '', color: '', size: '', family: '', ircFlag: '0', lineBreakFlag: '0' };
  const now = Date.now();
  const t = db.transaction('messages', 'readwrite');
  // 60 chat lines, the newest 20 of them interleaved with 30 entry and exit lines, so the
  // room's newest 50 records hold 30 presence lines and only 20 chat lines.
  let order = 0;
  const put = (id, kind, text) => {
    const mTime = String(1000 + order);
    t.objectStore('messages').put({ ...base, id, mTime, kind, text, receivedAt: now - 60_000 + order, orderKey: Number(mTime) * 1000 });
    order += 1;
  };
  for (let i = 0; i < 40; i++) put(`m${i}`, 'public', 'hi');
  for (let i = 40; i < 60; i++) {
    put(`m${i}`, 'public', 'hi');
    if (i < 50) {
      put(`e${i}`, 'entry', '** bob has joined the room ...');
      put(`x${i}`, 'exit', '** bob has left the room ...');
    } else put(`x${i}`, 'exit', '** bob has left the room ...');
  }
  await new Promise((resolve) => (t.oncomplete = resolve));
  db.close();

  const { document, window } = await page(await bundled(), indexedDB);
  for (let i = 0; i < 40 && shownIds(document).length === 0; i++) await settle();
  assert.deepEqual(shownIds(document), Array.from({ length: 25 }, (_, i) => `m${35 + i}`), 'the newest 25 chat lines replay');
  /** @returns {Promise<string[]>} */
  const storedIds = async () => {
    const after = await openDb({ indexedDB });
    const ids = await new Promise((resolve) => {
      const req = after.transaction('messages').objectStore('messages').getAllKeys();
      req.onsuccess = () => resolve(req.result);
    });
    after.close();
    return /** @type {string[]} */ (ids);
  };
  let stored = await storedIds();
  for (let i = 0; i < 40 && stored.filter((id) => id.startsWith('m')).length > 50; i++) {
    await settle();
    stored = await storedIds();
  }
  assert.deepEqual(
    stored.filter((id) => id.startsWith('m')).sort(),
    Array.from({ length: 50 }, (_, i) => `m${10 + i}`).sort(),
    'the newest 50 chat lines are kept',
  );
  assert.equal(stored.filter((id) => !id.startsWith('m')).length, 30, 'presence lines newer than the cutoff are kept');
  await window.happyDOM.close();
});

test('the load-time bound runs before replay: a line stored after replay removes no replayed row (TDF-0057)', async () => {
  const indexedDB = new IDBFactory();
  const db = await openDb({ indexedDB });
  const base = { roomID: '1', user: 'bob', toUser: '', kind: 'public', avatar: '', color: '', size: '', family: '', text: 'hi', ircFlag: '0', lineBreakFlag: '0' };
  const t = db.transaction('messages', 'readwrite');
  for (let i = 0; i < 60; i++) {
    const mTime = String(1000 + i);
    t.objectStore('messages').put({ ...base, id: `m${i}`, mTime, receivedAt: Date.now() - 60_000 + i, orderKey: Number(mTime) * 1000 });
  }
  await new Promise((resolve) => (t.oncomplete = resolve));
  db.close();

  /** @type {Set<string>} */
  const everShown = new Set();
  // The first poll carries a line newer than every stored one, stored just after replay.
  const { document, window } = await page(await bundled(), indexedDB, {
    early: [um('9001', 'carol', 'new', '2000')],
    beforeEval: (w) => {
      new w.MutationObserver(() => {
        for (const id of shownIds(w.document)) everShown.add(id);
      }).observe(w.document.body, { childList: true, subtree: true });
    },
  });
  for (let i = 0; i < 40 && !shownIds(document).includes('9001'); i++) await settle();
  for (let i = 0; i < 4; i++) await settle();
  const replayed = Array.from({ length: 25 }, (_, i) => `m${35 + i}`);
  const kept = Array.from({ length: 50 }, (_, i) => `m${10 + i}`);
  assert.deepEqual(shownIds(document), [...replayed, '9001'], 'every replayed row stays beside the new line');
  assert.ok(![...everShown].some((id) => Number(id.slice(1)) < 10 && id.startsWith('m')), 'pruned lines were never replayed');
  const after = await openDb({ indexedDB });
  const stored = await new Promise((resolve) => {
    const req = after.transaction('messages').objectStore('messages').getAllKeys();
    req.onsuccess = () => resolve(req.result);
  });
  after.close();
  assert.deepEqual([.../** @type {string[]} */ (stored)].sort(), [...kept, '9001'].sort(), 'storage grows past 50 until the next load');
  await window.happyDOM.close();
});

for (const [label, days, replays] of /** @type {const} */ ([
  ['a stored 0 days', 0, false],
  ['a stored 1 day', 1, true],
  ['a legacy no-limit days value', null, true],
  ['a stored days value no cutoff can be made from', 'x', true],
])) {
  test(`${label} migrates to Chat history ${replays ? 'on' : 'off'} and is retired (TDF-0033.5)`, async () => {
    const DAY = 86_400_000;
    const indexedDB = new IDBFactory();
    const db = await openDb({ indexedDB });
    const s = db.transaction('settings', 'readwrite');
    s.objectStore('settings').put({ key: 'retentionDays', value: days });
    await new Promise((resolve) => (s.oncomplete = resolve));
    const base = { roomID: '1', user: 'bob', toUser: '', kind: 'public', avatar: '', color: '', size: '', family: '', text: 'hi', ircFlag: '0', lineBreakFlag: '0' };
    const t = db.transaction('messages', 'readwrite');
    // Ten days old: outside the window a 1-day setting set; no age bound applies to storage.
    for (let i = 0; i < 5; i++) {
      const mTime = String(1000 + i);
      t.objectStore('messages').put({ ...base, id: `m${i}`, mTime, receivedAt: Date.now() - 10 * DAY + i * 1000, orderKey: Number(mTime) * 1000 });
    }
    await new Promise((resolve) => (t.oncomplete = resolve));
    db.close();

    const { document, window } = await page(await bundled(), indexedDB);
    for (let i = 0; i < 20 && shownIds(document).length === 0 && replays; i++) await settle();
    await settle();
    assert.deepEqual(shownIds(document), replays ? ['m0', 'm1', 'm2', 'm3', 'm4'] : []);
    const after = await openDb({ indexedDB });
    const rows = await new Promise((resolve) => {
      const req = after.transaction('settings').objectStore('settings').getAll();
      req.onsuccess = () => resolve(req.result);
    });
    after.close();
    const keys = rows.map((r) => r.key);
    assert.ok(!keys.includes('retentionDays'), 'retentionDays deleted');
    assert.deepEqual(rows.find((r) => r.key === 'historyCount'), { key: 'historyCount', value: replays ? 25 : 0 });
    await window.happyDOM.close();
  });
}

test('a stored record that will not render is skipped with a notice; the rest replay', async () => {
  const indexedDB = new IDBFactory();
  const db = await openDb({ indexedDB });
  const base = { roomID: '1', mTime: '', user: 'bob', toUser: '', kind: 'public', avatar: '', color: '', size: '', family: '', ircFlag: '0', lineBreakFlag: '0' };
  // Two lines, under the per-room storage bound (core/historyDelete.js). Seeded raw, so each
  // carries the orderKey history would compute (TDF-0031).
  const now = Date.now();
  const t = db.transaction('messages', 'readwrite');
  t.objectStore('messages').put({ ...base, id: 'good', mTime: '100', text: 'fine', receivedAt: now - 2, orderKey: 100_000 });
  t.objectStore('messages').put({ ...base, id: 'bad', mTime: '101', text: 42, receivedAt: now - 1, orderKey: 101_000 });
  await new Promise((resolve) => (t.oncomplete = resolve));
  db.close();

  const { document } = await page(await bundled(), indexedDB);
  assert.deepEqual(shownIds(document), ['good']);
  assert.match(document.querySelector('#tdf-chat .tdf-notice').textContent, /1 stored message could not be shown/);
  assert.equal(document.getElementById('chatContainer').style.visibility, 'hidden');
});

test('a later version opened in another tab shows one notice to reload', async () => {
  const indexedDB = new IDBFactory();
  const { document, poll } = await page(await bundled(), indexedDB);
  const req = indexedDB.open('tdf-chat-2', DB_VERSION + 1);
  let blocked = false;
  req.onblocked = () => {
    blocked = true;
  };
  await new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result.close());
    req.onerror = () => reject(req.error);
  });
  assert.equal(blocked, false);
  poll(um('1', 'bob', 'after', '100'), um('2', 'carol', 'again', '101'));
  await settle();
  const notices = [...document.querySelectorAll('#tdf-chat .tdf-notice')].map((el) => el.textContent);
  assert.equal(notices.filter((t) => /updated in another tab; reload this tab/.test(t)).length, 1);
  assert.deepEqual(shownIds(document), ['1', '2']);
});

test('a failure after the view mounts restores the original chat, as the banner says', async () => {
  const globals = {
    ResizeObserver: class {
      constructor() {
        throw new Error('observer broke');
      }
    },
  };
  const { document } = await page(await bundled(), new IDBFactory(), { globals });
  assert.equal(document.getElementById('tdf-chat'), null);
  assert.equal(document.getElementById('tdf-chat-style'), null);
  assert.equal(document.documentElement.dataset.tdfTheme, undefined, 'the page is not left themed');
  assert.equal(document.getElementById('chatContainer').style.visibility, '');
  assert.match(document.querySelector('[role="status"]').textContent, /did not start \(observer broke\); showing the original chat/);
});

test('a successful start publishes the avatar resolver for the rail and the profile flyout', async () => {
  const { window } = await page(await bundled(), new IDBFactory());
  assert.ok(window.document.getElementById('tdf-chat'), 'overlay mounted');
  assert.equal(typeof window.__tdfChat2Avatars?.resolve, 'function');
  // TDF-0075: the saved users the rail's Recently online rows read.
  assert.equal(typeof window.__tdfChat2Seen?.get, 'function');
});

test('a start that fails after the avatar resolver is published removes it', async () => {
  const globals = {
    ResizeObserver: class {
      constructor() {
        throw new Error('observer broke');
      }
    },
  };
  const { window, document } = await page(await bundled(), new IDBFactory(), { globals });
  assert.match(document.querySelector('[role="status"]').textContent, /did not start \(observer broke\)/);
  assert.equal('__tdfChat2Avatars' in window, false);
  assert.equal('__tdfChat2Seen' in window, false);
});

test('the site include behaves as the userscript: overlays, stores and replays', async () => {
  const include = await included();
  const indexedDB = new IDBFactory();
  const first = await page(include, indexedDB);
  assert.ok(first.document.getElementById('tdf-chat'), 'overlay mounted');
  assert.ok(first.document.getElementById('tdf-composer-style'), 'composer feature installed');
  first.poll(um('1', 'bob', 'hello', '100'));
  await settle();
  assert.deepEqual(shownIds(first.document), ['1']);

  const second = await page(include, indexedDB);
  assert.deepEqual(shownIds(second.document), ['1']);
});

test('with both the userscript and the site include on a page, the interface is created once', async () => {
  const indexedDB = new IDBFactory();
  const { window, document, poll } = await page(await bundled(), indexedDB);
  window.eval(await included());
  await settle();
  assert.equal(window.__tdfChat2Loaded, true);
  assert.equal(document.querySelectorAll('#tdf-chat').length, 1);
  assert.equal(document.querySelectorAll('#tdf-chat-style').length, 1);
  assert.equal(document.querySelectorAll('#tdf-composer-style').length, 1);
  poll(um('1', 'bob', 'once', '100'));
  await settle();
  assert.deepEqual(shownIds(document), ['1']);
  const db = await openDb({ indexedDB });
  const req = db.transaction('messages').objectStore('messages').count();
  const stored = await new Promise((resolve) => (req.onsuccess = () => resolve(req.result)));
  db.close();
  assert.equal(stored, 1);
});

test('from <head>, nothing mounts while loading, everything mounts at DOMContentLoaded, and the page fades in after load', async () => {
  const indexedDB = new IDBFactory();
  const head = await headPage(await included(), indexedDB, { onload: [um('1', 'bob', 'at onload', '100')] });
  const { document } = head;
  assert.equal(head.window.__tdfChat2Loaded, true);
  assert.equal(document.getElementById('tdf-chat') === null, true);
  assert.equal(cloaked(document), true, 'cloaked while loading');
  assert.deepEqual(banners(document), []);

  await head.ready();
  assert.ok(document.getElementById('tdf-chat'), 'overlay mounted');
  assert.ok(document.getElementById('tdf-rail'), 'rail mounted');
  assert.ok(document.getElementById('tdf-composer-style'), 'composer installed');
  for (const feature of ['gallery', 'options', 'tagging']) {
    assert.ok(document.getElementById(`tdf-${feature}-style`), `${feature} started`);
  }
  assert.equal(cloaked(document), true, 'still cloaked: every feature is ready, but the engine has not laid the page out');
  assert.deepEqual(banners(document), []);
  assert.deepEqual(shownIds(document), ['1'], 'the onload message is shown');

  // The engine's own onload, assigned after the include ran, runs before the reveal.
  let laidOut = false;
  head.window.addEventListener('load', () => (laidOut = true));
  await head.load();
  assert.equal(laidOut, true);
  assert.equal(cloaked(document), false, 'revealed after window load');
  assert.ok(document.getElementById(CLOAK_ID), 'fading in');
  await new Promise((r) => setTimeout(r, CLOAK_FADE_MS + 40));
  assert.equal(document.getElementById(CLOAK_ID), null, 'removed after the fade');

  const again = await page(await included(), indexedDB);
  assert.deepEqual(shownIds(again.document), ['1'], 'and stored');
});

test('from <head>, a start that never reports ready is shown by the failsafe, which names what is pending', async () => {
  // An open that never answers: the core and the features with their own database hang.
  const hung = { open: () => ({}) };
  /** @type {Array<() => void>} */
  const failsafe = [];
  const warnings = [];
  const head = await headPage(await included(), hung, {
    beforeEval: (window) => {
      const setTimeout = window.setTimeout.bind(window);
      window.setTimeout = (fn, ms, ...rest) => (ms === CLOAK_MS ? (failsafe.push(fn), 0) : setTimeout(fn, ms, ...rest));
      window.console.warn = (...args) => warnings.push(args.join(' '));
    },
  });
  await head.ready();
  await head.load();
  assert.equal(cloaked(head.document), true, 'window load alone does not reveal it');
  assert.equal(failsafe.length, 1);
  failsafe[0]();
  assert.equal(cloaked(head.document), false);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /still starting after 8 s \(waiting on core, [^)]*\); showing the page\./);
  for (const name of ['tagging', 'rail']) assert.ok(warnings[0].includes(name), `${name} named`);
  assert.doesNotMatch(warnings[0], /window load/);
});

test('from <head>, with every feature ready but no window load, the failsafe names the load', async () => {
  /** @type {Array<() => void>} */
  const failsafe = [];
  const warnings = [];
  const head = await headPage(await included(), new IDBFactory(), {
    beforeEval: (window) => {
      const setTimeout = window.setTimeout.bind(window);
      window.setTimeout = (fn, ms, ...rest) => (ms === CLOAK_MS ? (failsafe.push(fn), 0) : setTimeout(fn, ms, ...rest));
      window.console.warn = (...args) => warnings.push(args.join(' '));
    },
  });
  await head.ready();
  assert.equal(cloaked(head.document), true);
  failsafe[0]();
  assert.equal(cloaked(head.document), false);
  assert.match(warnings[0], /\(waiting on window load\)/);
});

test('from <head>, a feature that will not start does not hold the reveal', async () => {
  // No user list, so no rail; and a composer whose start throws.
  const head = await headPage(await included(), new IDBFactory(), {
    body: '<div id="chatContainer" style="height:300px"></div><input type="checkbox" id="autoScrollID" checked><textarea id="optionsBar"></textarea>',
    beforeEval: (window) => {
      const append = window.document.head.appendChild.bind(window.document.head);
      window.document.head.appendChild = (node) => {
        if (node.id === 'tdf-composer-style') throw new Error('composer broke');
        return append(node);
      };
    },
  });
  await head.ready();
  assert.ok(head.document.getElementById('tdf-chat'), 'overlay mounted');
  assert.equal(head.document.getElementById('tdf-rail'), null);
  assert.equal(cloaked(head.document), true);
  await head.load();
  assert.equal(cloaked(head.document), false);
});

test('from <head>, a participant that reports ready after window load still reveals the page', async () => {
  // Every database open succeeds only once released, so the core is still pending at load.
  const real = new IDBFactory();
  /** @type {Array<() => void>} */
  const held = [];
  let holding = true;
  const indexedDB = {
    open(...args) {
      const req = real.open(...args);
      const dispatch = req.dispatchEvent.bind(req);
      req.dispatchEvent = (event) => (holding && event.type === 'success' ? (held.push(() => dispatch(event)), true) : dispatch(event));
      return req;
    },
  };
  /** @type {Array<() => void>} */
  const failsafe = [];
  const head = await headPage(await included(), indexedDB, {
    beforeEval: (window) => {
      const setTimeout = window.setTimeout.bind(window);
      window.setTimeout = (fn, ms, ...rest) => (ms === CLOAK_MS ? (failsafe.push(fn), 0) : setTimeout(fn, ms, ...rest));
    },
  });
  await head.ready();
  await head.load();
  assert.ok(held.length > 0, 'an open is held');
  assert.equal(head.document.getElementById('tdf-chat'), null, 'the core is still pending');
  assert.equal(cloaked(head.document), true, 'load alone does not reveal it');

  holding = false;
  for (const fn of held.splice(0)) fn();
  await settle();
  assert.ok(head.document.getElementById('tdf-chat'), 'overlay mounted');
  assert.equal(cloaked(head.document), false, 'revealed once the last participant reported');
  assert.equal(failsafe.length, 1, 'the failsafe was armed but never ran');
});

for (const { feature, hook } of [
  { feature: 'tagging', hook: 'append' },
  { feature: 'gallery', hook: 'append' },
  { feature: 'options', hook: 'append' },
  { feature: 'rail', hook: 'roomIcon' },
]) {
  test(`from <head>, a ${feature} start that throws does not hold the reveal`, async () => {
    let thrown = false;
    const fail = () => {
      thrown = true;
      throw new Error(`${feature} broke`);
    };
    /** @type {Array<() => void>} */
    const failsafe = [];
    const head = await headPage(await included(), new IDBFactory(), {
      beforeEval: (window) => {
        const { document } = window;
        const setTimeout = window.setTimeout.bind(window);
        window.setTimeout = (fn, ms, ...rest) => (ms === CLOAK_MS ? (failsafe.push(fn), 0) : setTimeout(fn, ms, ...rest));
        window.console.error = () => {};
        if (hook === 'append') {
          const append = document.head.appendChild.bind(document.head);
          document.head.appendChild = (node) => (node.id === `tdf-${feature}-style` ? fail() : append(node));
        } else {
          const get = document.getElementById.bind(document);
          document.getElementById = (id) => (id === 'roomIcon' ? fail() : get(id));
        }
      },
    });
    await head.ready();
    assert.equal(thrown, true, `${feature}'s start threw`);
    assert.ok(head.document.getElementById('tdf-chat'), 'overlay mounted');
    assert.equal(cloaked(head.document), true);
    await head.load();
    assert.equal(cloaked(head.document), false);
    assert.equal(failsafe.length, 1, 'the failsafe was armed but never ran');
  });
}

test('from <head>, a page with no chat container exits silently and lifts the cloak', async () => {
  const head = await headPage(await included(), new IDBFactory(), { body: '<p>login</p>' });
  assert.equal(cloaked(head.document), true);
  await head.ready();
  assert.equal(head.document.getElementById('tdf-chat') === null, true);
  assert.equal(cloaked(head.document), false);
  assert.deepEqual(banners(head.document), []);
});

test('from <head>, an unrecognised engine lifts the cloak and shows why', async () => {
  const head = await headPage(await included(), new IDBFactory(), { globals: { receiveMesReq: undefined } });
  await head.ready();
  assert.equal(cloaked(head.document), false);
  assert.match(banners(head.document).join('|'), /the chat engine was not recognised/);
});

test('from <head>, a start failure lifts the cloak and shows the banner', async () => {
  const globals = {
    ResizeObserver: class {
      constructor() {
        throw new Error('observer broke');
      }
    },
  };
  const head = await headPage(await included(), new IDBFactory(), { globals });
  await head.ready();
  assert.equal(head.document.getElementById('tdf-chat') === null, true);
  assert.equal(cloaked(head.document), false);
  assert.match(banners(head.document).join('|'), /did not start \(observer broke\)/);
});

test('an open blocked by an older build lifts the cloak and waits with a banner, then mounts', async () => {
  const indexedDB = new IDBFactory();
  // An older build's tab: a version 1 connection that does not close itself on versionchange.
  const old = await new Promise((resolve, reject) => {
    const req = indexedDB.open('tdf-chat-2', 1);
    req.onupgradeneeded = () => {
      const v1 = req.result;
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
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const head = await headPage(await included(), indexedDB);
  await head.ready();
  const { document } = head;
  assert.equal(document.getElementById('tdf-chat') === null, true);
  assert.equal(cloaked(document), false, 'the original chat shows while waiting');
  assert.match(banners(document).join('|'), /waiting for another TDF Chat tab to close/);
  head.poll(um('1', 'bob', 'while blocked', '100'));

  old.close();
  await settle();
  assert.ok(document.getElementById('tdf-chat'), 'mounted once the blocker closed');
  assert.deepEqual(banners(document), [], 'banner removed');
  assert.deepEqual(shownIds(document), ['1'], 'the message polled while blocked is shown');

  const again = await page(await included(), indexedDB);
  assert.deepEqual(shownIds(again.document), ['1'], 'and stored');
});

test('two tabs on the same build both mount with no wait, and both keep storing', async () => {
  const indexedDB = new IDBFactory();
  const a = await page(await included(), indexedDB);
  const b = await page(await included(), indexedDB);
  for (const tab of [a, b]) {
    assert.ok(tab.document.getElementById('tdf-chat'));
    assert.deepEqual(banners(tab.document), []);
  }
  a.poll(um('1', 'bob', 'from a', '100'));
  b.poll(um('2', 'carol', 'from b', '101'));
  await settle();
  const c = await page(await included(), indexedDB);
  assert.deepEqual(shownIds(c.document), ['1', '2']);
});

test('placed at the end of the body the include still mounts without a cloak', async () => {
  // A classic script at the end of the body runs while the document is still loading, with
  // the chat markup already parsed.
  let added = false;
  const shell = await page(await included(), new IDBFactory(), {
    loading: true,
    beforeEval: (window) => {
      new window.MutationObserver((records) => {
        for (const r of records) for (const n of r.addedNodes) if (n.id === CLOAK_ID) added = true;
      }).observe(window.document.documentElement, { childList: true, subtree: true });
    },
  });
  const { window, document } = shell;
  assert.equal(cloaked(document), false, 'not cloaked while loading');
  Object.defineProperty(document, 'readyState', { value: 'interactive', configurable: true });
  document.dispatchEvent(new window.Event('DOMContentLoaded'));
  await settle();
  assert.ok(document.getElementById('tdf-chat'), 'overlay mounted');
  assert.equal(cloaked(document), false);
  assert.equal(added, false, 'no cloak was ever inserted');
});

// TDF-0033.2: server-history blocks, through the built bundle.

/** Poll as the engine's first, history poll: `showHistory` set on entry, cleared by its end. */
const historyPoll = (shell, ...raw) => {
  shell.window.showHistory = 1;
  shell.poll(...raw);
  shell.window.showHistory = 0;
};
const blockHeadOf = (document) => document.querySelector('#tdf-chat .tdf-block-head');
const storedBlockStates = async (indexedDB) => {
  const db = await openDb({ indexedDB });
  const row = await new Promise((resolve) => {
    const req = db.transaction('settings').objectStore('settings').get('serverHistoryBlocks');
    req.onsuccess = () => resolve(req.result);
  });
  db.close();
  return row?.value;
};

test('the history poll shows as one block whose collapsed state survives a reload', async () => {
  const bundle = await bundled();
  const indexedDB = new IDBFactory();
  const first = await page(bundle, indexedDB);
  historyPoll(first, um('1', 'bob', 'old', '100'), um('2', 'carol', 'older', '101'));
  first.poll(um('3', 'bob', 'live', '102'));
  await settle();
  const head = blockHeadOf(first.document);
  assert.equal(head.textContent, "From the chat's server history (2)");
  assert.equal(head.nextElementSibling.dataset.id, '1');
  assert.equal(head.getAttribute('aria-expanded'), 'false', 'arrives collapsed (TDF-0090)');
  const block = first.document.querySelector('#tdf-chat [data-id="1"]').dataset.block;
  assert.deepEqual(await storedBlockStates(indexedDB), { [block]: true }, 'its first state is stored');
  head.click();
  await settle();
  assert.equal(head.getAttribute('aria-expanded'), 'true');
  head.click();
  await settle();
  assert.equal(head.getAttribute('aria-expanded'), 'false');
  assert.deepEqual(await storedBlockStates(indexedDB), { [block]: true });

  // A reload replays the block collapsed; this load's own history poll re-delivers nothing new.
  const second = await page(bundle, indexedDB);
  historyPoll(second, um('1', 'bob', 'old', '100'));
  await settle();
  const heads = second.document.querySelectorAll('#tdf-chat .tdf-block-head');
  assert.equal(heads.length, 1, 'a re-delivered record keeps its first block');
  assert.equal(heads[0].getAttribute('aria-expanded'), 'false');
  assert.ok(second.document.querySelector('#tdf-chat [data-id="2"]').classList.contains('tdf-block-hidden'));
  assert.ok(!second.document.querySelector('#tdf-chat [data-id="3"]').classList.contains('tdf-block-hidden'));
  for (const { window } of [first, second]) await window.happyDOM.close();
});

test('with Chat history off a block still toggles, but its state is not stored', async () => {
  const bundle = await bundled();
  const indexedDB = new IDBFactory();
  const db = await openDb({ indexedDB });
  await createSettings(db).set('historyCount', 0);
  db.close();
  const shell = await page(bundle, indexedDB);
  historyPoll(shell, um('1', 'bob', 'old', '100'));
  await settle();
  const head = blockHeadOf(shell.document);
  assert.equal(head.getAttribute('aria-expanded'), 'false');
  head.click();
  await settle();
  assert.equal(head.getAttribute('aria-expanded'), 'true');
  assert.equal(await storedBlockStates(indexedDB), undefined);
  await shell.window.happyDOM.close();
});

/**
 * Make one IDBObjectStore method throw for one row (the block-state row by default) until the
 * returned restore runs.
 * @param {'get' | 'put'} method
 * @param {string} [row]
 */
const failBlockState = (method, row = 'serverHistoryBlocks') => {
  const original = IDBObjectStore.prototype[method];
  IDBObjectStore.prototype[method] = function (...args) {
    const key = method === 'get' ? args[0] : args[0]?.key;
    if (key === row) throw new DOMException('injected', 'UnknownError');
    return original.apply(this, args);
  };
  return () => {
    IDBObjectStore.prototype[method] = original;
  };
};
const noticeTexts = (document) => [...document.querySelectorAll('#tdf-chat .tdf-notice')].map((el) => el.textContent);

test('a failed block-state read shows blocks collapsed with a notice saying why, and stores no first state', async () => {
  const bundle = await bundled();
  const indexedDB = new IDBFactory();
  const restore = failBlockState('get');
  let shell;
  try {
    shell = await page(bundle, indexedDB);
    historyPoll(shell, um('1', 'bob', 'old', '100'));
    await settle();
  } finally {
    restore();
  }
  assert.ok(
    noticeTexts(shell.document).some((t) => /Server history blocks shown collapsed: their state was not read \(injected\)/.test(t)),
  );
  const head = blockHeadOf(shell.document);
  assert.equal(head.getAttribute('aria-expanded'), 'false');
  assert.equal(await storedBlockStates(indexedDB), undefined, 'a state never read is not overwritten');
  head.click();
  await settle();
  assert.equal(head.getAttribute('aria-expanded'), 'true', 'blocks still toggle');
  await shell.window.happyDOM.close();
});

test('a failed load-time prune says why in a notice, and replay still runs', async () => {
  const indexedDB = new IDBFactory();
  const db = await openDb({ indexedDB });
  await createSettings(db).set('historyCount', 25);
  const base = { roomID: '1', user: 'bob', toUser: '', kind: 'public', avatar: '', color: '', size: '', family: '', text: 'hi', ircFlag: '0', lineBreakFlag: '0' };
  const t = db.transaction('messages', 'readwrite');
  for (let i = 0; i < 60; i++) {
    const mTime = String(1000 + i);
    t.objectStore('messages').put({ ...base, id: `m${i}`, mTime, receivedAt: Date.now() - 60_000 + i, orderKey: Number(mTime) * 1000 });
  }
  await new Promise((resolve) => (t.oncomplete = resolve));
  db.close();
  // The prune is the only reader of this index in a readwrite transaction.
  const original = IDBObjectStore.prototype.index;
  IDBObjectStore.prototype.index = function (name) {
    if (this.name === 'messages' && name === 'roomID_orderKey' && this.transaction.mode === 'readwrite') throw new DOMException('injected', 'UnknownError');
    return original.call(this, name);
  };
  let shell;
  try {
    shell = await page(await bundled(), indexedDB);
    for (let i = 0; i < 40 && shownIds(shell.document).length === 0; i++) await settle();
  } finally {
    IDBObjectStore.prototype.index = original;
  }
  assert.ok(noticeTexts(shell.document).some((t) => /^Stored chat history not trimmed on load \(.*injected.*\)$/.test(t)));
  assert.deepEqual(shownIds(shell.document), Array.from({ length: 25 }, (_, i) => `m${35 + i}`), 'replay still runs');
  await shell.window.happyDOM.close();
});

test('a failed block-state write raises a notice, and the block still toggles', async () => {
  const bundle = await bundled();
  const indexedDB = new IDBFactory();
  const shell = await page(bundle, indexedDB);
  historyPoll(shell, um('1', 'bob', 'old', '100'));
  await settle();
  const head = blockHeadOf(shell.document);
  // The throw lands in the read-modify-write callback, so the transaction aborts (AbortError).
  const restore = failBlockState('put');
  try {
    head.click();
    await settle();
  } finally {
    restore();
  }
  assert.equal(head.getAttribute('aria-expanded'), 'true');
  assert.ok(noticeTexts(shell.document).some((t) => /Server history block state not saved: \S/.test(t)));
  // Only the block's first state, settled collapsed when it rendered (TDF-0090), was stored;
  // the failed expand never reached the store.
  assert.deepEqual(Object.values((await storedBlockStates(indexedDB)) ?? {}), [true]);
  await shell.window.happyDOM.close();
});

/**
 * Make one IDBObjectStore method throw on the seenUsers store until the returned restore runs.
 * @param {'getAll' | 'put'} method
 */
const failSeenUsers = (method) => {
  const original = IDBObjectStore.prototype[method];
  IDBObjectStore.prototype[method] = function (...args) {
    if (this.name === 'seenUsers') throw new DOMException('injected', 'UnknownError');
    return original.apply(this, args);
  };
  return () => {
    IDBObjectStore.prototype[method] = original;
  };
};
const seenNotices = (document) => noticeTexts(document).filter((t) => /Recently online profiles storage failed/.test(t));

test('a failed seen-users load, before the view exists, is shown as a notice once the view is up', async () => {
  const bundle = await bundled();
  const indexedDB = new IDBFactory();
  const restore = failSeenUsers('getAll');
  let shell;
  try {
    shell = await page(bundle, indexedDB);
    await settle();
  } finally {
    restore();
  }
  assert.deepEqual(seenNotices(shell.document), ['Recently online profiles storage failed: injected']);
  await shell.window.happyDOM.close();
});

test('failed seen-users writes raise a notice, once for a repeated reason', async () => {
  const bundle = await bundled();
  const indexedDB = new IDBFactory();
  const shell = await page(bundle, indexedDB);
  await settle();
  const seen = shell.window.__tdfChat2Seen;
  const restore = failSeenUsers('put');
  try {
    seen.remember({ uuID: 'u1', userID: '1', rawName: 'bob' });
    seen.remember({ uuID: 'u2', userID: '2', rawName: 'amy' });
    await settle();
  } finally {
    restore();
  }
  assert.deepEqual(seenNotices(shell.document), ['Recently online profiles storage failed: injected']);
  await shell.window.happyDOM.close();
});

// TDF-0090: Collapse server history automatically is removed.

/** Open the rail's Settings flyout and return the checkbox labelled `label`, or undefined. */
const settingsBox = async (shell, label) => {
  shell.document.querySelector('.tdf-rail-icon-btn[data-panel="settings"]').click();
  await settle();
  const row = [...shell.document.querySelectorAll('label.tdf-opt-row')].find((r) => r.textContent === label);
  return row?.querySelector('input');
};
const withRail = {
  body: '<div id="chatContainer" style="height:300px"></div><input type="checkbox" id="autoScrollID" checked><div id="userContainer"></div>',
};

test('a stored Collapse server history automatically value is deleted at load, and blocks still arrive collapsed', async () => {
  const bundle = await bundled();
  const indexedDB = new IDBFactory();
  const db = await openDb({ indexedDB });
  // As an earlier build stored it, off: it no longer decides anything.
  await new Promise((resolve) => {
    const t = db.transaction('settings', 'readwrite');
    t.objectStore('settings').put({ key: 'autoCollapseServerHistory', value: false });
    t.oncomplete = resolve;
  });
  db.close();
  const shell = await page(bundle, indexedDB, withRail);
  historyPoll(shell, um('1', 'bob', 'old', '100'));
  await settle();
  assert.equal(blockHeadOf(shell.document).getAttribute('aria-expanded'), 'false');
  const after = await openDb({ indexedDB });
  const row = await new Promise((resolve) => {
    const req = after.transaction('settings').objectStore('settings').get('autoCollapseServerHistory');
    req.onsuccess = () => resolve(req.result);
  });
  after.close();
  assert.equal(row, undefined, 'the retired row is gone');
  assert.equal(await settingsBox(shell, 'Collapse server history automatically'), undefined, 'no Settings control');
  await shell.window.happyDOM.close();
});

test('ticking a Settings checkbox leaves the blocks as they are', async () => {
  const bundle = await bundled();
  const indexedDB = new IDBFactory();
  const shell = await page(bundle, indexedDB, withRail);
  historyPoll(shell, um('1', 'bob', 'old', '100'));
  await settle();
  const head = blockHeadOf(shell.document);
  head.click();
  await settle();
  const box = await settingsBox(shell, 'Include my images');
  box.checked = true;
  box.dispatchEvent(new shell.window.Event('change'));
  await settle();
  assert.equal(head.getAttribute('aria-expanded'), 'true');
  await shell.window.happyDOM.close();
});

// TDF-0090: the look-back gate, end to end.

/** A poll reply's Date header at the page clock's now. */
const datedReply = (window) => {
  window.receiveMesReq.getResponseHeader = (name) =>
    name.toLowerCase() === 'date' ? new Date(window.Date.now()).toUTCString() : null;
};
const pageNowS = () => Math.floor(PAGE_EPOCH_MS / 1000);

test('every poll reply writes the room heartbeat', async () => {
  const shell = await page(await bundled(), new IDBFactory(), { firstLogin: true });
  assert.equal(shell.window.localStorage.getItem('tdfChat2.lastAlive.1'), null, 'none before a poll');
  shell.poll(um('1', 'bob', 'hi', '100'));
  await settle();
  const beat = Number(shell.window.localStorage.getItem('tdfChat2.lastAlive.1'));
  assert.ok(Math.abs(beat - shell.window.Date.now()) < 5000, 'written at the page clock');
  await shell.window.happyDOM.close();
});

test('a reconnect within 300 s shows what was seen plus the gap, and none of the unseen backlog', async () => {
  const bundle = await bundled();
  const indexedDB = new IDBFactory();
  const now = pageNowS();
  // The first session sees two lines live, then goes.
  const first = await page(bundle, indexedDB, { firstLogin: true });
  first.poll(um('1', 'bob', 'seen one', String(now - 900)), um('2', 'carol', 'seen two', String(now - 800)));
  await settle();
  const lastAlive = Number(first.window.localStorage.getItem('tdfChat2.lastAlive.1'));
  await first.window.happyDOM.close();
  // Two minutes later it is back. The history poll carries a line the session never saw from
  // before it went, the two it saw, and two sent while it was gone.
  const second = await page(bundle, indexedDB, {
    firstLogin: true,
    beforeEval: (window) => {
      window.localStorage.setItem('tdfChat2.lastAlive.1', String(lastAlive - 120_000));
      datedReply(window);
    },
  });
  historyPoll(
    second,
    um('0', 'dave', 'never seen', String(now - 1000)),
    um('1', 'bob', 'seen one', String(now - 900)),
    um('2', 'carol', 'seen two', String(now - 800)),
    um('3', 'erin', 'missed one', String(now - 60)),
    um('4', 'frank', 'missed two', String(now - 10)),
  );
  await settle();
  assert.deepEqual(shownIds(second.document), ['1', '2', '3', '4']);
  const row = (id) => second.document.querySelector(`#tdf-chat [data-id="${id}"]`);
  assert.equal(second.document.querySelector('#tdf-chat .tdf-block-head'), null, 'no block: nothing is collapsed');
  for (const id of ['1', '2']) assert.ok(!row(id).classList.contains('tdf-block-hidden'), `seen ${id} stays open, whatever its age`);
  for (const id of ['3', '4']) {
    assert.ok(row(id).classList.contains('tdf-ghost'), `missed ${id} is ghosted`);
    assert.ok(!row(id).classList.contains('tdf-block-hidden'), `missed ${id} is expanded`);
  }
  await second.window.happyDOM.close();
});

test('a first login shows no unseen history open: the backlog and seen lines past 5 minutes are collapsed', async () => {
  const bundle = await bundled();
  const indexedDB = new IDBFactory();
  const now = pageNowS();
  const first = await page(bundle, indexedDB, { firstLogin: true });
  first.poll(um('1', 'bob', 'seen long ago', String(now - 3600)), um('2', 'carol', 'seen just now', String(now - 60)));
  await settle();
  await first.window.happyDOM.close();
  // Back after an hour: a first login.
  const second = await page(bundle, indexedDB, {
    firstLogin: true,
    beforeEval: (window) => {
      window.localStorage.setItem('tdfChat2.lastAlive.1', String(window.Date.now() - 3_600_000));
      datedReply(window);
    },
  });
  historyPoll(second, um('5', 'dave', 'unseen', String(now - 30)), um('6', 'erin', 'too old', String(now - 4 * 3600)));
  await settle();
  assert.deepEqual(shownIds(second.document), ['1', '2', '5'], 'nothing past 3 hours');
  const heads = [...second.document.querySelectorAll('#tdf-chat .tdf-block-head')];
  assert.deepEqual(
    heads.map((h) => [h.textContent, h.getAttribute('aria-expanded')]),
    [
      ['Earlier messages (1)', 'false'],
      ["From the chat's server history (1)", 'false'],
    ],
  );
  const hidden = (id) => second.document.querySelector(`#tdf-chat [data-id="${id}"]`).classList.contains('tdf-block-hidden');
  assert.deepEqual(['1', '2', '5'].map(hidden), [true, false, true]);
  // The Earlier messages block toggles, but its state is never stored.
  heads[0].click();
  await settle();
  assert.equal(hidden('1'), false);
  const stored = (await storedBlockStates(indexedDB)) ?? {};
  assert.ok(Object.keys(stored).every((id) => !id.startsWith('older:')), 'no Earlier messages state stored');
  await second.window.happyDOM.close();
});

/** Replace the page's localStorage with one whose heartbeat reads and writes fail as asked. */
const heartbeatStorage = (window, { read, write }) => {
  const real = window.localStorage;
  const beat = (k) => k.startsWith('tdfChat2.lastAlive.');
  const storage = {
    getItem: (k) => {
      if (read && beat(k)) throw new DOMException(read, 'UnknownError');
      return real.getItem(k);
    },
    setItem: (k, v) => {
      if (write && beat(k)) throw new DOMException(write, 'QuotaExceededError');
      real.setItem(k, v);
    },
    removeItem: (k) => real.removeItem(k),
  };
  Object.defineProperty(window, 'localStorage', { configurable: true, get: () => storage });
};
const heartbeatNotes = (document) => noticeTexts(document).filter((t) => /^Last active time not /.test(t));
const HEARTBEAT_READ_NOTE = 'Last active time not read; this load shows history as on a first login';
const HEARTBEAT_NOTE = 'Last active time not recorded; the next page load shows history from before it collapsed';

for (const [what, failing, notes] of [
  ['refuses reads and writes', { read: 'denied', write: 'full' }, [`${HEARTBEAT_READ_NOTE} (denied)`, `${HEARTBEAT_NOTE} (full)`]],
  ['refuses only writes', { write: 'full' }, [`${HEARTBEAT_NOTE} (full)`]],
  ['refuses only reads', { read: 'denied' }, [`${HEARTBEAT_READ_NOTE} (denied)`]],
]) {
  test(`a heartbeat storage that ${what} still starts and draws, saying so once`, async () => {
    const shell = await page(await bundled(), new IDBFactory(), {
      firstLogin: true,
      beforeEval: (window) => heartbeatStorage(window, failing),
    });
    shell.poll(um('1', 'bob', 'hi', '9990'));
    shell.poll(um('2', 'bob', 'again', '9991'));
    await settle();
    assert.deepEqual(shownIds(shell.document), ['1', '2']);
    assert.deepEqual(heartbeatNotes(shell.document).toSorted(), notes.toSorted());
    await shell.window.happyDOM.close();
  });
}

test('with no localStorage at all the heartbeat writes nothing and says nothing', async () => {
  const shell = await page(await bundled(), new IDBFactory(), {
    firstLogin: true,
    beforeEval: (window) => Object.defineProperty(window, 'localStorage', { configurable: true, get: () => undefined }),
  });
  shell.poll(um('1', 'bob', 'hi', '9990'));
  await settle();
  assert.deepEqual(shownIds(shell.document), ['1']);
  assert.deepEqual(heartbeatNotes(shell.document), []);
  await shell.window.happyDOM.close();
});

test('with Chat buffer off a reconnect draws only the gap lines', async () => {
  const bundle = await bundled();
  const indexedDB = new IDBFactory();
  const db = await openDb({ indexedDB });
  await createSettings(db).set('historyCount', 0);
  db.close();
  const now = pageNowS();
  const shell = await page(bundle, indexedDB, {
    firstLogin: true,
    beforeEval: (window) => {
      window.localStorage.setItem('tdfChat2.historyOff', '1');
      window.localStorage.setItem('tdfChat2.lastAlive.1', String(window.Date.now() - 100_000));
      datedReply(window);
    },
  });
  historyPoll(shell, um('1', 'bob', 'before the gap', String(now - 600)), um('2', 'carol', 'missed', String(now - 50)));
  await settle();
  assert.deepEqual(shownIds(shell.document), ['2']);
  await shell.window.happyDOM.close();
});

/** An indexedDB stand-in that records every touch, to prove the database is never opened. */
function recordingIndexedDB() {
  /** @type {string[]} */
  const touched = [];
  const db = new Proxy(
    {},
    {
      get(_, key) {
        touched.push(String(key));
        return undefined;
      },
    },
  );
  return { db, touched };
}

const turnOff = (window) => window.localStorage.setItem('tdfChat2.off', '1');

test('turned off, from <head>: no cloak, no overlay, no engine hook, no database; one switch link with both copies', async () => {
  const { db, touched } = recordingIndexedDB();
  /** @type {Record<string, unknown>} */
  const engine = {};
  const head = await headPage(await included(), db, {
    beforeEval: (window) => {
      turnOff(window);
      for (const key of ['createMessageDiv', 'handleMessages']) engine[key] = window[key];
    },
    onload: [um('1', 'bob', 'original chat', '100')],
  });
  const { window, document } = head;
  assert.equal(window.__tdfChat2Loaded, true);
  assert.equal(cloaked(document), false, 'never cloaked');
  assert.equal(document.getElementById(CLOAK_ID), null);

  await head.ready();
  window.eval(await bundled());
  await head.load();
  await settle();
  assert.equal(document.getElementById('tdf-chat'), null);
  assert.equal(document.getElementById('tdf-rail'), null);
  for (const style of ['tdf-chat-style', 'tdf-composer-style', 'tdf-gallery-style', 'tdf-options-style', 'tdf-tagging-style']) {
    assert.equal(document.getElementById(style), null, style);
  }
  assert.equal(document.documentElement.dataset.tdfTheme, undefined, 'no theme');
  assert.equal(document.getElementById('chatContainer').style.visibility, '', 'the original chat shows');
  assert.equal(document.getElementById('chatContainer').children.length, 1, 'the engine rendered its own line');
  for (const [key, fn] of Object.entries(engine)) assert.equal(window[key], fn, `${key} is not wrapped`);
  assert.deepEqual(touched, [], 'indexedDB never touched');
  assert.equal(window.__tdfChat2Avatars, undefined);
  assert.equal(window.__tdfChat2Seen, undefined);
  for (const flag of ['Composer', 'Gallery', 'Options', 'Profile', 'Rail', 'Tagging']) {
    assert.equal(window[`__tdfChat2${flag}`], undefined, `${flag} never started`);
  }
  const links = document.querySelectorAll('#tdf-chat2-switch');
  assert.equal(links.length, 1);
  assert.equal(links[0].textContent, 'Switch to Chat 2.0');
  assert.deepEqual(banners(document), []);
});

test('turned off, the switch link turns 2.0 back on and the reload replays stored history with settings intact', async () => {
  const bundle = await bundled();
  const indexedDB = new IDBFactory();
  const on = await page(bundle, indexedDB);
  on.poll(um('1', 'bob', 'kept', '100'), um('2', 'carol', 'also kept', '101'));
  await settle();
  const db = await openDb({ indexedDB });
  await createSettings(db).set('theme', 'dark');
  db.close();

  let reloads = 0;
  const off = await page(bundle, indexedDB, {
    beforeEval: (window) => {
      turnOff(window);
      window.location.reload = () => reloads++;
    },
  });
  assert.equal(off.document.getElementById('tdf-chat'), null);
  const link = off.document.getElementById('tdf-chat2-switch');
  assert.ok(link, 'switch link shown');
  link.dispatchEvent(new off.window.MouseEvent('click', { bubbles: true, cancelable: true }));
  assert.equal(reloads, 1);
  assert.equal(off.window.localStorage.getItem('tdfChat2.off'), null, 'recorded as on');

  // The reload: the same storage, now without the flag.
  const back = await page(bundle, indexedDB);
  assert.deepEqual(shownIds(back.document), ['1', '2']);
  assert.equal(back.document.documentElement.dataset.tdfTheme, 'dark');
  assert.equal(back.document.getElementById('tdf-chat2-switch'), null);
});

test('localStorage that throws reads as on: the overlay starts as before', async () => {
  const { document } = await page(await bundled(), new IDBFactory(), {
    beforeEval: (window) =>
      Object.defineProperty(window, 'localStorage', {
        configurable: true,
        get() {
          throw new Error('SecurityError');
        },
      }),
  });
  assert.ok(document.getElementById('tdf-chat'), 'overlay mounted');
  assert.equal(document.getElementById('tdf-chat2-switch'), null);
});

// TDF-0033.5, TDF-0084: Chat buffer (last 25, TDF-0056), turned off and on through the built bundle's Settings.

test('unticking Chat history deletes saved lines from storage and the view, stores nothing new, and a reload replays nothing; ticking it stores again', async () => {
  const bundle = await bundled();
  const indexedDB = new IDBFactory();
  const stored = async () => {
    const db = await openDb({ indexedDB });
    const n = await new Promise((resolve) => {
      const req = db.transaction('messages').objectStore('messages').count();
      req.onsuccess = () => resolve(req.result);
    });
    db.close();
    return n;
  };
  const shell = await page(bundle, indexedDB, withRail);
  shell.poll(um('1', 'bob', 'kept', '100'), um('2', 'carol', 'kept too', '101'));
  await settle();
  assert.equal(await stored(), 2);
  const box = await settingsBox(shell, 'Chat buffer (last 25)');
  assert.equal(box.checked, true, 'on for a member who never set it');

  box.checked = false;
  box.dispatchEvent(new shell.window.Event('change'));
  for (let i = 0; i < 20 && (await stored()) > 0; i++) await settle();
  assert.equal(await stored(), 0, 'saved lines deleted');
  assert.deepEqual(shownIds(shell.document), [], 'and gone from the view');

  shell.poll(um('3', 'dave', 'live', '102'));
  await settle();
  assert.deepEqual(shownIds(shell.document), ['3'], 'live chat still shows');
  assert.equal(await stored(), 0, 'but is not stored');
  await shell.window.happyDOM.close();

  const again = await page(bundle, indexedDB, withRail);
  await settle();
  assert.deepEqual(shownIds(again.document), [], 'a reload replays nothing');
  const on = await settingsBox(again, 'Chat buffer (last 25)');
  assert.equal(on.checked, false);
  on.checked = true;
  on.dispatchEvent(new again.window.Event('change'));
  await settle();
  again.poll(um('4', 'erin', 'stored again', '103'));
  await settle();
  assert.equal(await stored(), 1, 'ticking it on stores live lines again, without a reload');
  await again.window.happyDOM.close();
});

// TDF-0054: the bootstrap keeps the history-off mirror in step with the setting, and a load with
// it off drops what the server sent from before the page loaded, ahead of the engine.

const MIRROR_KEY = 'tdfChat2.historyOff';

test('the history-off mirror is written at start and follows the Chat history switch live', async () => {
  const bundle = await bundled();
  const indexedDB = new IDBFactory();
  const db = await openDb({ indexedDB });
  await createSettings(db).set('historyCount', 0);
  db.close();
  const shell = await page(bundle, indexedDB, withRail);
  assert.equal(shell.window.localStorage.getItem(MIRROR_KEY), '1', 'written at start');
  const box = await settingsBox(shell, 'Chat buffer (last 25)');
  box.checked = true;
  box.dispatchEvent(new shell.window.Event('change'));
  await settle();
  assert.equal(shell.window.localStorage.getItem(MIRROR_KEY), null, 'cleared when ticked');
  box.checked = false;
  box.dispatchEvent(new shell.window.Event('change'));
  await settle();
  assert.equal(shell.window.localStorage.getItem(MIRROR_KEY), '1', 'written when unticked');
  await shell.window.happyDOM.close();
});

/** Replace the page's localStorage with one whose reads work and whose writes do as `writes` says. */
const mirrorStorage = (writes) => (window) => {
  const real = window.localStorage;
  const storage = {
    getItem: (key) => real.getItem(key),
    setItem: (key, value) => (writes.setItem ?? ((k, v) => real.setItem(k, v)))(key, value),
    removeItem: (key) => (writes.removeItem ?? ((k) => real.removeItem(k)))(key),
  };
  Object.defineProperty(window, 'localStorage', { configurable: true, get: () => storage });
};
const mirrorNotices = (document) => noticeTexts(document).filter((t) => /not recorded for the next page load/.test(t));

test('blocked site data leaves the history-off mirror unwritten without a notice, at start and live', async () => {
  const bundle = await bundled();
  const indexedDB = new IDBFactory();
  const db = await openDb({ indexedDB });
  await createSettings(db).set('historyCount', 0);
  db.close();
  const shell = await page(bundle, indexedDB, {
    ...withRail,
    beforeEval: (window) => {
      // As a browser blocking site data does: reading the property throws, from Node's realm.
      Object.defineProperty(window, 'localStorage', {
        configurable: true,
        get() {
          throw new DOMException('The operation is insecure.', 'SecurityError');
        },
      });
    },
  });
  assert.ok(shell.document.getElementById('tdf-chat'), 'the overlay started');
  assert.deepEqual(banners(shell.document), []);
  const box = await settingsBox(shell, 'Chat buffer (last 25)');
  box.checked = true;
  box.dispatchEvent(new shell.window.Event('change'));
  await settle();
  assert.deepEqual(mirrorNotices(shell.document), []);
  await shell.window.happyDOM.close();
});

test('any other failed mirror write raises a notice saying why, at start and live', async () => {
  const bundle = await bundled();
  const indexedDB = new IDBFactory();
  const db = await openDb({ indexedDB });
  await createSettings(db).set('historyCount', 0);
  db.close();
  const shell = await page(bundle, indexedDB, {
    ...withRail,
    beforeEval: (window) => {
      mirrorStorage({
        setItem: () => {
          throw new TypeError('injected set');
        },
        removeItem: () => {
          throw new DOMException('injected remove', 'QuotaExceededError');
        },
      })(window);
    },
  });
  assert.ok(shell.document.getElementById('tdf-chat'), 'the overlay still started');
  assert.deepEqual(mirrorNotices(shell.document), [
    'Chat history off not recorded for the next page load, which may show messages sent before it loads (injected set)',
  ]);
  const box = await settingsBox(shell, 'Chat buffer (last 25)');
  box.checked = true;
  box.dispatchEvent(new shell.window.Event('change'));
  await settle();
  assert.equal(mirrorNotices(shell.document).length, 2);
  assert.equal(
    mirrorNotices(shell.document)[1],
    'Chat history on not recorded for the next page load, which may hide messages sent before it loads (injected remove)',
  );
  await shell.window.happyDOM.close();
});

test('with Chat history off, a message from before the page load never reaches the engine; a live one does', async () => {
  const bundle = await bundled();
  const indexedDB = new IDBFactory();
  const db = await openDb({ indexedDB });
  await createSettings(db).set('historyCount', 0);
  db.close();
  const date = new Date();
  const nowSeconds = Math.floor(date.getTime() / 1000);
  const shell = await page(bundle, indexedDB, {
    globals: { receiveMesReq: { readyState: 4, responseXML: null, getResponseHeader: (name) => (name === 'Date' ? date.toUTCString() : null) } },
    beforeEval: (window) => window.localStorage.setItem(MIRROR_KEY, '1'),
    early: [um('1', 'bob', 'old', String(nowSeconds - 600)), um('2', 'bob', 'live', String(nowSeconds + 5))],
  });
  assert.equal(shell.document.getElementById(String(nowSeconds - 600)), null, 'the engine drew no row for it');
  assert.ok(shell.document.getElementById(String(nowSeconds + 5)));
  assert.deepEqual(shownIds(shell.document), ['2']);
  await shell.window.happyDOM.close();
});

// TDF-0082: Hide messages by user hides a sender's messages; it deletes nothing.

const hiddenIds = (document) =>
  [...document.querySelectorAll('#tdf-chat .tdf-msg.tdf-hidden-sender')].map((el) => el.dataset.id);

test('a stored hidden sender is hidden on reload replay, the history poll and live lines; other lines show', async () => {
  const bundle = await bundled();
  const indexedDB = new IDBFactory();
  const first = await page(bundle, indexedDB);
  first.poll(um('1', 'bob', 'saved', '100'), um('2', 'carol', 'saved', '101'));
  await settle();
  await first.window.happyDOM.close();
  const db = await openDb({ indexedDB });
  await createSettings(db).set('hiddenSenders', ['bob']);
  db.close();

  const second = await page(bundle, indexedDB);
  historyPoll(second, um('3', 'bob', 'backlog', '102'));
  second.poll(um('4', 'bob', 'live', '103'), um('5', 'carol', 'live', '104'));
  await settle();
  assert.deepEqual(hiddenIds(second.document), ['1', '3', '4']);
  assert.ok(shownIds(second.document).includes('2') && shownIds(second.document).includes('5'));
  await second.window.happyDOM.close();
});

test('Hide in Settings hides the sender on screen at once, keeps their lines, and holds across a reload; Unhide restores them', async () => {
  const bundle = await bundled();
  const indexedDB = new IDBFactory();
  const shell = await page(bundle, indexedDB, withRail);
  shell.poll(um('1', 'bob', 'one', '100'), um('2', 'carol', 'two', '101'));
  await settle();
  shell.document.querySelector('.tdf-rail-icon-btn[data-panel="settings"]').click();
  await settle();
  const select = shell.document.querySelector('.tdf-opt-sender select');
  const toggle = shell.document.querySelector('.tdf-opt-sender button');
  select.value = 'bob';
  select.dispatchEvent(new shell.window.Event('change'));
  assert.equal(toggle.textContent, 'Hide');
  toggle.click();
  await settle();
  assert.deepEqual(hiddenIds(shell.document), ['1']);
  assert.equal(toggle.textContent, 'Unhide');
  shell.poll(um('3', 'bob', 'three', '102'));
  await settle();
  assert.deepEqual(hiddenIds(shell.document), ['1', '3'], 'a line received while hidden is hidden');
  await shell.window.happyDOM.close();

  const reload = await page(bundle, indexedDB, withRail);
  await settle();
  assert.deepEqual(hiddenIds(reload.document), ['1', '3'], 'the saved lines were kept, and stay hidden');
  reload.document.querySelector('.tdf-rail-icon-btn[data-panel="settings"]').click();
  await settle();
  const select2 = reload.document.querySelector('.tdf-opt-sender select');
  const toggle2 = reload.document.querySelector('.tdf-opt-sender button');
  select2.value = 'bob';
  select2.dispatchEvent(new reload.window.Event('change'));
  assert.equal(toggle2.textContent, 'Unhide');
  toggle2.click();
  await settle();
  assert.deepEqual(hiddenIds(reload.document), []);
  assert.ok(['1', '2', '3'].every((id) => shownIds(reload.document).includes(id)));
  await reload.window.happyDOM.close();
});

test('a failed read of the hidden senders hides nothing and says why', async () => {
  const bundle = await bundled();
  const indexedDB = new IDBFactory();
  const db = await openDb({ indexedDB });
  await createSettings(db).set('hiddenSenders', ['bob']);
  db.close();
  const restore = failBlockState('get', 'hiddenSenders');
  let shell;
  try {
    shell = await page(bundle, indexedDB);
    shell.poll(um('1', 'bob', 'live', '100'));
    await settle();
  } finally {
    restore();
  }
  assert.ok(noticeTexts(shell.document).some((t) => /^Hidden senders not read; every sender is shown \(.*injected.*\)$/.test(t)));
  assert.deepEqual(hiddenIds(shell.document), []);
  await shell.window.happyDOM.close();
});
