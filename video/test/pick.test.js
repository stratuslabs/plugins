import test from 'node:test';
import assert from 'node:assert/strict';

import { pickFrames, formatTime } from '../lib/pick.js';

test('a static video gets evenly spread frames, first and last included', () => {
  const picked = pickFrames({ start: 0, end: 60, scenes: [], max: 4 });
  assert.equal(picked.times.length, 4);
  assert.equal(picked.times[0], 0);
  assert.ok(picked.times[3] > 59 && picked.times[3] <= 60, `last frame near the end: ${picked.times[3]}`);
  // Filled by halving the widest gap, so nothing is bunched up.
  const gaps = picked.times.slice(1).map((time, index) => time - picked.times[index]);
  assert.ok(Math.max(...gaps) <= 2.01 * Math.min(...gaps), `gaps ${gaps}`);
  assert.equal(picked.sceneChanges, 0);
  assert.equal(picked.sceneChangesLeftOut, 0);
});

test('scene changes are kept, and the rest of the frames fill the widest gaps', () => {
  const picked = pickFrames({
    start: 0,
    end: 30,
    scenes: [{ time: 10, score: 0.6 }, { time: 20, score: 0.4 }],
    max: 6,
  });
  assert.equal(picked.times.length, 6);
  assert.ok(picked.times.includes(10));
  assert.ok(picked.times.includes(20));
  assert.deepEqual([...picked.times].sort((a, b) => a - b), picked.times, 'in time order');
  assert.equal(picked.sceneChanges, 2);
  assert.equal(picked.sceneChangesLeftOut, 0);
});

test('with more scene changes than room, the strongest are kept and the count left out is reported', () => {
  const scenes = Array.from({ length: 20 }, (_, index) => ({ time: index + 1, score: index === 7 ? 0.99 : 0.2 + index / 100 }));
  const picked = pickFrames({ start: 0, end: 25, scenes, max: 5 });
  assert.equal(picked.times.length, 5);
  assert.equal(picked.times[0], 0);
  assert.ok(picked.times.at(-1) > 24);
  assert.ok(picked.times.includes(8), 'the strongest change (score 0.99 at 8 s) is shown');
  assert.equal(picked.sceneChanges, 20);
  assert.equal(picked.sceneChangesLeftOut, 17);
});

test('scene changes too close to a kept frame are not shown twice', () => {
  const picked = pickFrames({
    start: 0,
    end: 10,
    scenes: [{ time: 0.1, score: 0.9 }, { time: 5, score: 0.8 }, { time: 5.2, score: 0.7 }],
    max: 12,
  });
  assert.ok(!picked.times.includes(0.1), 'a change 0.1 s after the first frame is the first frame');
  assert.ok(picked.times.includes(5));
  assert.ok(!picked.times.includes(5.2));
  for (let index = 1; index < picked.times.length; index += 1) {
    assert.ok(picked.times[index] - picked.times[index - 1] >= 0.5, `frames ${picked.times} keep half a second apart`);
  }
});

test('a short clip gets fewer frames rather than near-duplicates', () => {
  const picked = pickFrames({ start: 0, end: 1.2, scenes: [], max: 12 });
  assert.ok(picked.times.length >= 2 && picked.times.length <= 3, `${picked.times}`);
});

test('a stretch (from/to) is looked at on its own', () => {
  const picked = pickFrames({
    start: 40,
    end: 50,
    scenes: [{ time: 12, score: 0.9 }, { time: 45, score: 0.5 }, { time: 55, score: 0.9 }],
    max: 4,
  });
  assert.equal(picked.times[0], 40);
  assert.ok(picked.times.includes(45));
  assert.ok(picked.times.every((time) => time >= 40 && time <= 50), `${picked.times}`);
  assert.equal(picked.sceneChanges, 1, 'only changes inside the stretch count');
});

test('a video with a single frame (or no length) gets one frame', () => {
  assert.deepEqual(pickFrames({ start: 0, end: 0, scenes: [], max: 12 }).times, [0]);
});

test('timestamps read the way a person says them', () => {
  assert.equal(formatTime(0), '0:00.0');
  assert.equal(formatTime(7.25), '0:07.3');
  assert.equal(formatTime(83.04), '1:23.0');
  assert.equal(formatTime(3725.5), '1:02:05.5');
});
