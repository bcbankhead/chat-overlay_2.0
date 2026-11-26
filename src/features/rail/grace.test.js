import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GRACE_KEY, GRACE_MS, createGrace } from './grace.js';

/** @param {string} uuID */
const user = (uuID, roomID = '1') => ({
  uuID, name: `u${uuID}`, rawName: `u${uuID}`, roomID, userID: `9${uuID}`, avatar: `a${uuID}.gif`, block: '1', ip: '', statusText: '',
});

const T0 = 1_000_000_000_000;

/** A grace on a clock the test moves, over an in-memory storage. */
function setup({ stored = /** @type {string | null} */ (null), storage = undefined } = {}) {
  let t = T0;
  const map = new Map(stored === null ? [] : [[GRACE_KEY, stored]]);
  const store = storage ?? { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => void map.set(k, v) };
  const errors = [];
  const grace = createGrace({ now: () => t, storage: store, onError: (e) => errors.push(e) });
  return {
    grace,
    map,
    errors,
    advance: (ms) => (t += ms),
    now: () => t,
    /** graced uuIDs, given who is listed and the room's lines and heard times */
    ids: (online = new Set(), lines = [], heard = {}) =>
      grace.graced('1', online, lines, (id) => heard[id]).users.map((u) => u.user.uuID),
  };
}

const exit = (uuID, ms) => ({ uuID, kind: /** @type {const} */ ('exit'), mTime: String(Math.floor(ms / 1000)) });

test('a user dropped from the list with no exit line is graced, then leaves after GRACE_MS', () => {
  const g = setup();
  g.grace.observe('1', [user('a'), user('b')]);
  g.advance(10_000);
  g.grace.observe('1', [user('a')]);
  assert.deepEqual(g.ids(new Set(['a'])), ['b']);
  const { nextExpiryMs } = g.grace.graced('1', new Set(['a']), [], () => undefined);
  assert.equal(nextExpiryMs, T0 + 10_000 + GRACE_MS);
  g.advance(GRACE_MS - 1);
  assert.deepEqual(g.ids(new Set(['a'])), ['b']);
  g.advance(1);
  assert.deepEqual(g.ids(new Set(['a'])), []);
});

test('the grace starts at the drop, not at the last time the quiet list was read', () => {
  const g = setup();
  g.grace.observe('1', [user('a')]);
  g.advance(GRACE_MS * 2); // no re-render for a long while: the list never changed
  g.grace.observe('1', []);
  assert.deepEqual(g.ids(), ['a']);
});

test('an exit line after the last return ends the grace at once; one before it does not', () => {
  const g = setup();
  g.grace.observe('1', []);
  g.advance(1000);
  g.grace.observe('1', [user('a')]); // a join seen this load: a return at now
  const returned = g.now();
  g.advance(60_000);
  g.grace.observe('1', []);
  assert.deepEqual(g.ids(new Set(), [exit('a', returned - 5_000)]), ['a'], 'an older exit is kept');
  assert.deepEqual(g.ids(new Set(), [exit('a', returned + 30_000)]), [], 'a newer exit removes');
});

test('an exit after the last listing but before a later message keeps the grace', () => {
  const g = setup();
  g.grace.observe('1', [user('a')]);
  g.advance(10_000);
  g.grace.observe('1', []);
  const exitAt = g.now() + 5_000;
  assert.deepEqual(g.ids(new Set(), [exit('a', exitAt)], { a: exitAt + 2_000 }), ['a']);
});

test('a message refreshes the grace past GRACE_MS from the drop', () => {
  const g = setup();
  g.grace.observe('1', [user('a')]);
  g.grace.observe('1', []);
  g.advance(GRACE_MS - 1000);
  assert.deepEqual(g.ids(new Set(), [], { a: g.now() }), ['a']);
  g.advance(GRACE_MS - 1);
  assert.deepEqual(g.ids(), ['a'], 'the heard time is kept');
  g.advance(1);
  assert.deepEqual(g.ids(), []);
});

test('re-listing refreshes the grace and counts as a return', () => {
  const g = setup();
  g.grace.observe('1', [user('a')]);
  g.grace.observe('1', []);
  g.advance(GRACE_MS - 1000);
  g.grace.observe('1', [user('a')]);
  const back = g.now();
  g.advance(1000);
  g.grace.observe('1', []);
  g.advance(GRACE_MS - 1);
  assert.deepEqual(g.ids(new Set(), [exit('a', back - 1000)]), ['a'], 'an exit before the return does not end it');
});

