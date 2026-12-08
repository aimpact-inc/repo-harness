import { expect, test } from 'bun:test';
import * as drainModule from '../src/pipeline/drain';
import { drainProducer } from '../src/pipeline/drain';

test('drains all chunks and counts UTF-8 byte length', () => {
  const items = ['alpha', 'héllo'];
  let index = 0;
  const result = drainProducer({
    next() {
      if (index >= items.length) return { done: true };
      return { done: false, value: items[index++]! };
    },
  });
  expect(result).toEqual({
    chunks: ['alpha', 'héllo'],
    totalBytes: 11,
  });
});

test('propagates upstream producer error verbatim on first read without fallback', () => {
  const upstreamError = new Error('EPIPE: producer closed prematurely');
  let caught: unknown;
  try {
    drainProducer({
      next() {
        throw upstreamError;
      },
    });
  } catch (error) {
    caught = error;
  }
  expect(caught).toBe(upstreamError);
});

test('fails closed mid-stream instead of returning partial chunks as success', () => {
  const upstreamError = new Error('ECONNRESET: upstream stream aborted');
  let calls = 0;
  let caught: unknown;
  try {
    drainProducer({
      next() {
        calls += 1;
        if (calls === 1) return { done: false, value: 'partial' };
        throw upstreamError;
      },
    });
  } catch (error) {
    caught = error;
  }
  expect(caught).toBe(upstreamError);
});

test('exports only drainProducer with no compatibility aliases', () => {
  expect(Object.keys(drainModule).sort()).toEqual(['drainProducer']);
});
