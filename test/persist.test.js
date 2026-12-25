import assert from 'node:assert/strict';
import { test } from 'node:test';
import { keepStorage } from '../src/core/persist.js';

/** A storage manager stand-in that records its calls. */
function stubStorage({ persisted = false, grants = false } = {}) {
  /** @type {string[]} */
  const calls = [];
  return {
    calls,
    async persisted() {
      calls.push('persisted');
      return persisted;
    },
    async persist() {
      calls.push('persist');
      return grants;
    },
  };
}

test('storage already granted is reported without a request', async () => {
  const storage = stubStorage({ persisted: true });
  assert.deepEqual(await keepStorage({ storage }), { state: 'granted' });
  assert.deepEqual(storage.calls, ['persisted']);
});

test('storage not yet granted is requested once, and the answer is reported', async () => {
  const granted = stubStorage({ grants: true });
  assert.deepEqual(await keepStorage({ storage: granted }), { state: 'granted' });
  assert.deepEqual(granted.calls, ['persisted', 'persist']);

  const refused = stubStorage({ grants: false });
  assert.deepEqual(await keepStorage({ storage: refused }), { state: 'refused' });
  assert.deepEqual(refused.calls, ['persisted', 'persist']);
});

test('a browser with no storage manager, or half of one, is unavailable', async () => {
  assert.deepEqual(await keepStorage({}), { state: 'unavailable' });
  assert.deepEqual(await keepStorage({ storage: {} }), { state: 'unavailable' });
  assert.deepEqual(await keepStorage({ storage: { persisted: async () => true } }), { state: 'unavailable' });
  assert.deepEqual(await keepStorage({ storage: { persist: async () => true } }), { state: 'unavailable' });
});

test('any throw is reported as failed with its reason, never rejected', async () => {
  const error = new Error('not allowed');
  const refuse = async () => {
    throw error;
  };
  const throwingGetter = {
    get storage() {
      throw error;
    },
  };
  assert.deepEqual(await keepStorage(/** @type {any} */ (throwingGetter)), { state: 'failed', error });
  assert.deepEqual(await keepStorage({ storage: { persisted: refuse, persist: async () => true } }), { state: 'failed', error });
  assert.deepEqual(await keepStorage({ storage: { persisted: async () => false, persist: refuse } }), { state: 'failed', error });
});
