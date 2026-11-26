import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPresence } from '../src/core/presence.js';

/** @param {string} uuID @param {'entry' | 'exit'} kind @param {string} mTime */
const line = (uuID, kind, mTime, name = `u${uuID}`) => ({ uuID, name, kind, mTime });

test('each user keeps their newest line, of either kind', () => {
  const p = createPresence();
  p.ingest('1', [line('7', 'entry', '100'), line('7', 'exit', '200'), line('7', 'entry', '150')]);
  assert.deepEqual(p.seen('1'), [line('7', 'exit', '200')]);
  p.ingest('1', [line('7', 'entry', '300')]);
  assert.deepEqual(p.seen('1'), [line('7', 'entry', '300')]);
});

test('at the same second the line ingested later wins, as polls run oldest first', () => {
  const p = createPresence();
  p.ingest('1', [line('7', 'entry', '100'), line('7', 'exit', '100')]);
  assert.equal(p.seen('1')[0].kind, 'exit');
});

test('seen lists users newest line first', () => {
  const p = createPresence();
  p.ingest('1', [line('a', 'exit', '100'), line('b', 'entry', '300'), line('c', 'exit', '200')]);
  assert.deepEqual(p.seen('1').map((l) => l.uuID), ['b', 'c', 'a']);
});

test('rooms are kept apart, and an unknown room has nobody', () => {
  const p = createPresence();
  p.ingest('1', [line('a', 'exit', '100')]);
  p.ingest('2', [line('b', 'exit', '100')]);
  assert.deepEqual(p.seen('1').map((l) => l.uuID), ['a']);
  assert.deepEqual(p.seen('2').map((l) => l.uuID), ['b']);
  assert.deepEqual(p.seen('3'), []);
});

test('subscribers are told only when something changed, and can unsubscribe', () => {
  const p = createPresence();
  let told = 0;
  const off = p.subscribe(() => told++);
  p.ingest('1', []);
  assert.equal(told, 0);
  p.ingest('1', [line('a', 'exit', '100')]);
  assert.equal(told, 1);
  p.ingest('1', [line('a', 'exit', '100'), line('a', 'entry', '50')]);
  assert.equal(told, 1, 'a repeat and an older line change nothing');
  off();
  p.ingest('1', [line('a', 'entry', '200')]);
  assert.equal(told, 1);
});

test('a line with no uuID is ignored', () => {
  const p = createPresence();
  p.ingest('1', [line('', 'exit', '100')]);
  assert.deepEqual(p.seen('1'), []);
});

test('the store hands out copies, so a caller cannot change what it keeps', () => {
  const p = createPresence();
  const input = line('a', 'exit', '100');
  p.ingest('1', [input]);
  input.kind = 'entry';
  p.seen('1')[0].name = 'changed';
  assert.deepEqual(p.seen('1'), [line('a', 'exit', '100')]);
});

test('a line with an unreadable mTime orders as oldest and yields to any dated line', () => {
  const p = createPresence();
  p.ingest('1', [line('a', 'exit', 'x'), line('b', 'exit', '5')]);
  assert.deepEqual(p.seen('1').map((l) => l.uuID), ['b', 'a']);
  p.ingest('1', [line('a', 'entry', '1')]);
  assert.equal(p.seen('1').find((l) => l.uuID === 'a').kind, 'entry');
});

test('serverNow is the device clock until an offset is set, then moved by it', (t) => {
  let clock = 1_000_000;
  t.mock.method(Date, 'now', () => clock);
  const p = createPresence();
  assert.equal(p.serverNow(), 1_000_000);
  p.setServerOffset(-250);
  assert.equal(p.serverNow(), 999_750);
  clock += 1000;
  assert.equal(p.serverNow(), 1_000_750);
});

test('a non-finite server offset is ignored', () => {
  const p = createPresence();
  p.setServerOffset(5000);
  p.setServerOffset(NaN);
  p.setServerOffset(Infinity);
  const drift = p.serverNow() - Date.now();
  assert.ok(drift >= 4990 && drift <= 5000, String(drift));
});

// Online grace (TDF-0089): every non-presence record's sender is still here.

test('heard keeps each sender\'s newest message time per room, as server-clock ms, without telling subscribers', () => {
  const p = createPresence();
  let told = 0;
  p.subscribe(() => told++);
  p.heard('1', [{ uuID: '7', mTime: '100' }, { uuID: '7', mTime: '300' }, { uuID: '7', mTime: '200' }, { uuID: '8', mTime: '50' }]);
  p.heard('2', [{ uuID: '7', mTime: '900' }]);
  assert.equal(p.lastHeard('1', '7'), 300_000);
  assert.equal(p.lastHeard('1', '8'), 50_000);
  assert.equal(p.lastHeard('2', '7'), 900_000);
  assert.equal(p.lastHeard('1', '9'), undefined);
  assert.equal(p.lastHeard('3', '7'), undefined);
  assert.equal(told, 0);
});

test('heard ignores a record with no sender or an unreadable time', () => {
  const p = createPresence();
  p.heard('1', [{ uuID: '', mTime: '100' }, { uuID: '7', mTime: 'x' }, { uuID: '8', mTime: '100' }]);
  assert.equal(p.lastHeard('1', ''), undefined);
  assert.equal(p.lastHeard('1', '7'), undefined);
  assert.equal(p.lastHeard('1', '8'), 100_000, 'a readable record in the same batch is kept');
});

test('serverClockKnown turns true on the first finite offset, which alone tells subscribers', () => {
  const p = createPresence();
  let told = 0;
  p.subscribe(() => told++);
  assert.equal(p.serverClockKnown(), false);
  p.setServerOffset(NaN);
  assert.equal(p.serverClockKnown(), false);
  assert.equal(told, 0);
  p.setServerOffset(-250);
  assert.equal(p.serverClockKnown(), true);
  assert.equal(told, 1);
  p.setServerOffset(400);
  assert.equal(told, 1, 'a later offset changes no row');
});
