import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CRASH_POINTS, crashPointFromEnv } from '../src/crash.ts';

test('crashPointFromEnv reads VIGIL_CRASH_AT, rejects unknown points', () => {
  assert.equal(crashPointFromEnv({}), null);
  assert.equal(crashPointFromEnv({ VIGIL_CRASH_AT: '' }), null);
  assert.equal(crashPointFromEnv({ VIGIL_CRASH_AT: 'scouted' }), 'scouted');
  assert.throws(() => crashPointFromEnv({ VIGIL_CRASH_AT: 'nonsense' }), /unknown VIGIL_CRASH_AT/);
  assert.equal(CRASH_POINTS.includes('patch_pushed' as never), true);
});
