import test from 'node:test';
import assert from 'node:assert/strict';
import { createSwipe } from '../extension/lib/swipe.js';

const run = (deltas, swipe = createSwipe(), start = 0) => deltas.map((d, i) => swipe(d, start + i * 16).step).filter(Boolean);
const stroke = (dir, n = 40) => [4, 12, 24, 36, 40, ...Array.from({ length: n }, (_, i) => 40 * Math.exp(-i / 8))].map((d) => d * dir);

test('加速と慣性を含む 1 回のスワイプで、切り替えは 1 回だけ', () => {
  assert.deepEqual(run(stroke(1)), [1]);
  assert.deepEqual(run(stroke(-1)), [-1]);
});
test('慣性が残っていても、次のスワイプを受け付ける', () => {
  assert.deepEqual(run([...stroke(1, 14), ...stroke(1)]), [1, 1]);
  assert.deepEqual(run([...stroke(1, 14), ...stroke(-1)]), [1, -1]);
});
test('小さな動きや、間の空いた動きは積み上げない', () => {
  assert.deepEqual(run([5, 5, 5, 5]), []);
  const swipe = createSwipe();
  assert.deepEqual([swipe(60, 0).step, swipe(60, 500).step], [0, 0]);
});
test('切り替え前は移動量を返し、切り替え後の慣性では返さない', () => {
  const swipe = createSwipe();
  assert.deepEqual([swipe(30, 0), swipe(30, 16), swipe(30, 32), swipe(20, 48)], [
    { step: 0, offset: 30 }, { step: 0, offset: 60 }, { step: 1, offset: 80 }, { step: 0, offset: null },
  ]);
});
