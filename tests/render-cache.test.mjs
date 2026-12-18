import test from 'node:test';
import assert from 'node:assert/strict';
import { markdownToElements } from '../src/cards/markdown.js';

test('markdown conversion is memoized without sharing mutable result arrays', () => {
    const input = '# Heading\n\nHello **world**\n\n- one\n- two';
    const first = markdownToElements(input);
    const second = markdownToElements(input);
    assert.deepEqual(second, first);
    assert.notEqual(second, first);
    first.push({ tag: 'markdown', content: 'mutated' });
    assert.deepEqual(markdownToElements(input), second);
});
