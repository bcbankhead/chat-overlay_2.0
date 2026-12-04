import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  LOOKBACK_IDS,
  MAX_AGE_S,
  OPEN_S,
  RECONNECT_S,
  backlogFate,
  gapStart,
  isOlderBlock,
  lowerLastId,
  replayFate,
  session,
} from '../src/core/lookback.js';
import { blockLabel } from '../src/core/blockGroups.js';

const LOAD_MS = 1_800_000_000_000;

test('a load 300 s after the last heartbeat reconnects; 301 s is a first login', () => {
  assert.deepEqual(session(LOAD_MS - RECONNECT_S * 1000, LOAD_MS), { reconnect: true, gapMs: 300_000 });
  assert.equal(session(LOAD_MS - (RECONNECT_S + 1) * 1000, LOAD_MS).reconnect, false);
  assert.deepEqual(session(LOAD_MS - 1, LOAD_MS), { reconnect: true, gapMs: 1 });
  assert.deepEqual(session(LOAD_MS, LOAD_MS), { reconnect: true, gapMs: 0 });
});

test('no heartbeat, a non-finite one, or one in the future (clock moved back) is a first login', () => {
  for (const last of [null, undefined, NaN, Infinity, LOAD_MS + 1]) {
    assert.deepEqual(session(last, LOAD_MS), { reconnect: false, gapMs: 0 }, String(last));
  }
});

test('the gap starts its whole seconds before the load cutoff; a first login has none', () => {
  assert.equal(gapStart(1000, { reconnect: true, gapMs: 120_000 }), 880);
  assert.equal(gapStart(1000, { reconnect: true, gapMs: 120_001 }), 879, 'rounded out, never in');
  assert.equal(gapStart(1000, { reconnect: false, gapMs: 0 }), null);
});

test('a reconnect splits the backlog: gap lines draw, seen-era lines drop', () => {
  const cutoff = 10_000_000;
  const start = gapStart(cutoff, session(LOAD_MS - 120_000, LOAD_MS));
  assert.equal(backlogFate(cutoff - 1, cutoff, start), 'gap', 'sent during the gap');
  assert.equal(backlogFate(cutoff - 120, cutoff, start), 'gap', 'sent the second the gap began');
  assert.equal(backlogFate(cutoff - 121, cutoff, start), 'drop', 'sent while the session was live');
  assert.equal(backlogFate(cutoff - 3600, cutoff, start), 'drop');
});

test('a first login drops the server backlog at every age (TDF-0091)', () => {
  const cutoff = 10_000_000;
  for (const age of [1, 60, 3600, MAX_AGE_S, MAX_AGE_S + 1]) {
    assert.equal(backlogFate(cutoff - age, cutoff, null), 'drop', `${age} s old`);
  }
  assert.equal(backlogFate(NaN, cutoff, null), 'drop', 'no usable time');
});

test('the 3-hour cut applies on a reconnect too, whatever the gap', () => {
  const cutoff = 10_000_000;
  assert.equal(backlogFate(cutoff - MAX_AGE_S - 1, cutoff, cutoff - MAX_AGE_S - 100), 'drop');
});

const NOW_S = LOAD_MS / 1000;
/** @param {number} ageS @param {object} [extra] */
const seenLine = (ageS, extra = {}) => ({ mTime: String(NOW_S - ageS), receivedAt: (NOW_S - ageS) * 1000, ...extra });

test('replay drops any line older than 3 hours, seen or backlog, first login or reconnect', () => {
  for (const reconnect of [false, true]) {
    assert.equal(replayFate(seenLine(MAX_AGE_S + 1), NOW_S, reconnect), 'drop');
    assert.equal(replayFate(seenLine(MAX_AGE_S + 1, { source: 'backlog' }), NOW_S, reconnect), 'drop');
    assert.notEqual(replayFate(seenLine(MAX_AGE_S), NOW_S, reconnect), 'drop', 'exactly 3 hours stays');
  }
});

test('on a first login a seen line older than 5 minutes is older; 5 minutes or newer stays open', () => {
  assert.equal(replayFate(seenLine(OPEN_S + 1), NOW_S, false), 'older');
  assert.equal(replayFate(seenLine(OPEN_S), NOW_S, false), 'own');
  assert.equal(replayFate(seenLine(10), NOW_S, false), 'own');
});

test('on a reconnect a seen line stays open whatever its age', () => {
  assert.equal(replayFate(seenLine(OPEN_S + 1), NOW_S, true), 'own');
  assert.equal(replayFate(seenLine(MAX_AGE_S - 1), NOW_S, true), 'own');
});

test('a stored backlog line keeps its own block, never the Earlier messages one', () => {
  for (const reconnect of [false, true]) {
    const line = seenLine(OPEN_S + 60, { source: 'backlog', backlogBlock: 'b0a1-uuid' });
    assert.equal(replayFate(line, NOW_S, reconnect), 'own');
  }
});

test('a stored gap line (backlog in no block) older than 5 minutes is older on a first login', () => {
  assert.equal(replayFate(seenLine(OPEN_S + 1, { source: 'backlog' }), NOW_S, false), 'older');
  assert.equal(replayFate(seenLine(OPEN_S, { source: 'backlog' }), NOW_S, false), 'own');
});

test('on a reconnect a stored gap line stays open whatever its age', () => {
  assert.equal(replayFate(seenLine(OPEN_S + 1, { source: 'backlog' }), NOW_S, true), 'own');
  assert.equal(replayFate(seenLine(MAX_AGE_S - 1, { source: 'backlog' }), NOW_S, true), 'own');
});

test('a line with no mTime is timed by when it was first seen', () => {
  assert.equal(replayFate({ mTime: '', receivedAt: (NOW_S - OPEN_S - 1) * 1000 }, NOW_S, false), 'older');
  assert.equal(replayFate({ mTime: '', receivedAt: (NOW_S - MAX_AGE_S - 1) * 1000 }, NOW_S, false), 'drop');
});

test('the Earlier messages block is labelled apart from a server-history block', () => {
  assert.equal(isOlderBlock('older:abc'), true);
  assert.equal(isOlderBlock('b0a1-uuid'), false);
  assert.equal(blockLabel(3, 'older:abc'), 'Earlier messages (3)');
  assert.equal(blockLabel(3, 'b0a1-uuid'), "From the chat's server history (3)");
  assert.equal(blockLabel(2), "From the chat's server history (2)");
});

test('lowerLastId reaches back LOOKBACK_IDS ids, about a day', () => {
  assert.equal(LOOKBACK_IDS, 700);
  assert.equal(lowerLastId(3160697), 3160697 - 700);
});

test('lowerLastId never goes below 0', () => {
  assert.equal(lowerLastId(700), 0);
  assert.equal(lowerLastId(5), 0);
  assert.equal(lowerLastId(0), 0);
});

test('lowerLastId writes nothing for a page value that is not a finite number', () => {
  for (const v of [undefined, null, '3160697', NaN, Infinity, {}]) assert.equal(lowerLastId(v), null);
});
