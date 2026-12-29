import assert from 'node:assert/strict';
import test from 'node:test';
import { countWords } from '../src/words.mjs';

test('counts words separated by spaces', () => {
  assert.equal(countWords('hello world'), 2);
});

test('extra spaces and empty input do not add words', () => {
  assert.equal(countWords(' red   blue '), 2);
  assert.equal(countWords(''), 0);
});
