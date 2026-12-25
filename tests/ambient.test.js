import test from 'node:test';
import assert from 'node:assert/strict';
import { BEAT_PRESETS, AMBIENT_MODES } from '../js/ambient.js';

test('beat presets map calm and alert to focus-band rates', () => {
  assert.equal(BEAT_PRESETS.calm, 10);
  assert.equal(BEAT_PRESETS.alert, 14);
});

test('ambient modes include isochronic and binaural', () => {
  assert.deepEqual(AMBIENT_MODES, ['isochronic', 'binaural']);
});
