import test from 'node:test';
import assert from 'node:assert/strict';
import { firstUnusedAlias } from '../dist/allocation-number.js';

const range = { provider: 'claude', model: 'sonnet', advisor: 'opus', first: 1, last: 3 };

test('legacy spellings consume a number in their exact profile only', () => {
  const history = ['sonnet-opus-01', 'sonnet-opus-1', 'sonnet-2', 'sonnet-opus-3'];
  assert.equal(firstUnusedAlias(range, history), 'sonnet-opus-2');
  assert.equal(firstUnusedAlias(range, [...history, 'sonnet-opus-002']), null);
  assert.equal(firstUnusedAlias({ ...range, advisor: null }, history), 'sonnet-1');
});

test('reject unsafe suffixes across the inventory before offering any number', () => {
  for (const alias of ['astra-9007199254740992', 'sonnet-opus-' + '9'.repeat(50)])
    assert.throws(() => firstUnusedAlias(range, ['legacy', alias]), /Unsafe worker number/);
  const max = Number.MAX_SAFE_INTEGER;
  const edge = { ...range, first: max, last: max };
  assert.equal(firstUnusedAlias(edge, []), 'sonnet-opus-' + max);
  assert.equal(firstUnusedAlias(edge, ['sonnet-opus-0' + max]), null);
});

test('invalid ranges, ambiguous prefixes and provider substitutions fail closed', () => {
  for (const patch of [{ first: 0 }, { first: '01' }, { last: 0 }, { last: 1.5 },
    { last: 2 ** 53 }, { model: 'supervisor' }, { advisor: 'opus-1' },
    { provider: 'codex' }, { provider: 'codex', model: 'astra' }])
    assert.throws(() => firstUnusedAlias({ ...range, ...patch }, []), /Invalid|Unsupported/);
  assert.throws(() => firstUnusedAlias(range, null), /Missing/);
  assert.throws(() => firstUnusedAlias(range, ['bad name']), /Names/);
});