test('a listed user and a user online in another room are not graced', () => {
  const g = setup();
  g.grace.observe('1', [user('a'), user('b'), user('c')]);
  g.grace.observe('1', [user('a')]);
  assert.deepEqual(g.ids(new Set(['a', 'b'])), ['c'], 'b is online in another room; c is graced');
});

test('graced users keep their last index, ascending', () => {
  const g = setup();
  g.grace.observe('1', [user('a'), user('b'), user('c'), user('d')]);
  g.grace.observe('1', [user('a'), user('c')]);
  const { users } = g.grace.graced('1', new Set(['a', 'c']), [], () => undefined);
  assert.deepEqual(users.map((u) => [u.user.uuID, u.index]), [['b', 1], ['d', 3]]);
});

test('grace round-trips through storage: a reload keeps graced rows and their drop time', () => {
  const first = setup();
  first.grace.observe('1', [user('a'), user('b')]);
  first.advance(10_000);
  first.grace.observe('1', [user('a')]);
  first.advance(20_000);
  first.grace.flush();
  const stored = /** @type {string} */ (first.map.get(GRACE_KEY));
  assert.equal(JSON.parse(stored).v, 1);

  // Reload 5 s later: 'a' dropped meanwhile, so its last-seen time is the flush, not now.
  const second = setup({ stored });
  second.advance(35_000);
  second.grace.observe('1', []);
  const { users, nextExpiryMs } = second.grace.graced('1', new Set(), [], () => undefined);
  assert.deepEqual(users.map((u) => u.user.uuID), ['a', 'b']);
  assert.deepEqual(users[0].user, user('a'));
  assert.equal(nextExpiryMs, T0 + 10_000 + GRACE_MS, "b's drop time survived");
  second.advance(GRACE_MS - 35_000 + 10_000 - 1);
  assert.deepEqual(second.ids(), ['a', 'b']);
  second.advance(1);
  assert.deepEqual(second.ids(), ['a'], 'b left; a has until its flush time + GRACE_MS');
});

test('a reloaded user still listed is not counted as returning', () => {
  const first = setup();
  first.grace.observe('1', [user('a')]);
  first.grace.flush();
  const second = setup({ stored: first.map.get(GRACE_KEY) });
  second.advance(1000);
  second.grace.observe('1', [user('a')]);
  second.advance(1000);
  second.grace.observe('1', []);
  assert.deepEqual(second.ids(), ['a'], 'graced with no exit line');
  assert.deepEqual(second.ids(new Set(), [exit('a', T0 + 500)]), [], 'an exit after the first load\'s return still ends it');
});

test('expired and malformed stored records are dropped on load', () => {
  const entry = (over = {}) => ({ user: user('a'), index: 0, lastSeenMs: T0, lastReturnMs: T0, heardMs: 0, listed: false, ...over });
  const stored = JSON.stringify({
    v: 1,
    rooms: {
      1: {
        a: entry(),
        b: entry({ user: user('b'), lastSeenMs: T0 - GRACE_MS }),
        c: entry({ user: { ...user('c'), name: 5 } }),
        d: entry({ user: user('d'), index: -1 }),
        e: entry({ user: user('x') }),
        f: entry({ user: user('f'), lastSeenMs: 'x' }),
        g: entry({ user: user('g'), listed: 'no' }),
        h: entry({ user: user('h'), heardMs: null }),
        i: entry({ user: user('i'), lastReturnMs: Infinity }),
      },
      2: 'nope',
    },
  });
  assert.deepEqual(setup({ stored }).ids(), ['a']);
  assert.deepEqual(setup({ stored: '{not json' }).ids(), []);
  assert.deepEqual(setup({ stored: JSON.stringify({ v: 2, rooms: { 1: { a: entry() } } }) }).ids(), []);
});

test('a storage that throws is reported, and grace still works in memory', () => {
  const storage = {
    getItem: () => {
      throw new Error('read denied');
    },
    setItem: () => {
      throw new Error('write denied');
    },
  };
  const g = setup({ storage });
  g.grace.observe('1', [user('a')]);
  g.grace.observe('1', []);
  assert.deepEqual(g.ids(), ['a']);
  assert.deepEqual(g.errors.map((e) => e.message).slice(0, 2), ['read denied', 'write denied']);
});

