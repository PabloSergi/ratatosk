import assert from 'node:assert/strict';
import { test } from 'vitest';
import { GRACE_MS, leftovers } from '../src/leftovers.ts';

const NOW = 10_000_000;
const old = (name, more = {}) => ({ page: name, claimed: false, home: false, openedAt: NOW - GRACE_MS - 1, ...more });

test('a page somebody is driving is never a leftover, however old and however many', () => {
  const pages = [
    old('hand 1', { claimed: true }),
    old('hand 2', { claimed: true }),
    old('hand 3', { claimed: true }),
    old('web', { claimed: true }),
    old('takeover', { claimed: true }),
    old('leak'),
  ];
  assert.deepEqual(leftovers(pages, 4, NOW), ['leak']);
});

test('the oldest unclaimed go first, and only as many as the budget asks for', () => {
  const pages = [old('a'), old('hand', { claimed: true }), old('b'), old('c'), old('d'), old('e')];
  assert.deepEqual(leftovers(pages, 4, NOW), ['a', 'b']);
});

test('within the budget nothing is closed', () => {
  assert.deepEqual(leftovers([old('a'), old('b'), old('c'), old('d')], 4, NOW), []);
});

test('a page only just opened has not had time to be claimed', () => {
  const pages = [1, 2, 3, 4, 5].map((n) => old(`new ${n}`, { openedAt: NOW - 1000 }));
  assert.deepEqual(leftovers(pages, 4, NOW), []);
});

test("the browser's own first page stays: closing the last one would end the browser", () => {
  const pages = [old('home', { home: true }), old('a'), old('b'), old('c'), old('d')];
  assert.deepEqual(leftovers(pages, 4, NOW), ['a']);
});
