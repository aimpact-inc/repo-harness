import { expect, test } from 'bun:test';
import { markdownHeader, stripWrappingQuotes } from '../../src/core/state/artifact-parsers';

test('reads Markdown headers and strips wrapping quotes', () => {
  expect(markdownHeader('> **Status**: Active', 'Status')).toBe('Active');
  expect(stripWrappingQuotes('"plans/plan-fixture.md"')).toBe('plans/plan-fixture.md');
});
