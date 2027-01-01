import { expect, test } from 'bun:test';
import { nextPmDisplayPoll } from '../desktop/app/features/direction/pm-chat-poll';

test('a stable quiet PM display backs off, active work or changed display resets it', () => {
  let poll = nextPmDisplayPoll(null, 'quiet', true);
  expect(poll.delay).toBe(15_000);
  for (const delay of [30_000, 60_000, 60_000]) {
    poll = nextPmDisplayPoll(poll, 'quiet', false);
    expect(poll.delay).toBe(delay);
  }
  expect(nextPmDisplayPoll(poll, 'quiet', true).delay).toBe(15_000);
  expect(nextPmDisplayPoll(poll, 'active', false).delay).toBe(5_000);
  const slow = nextPmDisplayPoll({mode:'active',delay:5_000}, 'active', false);
  expect(slow.delay).toBe(10_000);
  expect(nextPmDisplayPoll(slow,'active',false).delay).toBe(20_000);
  expect(nextPmDisplayPoll({mode:'active',delay:20_000},'active',false).delay).toBe(20_000);
  expect(nextPmDisplayPoll({mode:'active',delay:20_000},'active',true).delay).toBe(5_000);
  expect(nextPmDisplayPoll(slow,'urgent',false).delay).toBe(5_000);
  expect(nextPmDisplayPoll({mode:'urgent',delay:5_000},'urgent',false).delay).toBe(5_000);
  expect(nextPmDisplayPoll({mode:'urgent',delay:5_000},'unavailable',false)).toEqual({mode:'urgent',delay:5_000});
});

test('unavailable display backs off without retaining a successful observation', () => {
  let poll = nextPmDisplayPoll({mode:'quiet',delay:60_000}, 'unavailable', false);
  for (const delay of [10_000,20_000,40_000,60_000,60_000]) {
    expect(poll.delay).toBe(delay);
    poll = nextPmDisplayPoll(poll, 'unavailable', false);
  }
  expect(nextPmDisplayPoll(poll, 'quiet', true).delay).toBe(15_000);
  expect(nextPmDisplayPoll(null, 'quiet', false).delay).toBe(15_000); // explicit refresh resets the display loop
});