test('without storage, grace lives in memory only', () => {
  const grace = createGrace({ now: () => T0 });
  grace.observe('1', [user('a')]);
  grace.observe('1', []);
  grace.flush();
  assert.deepEqual(grace.graced('1', new Set(), [], () => undefined).users.map((u) => u.user.uuID), ['a']);
});

test('a message heard while absent survives the next listing past the drop time + GRACE_MS', () => {
  const g = setup();
  g.grace.observe('1', [user('a')]);
  g.grace.observe('1', []);
  g.advance(GRACE_MS + 1);
  g.grace.observe('1', []); // a re-render before graced() has folded in the message
  assert.deepEqual(g.ids(new Set(), [], { a: T0 + 100_000 }), ['a']);
});

test('a user listed on the first read with nothing stored returned before it: a seen exit ends the grace', () => {
  const g = setup();
  g.grace.observe('1', [user('a')]); // the list lags: their exit line is already in
  g.advance(1000);
  g.grace.observe('1', []);
  assert.deepEqual(g.ids(new Set(), [exit('a', T0 - 60_000)]), [], 'a pre-load exit with no later activity');
  assert.deepEqual(g.ids(new Set(), [], { a: T0 - 30_000 }), ['a'], 'no exit: graced');
  assert.deepEqual(g.ids(new Set(), [exit('a', T0 - 60_000)], { a: T0 - 30_000 }), ['a'], 'a message after the exit is a return');
});

test('leaving a room unlists who was there, so a return later grants no fresh grace to the long gone', () => {
  const g = setup();
  g.grace.observe('1', [user('a'), user('b')]);
  g.advance(10_000);
  g.grace.observe('2', [user('c', '2')]);
  g.advance(GRACE_MS);
  g.grace.observe('1', [user('a')]); // b left while we were away
  assert.deepEqual(g.ids(new Set(['a'])), [], 'b expired from the last time they were seen');
  const saved = JSON.parse(/** @type {string} */ (g.map.get(GRACE_KEY)));
  assert.equal(saved.rooms['1'].b, undefined, 'and is gone from storage');
  g.advance(1000);
  g.grace.observe('1', []);
  assert.deepEqual(g.ids(new Set(), [exit('a', T0 + 5_000)]), ['a'], 'a, listed again on return, returned then: an exit from before it keeps the grace');
});

test('an expired entry is deleted from storage, and its room with it when empty', () => {
  const g = setup();
  g.grace.observe('1', [user('a')]);
  g.grace.observe('1', []);
  g.advance(GRACE_MS);
  assert.deepEqual(g.ids(), []);
  const saved = JSON.parse(/** @type {string} */ (g.map.get(GRACE_KEY)));
  assert.deepEqual(saved.rooms, {});
});

test('until ready, nothing is stamped or expired and stored rows are shown as saved', () => {
  const first = setup();
  first.grace.observe('1', [user('a')]);
  first.grace.observe('1', []);
  const stored = /** @type {string} */ (first.map.get(GRACE_KEY));
  let ready = false;
  let t = T0 + GRACE_MS * 10; // a device clock far ahead of the server's
  const map = new Map([[GRACE_KEY, stored]]);
  const storage = { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => void map.set(k, v) };
  const grace = createGrace({ now: () => t, ready: () => ready, storage });
  const ids = () => grace.graced('1', new Set(), [], () => undefined);
  assert.deepEqual(ids().users.map((u) => u.user.uuID), ['a'], 'not dropped on load by the device clock');
  assert.equal(ids().nextExpiryMs, null, 'no expiry scheduled');
  grace.observe('1', [user('b')]);
  grace.flush();
  assert.equal(map.get(GRACE_KEY), stored, 'observe and flush wrote nothing');
  assert.deepEqual(grace.graced('1', new Set(), [exit('a', T0 + 1000)], () => undefined).users, [], 'the exit rule still holds');
  ready = true;
  t = T0 + 10_000;
  assert.deepEqual(ids().users.map((u) => u.user.uuID), ['a']);
  assert.equal(ids().nextExpiryMs, T0 + GRACE_MS);
});
