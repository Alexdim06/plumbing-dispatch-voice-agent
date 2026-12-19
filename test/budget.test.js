import { test } from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.js';
import { canCall, addCallSeconds, canSms, _resetBudget } from '../src/budget.js';

test('per-number, daily and total-minute caps', () => {
  _resetBudget();
  for (let i = 0; i < config.maxCallsPerNumberPerDay; i++) assert.equal(canCall('+1555').ok, true);
  assert.equal(canCall('+1555').reason, 'number');
  addCallSeconds(config.maxTotalMinutes * 60);
  assert.equal(canCall('+1666').reason, 'budget');
  _resetBudget();
  for (let i = 0; i < config.maxSmsPerDay; i++) assert.equal(canSms(), true);
  assert.equal(canSms(), false);
});
