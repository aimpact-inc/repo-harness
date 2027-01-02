import { expect, test } from 'bun:test';

import { BOARD_TEXT } from '../../desktop/app/features/direction/direction-board.fixture';
import { readBoardText } from '../../src/core/operator/whiteboard';
import { finishBoard, pinNote } from '../../src/core/operator/whiteboard-edit';
import { mergeBoards, placeUnit, unitText, unitWords } from '../../src/core/operator/whiteboard-merge';

const change = (from: string, to: string, text = BOARD_TEXT) => {
  expect(text).toContain(from);
  return text.replace(from, to);
};
/** The whole way that a change takes: the merge, then the versions and the graphs. */
const finished = (before: string, draft: string) => finishBoard(before, draft, { pm: 'PM', checked: new Date(0), report: 'https://github.com/o/r/issues/1#issuecomment-1' });
const GOAL_TEXT = 'Let one person steer many agents with little attention.';

test('one side alone keeps its exact text', () => {
  const next = change('queues notices', 'holds notices');
  expect(mergeBoards(BOARD_TEXT, next, BOARD_TEXT)).toEqual({ text: next, clashes: [] });
  expect(mergeBoards(BOARD_TEXT, BOARD_TEXT, next)).toEqual({ text: next, clashes: [] });
  expect(mergeBoards(BOARD_TEXT, next, next)).toEqual({ text: next, clashes: [] });
});

test('changes of different things both stay, and a section that nobody touched keeps its version', () => {
  const entry = '- **P15** [Assumed] M1 · [Two boards](https://example.com/p15): A second board is rare.';
  const mine = pinNote(change(GOAL_TEXT, 'One person steers.'), { on: 'P14', text: 'Ask two users.', when: null });
  const theirs = change('- **P4** [Decided', `${entry}\n- **P4** [Decided`, change('queues notices', 'holds notices'));
  const merged = mergeBoards(BOARD_TEXT, mine, theirs);
  expect(merged.clashes).toEqual([]);
  const text = finished(theirs, merged.text);
  const board = readBoardText(text);
  expect(board.goal.sentence).toBe('One person steers.');
  expect(board.notes.map(note => note.text)).toEqual(['Ask two users.']);
  expect(board.entries.find(({ id }) => id === 'P13')?.sentence).toContain('holds notices');
  expect(board.entries.map(({ id }) => id)).toContain('P15');
  expect(board.earlier).toContain('Vector search');
  expect(text).toContain('## Open & Disputed v2');
  expect(text).toContain('## Overall v3');
  expect(text).toContain('## Notes v1');
});

test('both sides add an entry to one section', () => {
  const add = (id: string) => change('- **P7** [Open] M2', `- **${id}** [Assumed] M2 · [${id} title](https://example.com/${id}): New.\n- **P7** [Open] M2`);
  const merged = mergeBoards(BOARD_TEXT, add('A1'), add('B1'));
  expect(merged.clashes).toEqual([]);
  const ids = readBoardText(finished(add('B1'), merged.text)).entries.map(({ id }) => id);
  expect(ids).toEqual(expect.arrayContaining(['A1', 'B1', 'P7', 'P13', 'P14']));
  expect(new Set(ids).size).toBe(ids.length);
});

test('the same entry changed on both sides stays as the other side has it, and names mine', () => {
  const mine = change('queues notices', 'drops notices', change(GOAL_TEXT, 'Mine.'));
  const theirs = change('queues notices', 'holds notices');
  const { text, clashes } = mergeBoards(BOARD_TEXT, mine, theirs);
  expect(readBoardText(text).goal.sentence).toBe('Mine.');
  expect(text).toContain('holds notices');
  expect(text).not.toContain('drops notices');
  expect(clashes.map(({ key, section, mine }) => [key, section, mine?.includes('drops notices')])).toEqual([['item:P13', 'Overall', true]]);
  // The choice for mine puts it back, with its second line.
  const chosen = placeUnit(text, clashes[0]!);
  expect(unitText(chosen, 'item:P13')).toBe(clashes[0]!.mine);
  expect(readBoardText(finished(text, chosen)).entries.find(({ id }) => id === 'P13')).toMatchObject({ places: { lands: 'capability.core.operator' } });
  expect(unitWords('item:P13', clashes[0]!.mine!)).toMatchObject({ id: 'P13', title: 'Delivery route', standing: 'owner', parent: 'M2' });
});

test('the choice for mine also takes the section that mine is in', () => {
  const [entry] = /- \*\*P13\*\*.*\n(?: .*\n)*/u.exec(BOARD_TEXT)!;
  const moved = entry.replace('queues notices', 'drops notices');
  const mine = change('## Open & Disputed', `## Expansion: Delivery v1\n\n${moved}\n## Open & Disputed`, change(entry, ''));
  const { text, clashes } = mergeBoards(BOARD_TEXT, mine, change('queues notices', 'holds notices'));
  expect(clashes.map(({ key, section }) => [key, section])).toEqual([['item:P13', 'Expansion: Delivery']]);
  const chosen = placeUnit(text, clashes[0]!);
  expect(chosen.match(/\*\*P13\*\*/gu)).toHaveLength(1);
  const [, expansion] = chosen.split('## Expansion: Delivery v1');
  expect(expansion!.split('\n## ')[0]).toContain('drops notices');
});

test('an entry that one side took off and the other changed is a choice, in both directions', () => {
  const line = '- **P14** [Assumed] M2 · [Manual trial](https://example.com/p14): The contract can be tested without live push.\n  Meets `capability.core.board`, `capability.gone`.\n';
  const without = change(line, '');
  const edited = change('without live push', 'with a push');
  const removed = mergeBoards(BOARD_TEXT, without, edited);
  expect(removed.clashes).toEqual([{ key: 'item:P14', section: 'Overall', mine: null }]);
  expect(removed.text).toContain('with a push');
  expect(unitText(placeUnit(removed.text, removed.clashes[0]!), 'item:P14')).toBeNull();
  const kept = mergeBoards(BOARD_TEXT, edited, without);
  expect(kept.clashes.map(({ key, mine }) => [key, mine?.includes('with a push')])).toEqual([['item:P14', true]]);
  expect(unitText(kept.text, 'item:P14')).toBeNull();
  expect(unitText(placeUnit(kept.text, kept.clashes[0]!), 'item:P14')).toContain('with a push');
});

test('free words, a whole section and an entry that moves are units too', () => {
  const mine = change('P7 waits for a measurement.', 'P7 waits for a test.');
  const theirs = change('Look again if a search fails.', 'Look again next year.');
  const words = mergeBoards(BOARD_TEXT, mine, theirs);
  expect(words.clashes).toEqual([]);
  expect(words.text).toContain('P7 waits for a test.');
  expect(words.text).toContain('Look again next year.');
  const expansion = BOARD_TEXT.slice(BOARD_TEXT.indexOf('## Expansion'), BOARD_TEXT.indexOf('## Earlier'));
  const gone = mergeBoards(BOARD_TEXT, BOARD_TEXT.replace(expansion, ''), change('queues notices', 'holds notices'));
  expect(gone.text).not.toContain('## Expansion');
  expect(readBoardText(gone.text).entries.some(({ id }) => id === 'P2')).toBe(false);
});

test('a text that is no board still merges without losing a line', () => {
  const merged = mergeBoards('one\n\n## Plan\n\na\n', 'one\n\n## Plan\n\nb\n', 'two\n\n## Plan\n\na\n');
  expect(merged).toEqual({ text: 'two\n\n## Plan\n\nb\n', clashes: [] });
});
