import test from 'node:test';
import assert from 'node:assert/strict';
import { LEVELS } from '../js/ai.js';
import {
  HINTS_KEY, BEGINNER_LEVELS, readHintsSetting, writeHintsSetting, isBeginnerGame, illegalHintsEnabled,
} from '../js/hints.js';

function fakeStorage(initial = {}) {
  const data = { ...initial };
  return {
    data,
    getItem: (k) => (k in data ? data[k] : null),
    setItem: (k, v) => { data[k] = String(v); },
  };
}

test('only the Beginner level counts as beginner', () => {
  assert.deepEqual(BEGINNER_LEVELS, ['e']);
  assert.equal(LEVELS[0].id, 'e');
  assert.equal(LEVELS[0].name, 'Beginner');
});

test('setting defaults to off and persists on/off', () => {
  const store = fakeStorage();
  assert.equal(readHintsSetting(store), false);
  writeHintsSetting(store, true);
  assert.equal(store.data[HINTS_KEY], 'on');
  assert.equal(readHintsSetting(store), true);
  writeHintsSetting(store, false);
  assert.equal(readHintsSetting(store), false);
  assert.equal(readHintsSetting(fakeStorage({ [HINTS_KEY]: 'yes' })), false);
});

test('unavailable storage falls back to off', () => {
  const broken = { getItem() { throw new Error('nope'); }, setItem() { throw new Error('nope'); } };
  assert.equal(readHintsSetting(broken), false);
  assert.doesNotThrow(() => writeHintsSetting(broken, true));
});

test('beginner game against the computer shows hints with the setting off', () => {
  assert.equal(illegalHintsEnabled(false, { online: false, human: 'w', level: 'e' }), true);
  assert.equal(illegalHintsEnabled(false, { online: false, human: 'b', level: 'e' }), true);
  assert.equal(isBeginnerGame({ online: false, human: 'w', level: 'e' }), true);
});

test('higher levels against the computer need the setting', () => {
  for (const level of LEVELS.filter((l) => l.id !== 'e')) {
    assert.equal(illegalHintsEnabled(false, { online: false, human: 'w', level: level.id }), false, level.name);
    assert.equal(illegalHintsEnabled(true, { online: false, human: 'w', level: level.id }), true, level.name);
  }
});

test('two players on one board and online games need the setting, even at Beginner', () => {
  assert.equal(illegalHintsEnabled(false, { online: false, human: null, level: 'e' }), false);
  assert.equal(illegalHintsEnabled(true, { online: false, human: null, level: 'e' }), true);
  assert.equal(illegalHintsEnabled(false, { online: true, human: 'w', level: 'e' }), false);
  assert.equal(illegalHintsEnabled(true, { online: true, human: 'b', level: 'e' }), true);
});
