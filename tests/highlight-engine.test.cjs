'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildSceneSuggestions } = require('../highlight-engine');

test('scene suggestions are ranked and returned without overlapping heavily', () => {
  const result = buildSceneSuggestions({
    duration: 240,
    clipCount: 5,
    clipSeconds: 30,
    sceneTimes: [12, 18, 22, 31, 70, 74, 80, 110, 146, 151, 155, 190, 205]
  });
  assert.ok(result.length > 0);
  assert.ok(result.length <= 5);
  assert.equal(result[0].rank, 1);
  for (const item of result) {
    assert.ok(item.start >= 0);
    assert.ok(item.end > item.start);
    assert.ok(item.end <= 240);
    assert.ok(item.score >= 0 && item.score <= 100);
    assert.match(item.reason, /scene/i);
  }
  for (let i = 0; i < result.length; i += 1) {
    for (let j = i + 1; j < result.length; j += 1) {
      assert.ok(Math.abs(result[i].start - result[j].start) >= 18.6);
    }
  }
});

test('empty scene scan returns no fake highlights', () => {
  assert.deepEqual(buildSceneSuggestions({
    duration: 120,
    clipCount: 3,
    clipSeconds: 30,
    sceneTimes: []
  }), []);
});

test('scene scanner rejects invalid input ranges', () => {
  assert.throws(() => buildSceneSuggestions({ duration: 0, sceneTimes: [] }), /duration/i);
  assert.throws(() => buildSceneSuggestions({ duration: 120, clipCount: 11, sceneTimes: [] }), /1 and 10/i);
  assert.throws(() => buildSceneSuggestions({ duration: 120, clipSeconds: 5, sceneTimes: [] }), /10 and 90/i);
});
