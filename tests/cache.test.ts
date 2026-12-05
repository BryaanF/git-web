import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TtlCache } from '../src/server/git/cache.ts';

test('TtlCache honors TTL, refreshes LRU order, and evicts the oldest entry', () => {
  const cache = new TtlCache<string, number>(2, 10_000);
  cache.set('a', 1);
  cache.set('b', 2);

  // Accessing "a" makes "b" the least recently used entry.
  assert.equal(cache.get('a'), 1);
  cache.set('c', 3);
  assert.equal(cache.get('b'), undefined);
  assert.equal(cache.get('a'), 1);
  assert.equal(cache.get('c'), 3);

  cache.set('expired', 4, 0);
  assert.equal(cache.get('expired'), undefined);
});

test('TtlCache delete and deleteWhere invalidate repository-scoped keys', () => {
  const cache = new TtlCache<string, string>(10, 10_000);
  cache.set('repo-a\0one.ts', 'one');
  cache.set('repo-a\0two.ts', 'two');
  cache.set('repo-b\0three.ts', 'three');

  cache.deleteWhere((key) => key.startsWith('repo-a\0'));
  assert.equal(cache.get('repo-a\0one.ts'), undefined);
  assert.equal(cache.get('repo-a\0two.ts'), undefined);
  assert.equal(cache.get('repo-b\0three.ts'), 'three');

  cache.delete('repo-b\0three.ts');
  assert.equal(cache.get('repo-b\0three.ts'), undefined);
});
