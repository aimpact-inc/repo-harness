import { describe, expect, test } from 'bun:test';

import { BOARD_TEXT } from '../../desktop/app/features/direction/direction-board.fixture';
import { readBoardText } from '../../src/core/operator/whiteboard';
import { isPrivateBoardText, publicPmText, withoutSecrets } from '../../src/core/operator/public-board-text';
import { replaceSecrets } from '../../src/core/security/secret-patterns';
import { noteFacts } from '../../src/core/operator/whiteboard-note';
import { applyBoardEdits, BoardEditError, boardReport, changedEntries, finishBoard, lineDifferences, pinNote, replaceGoal } from '../../src/core/operator/whiteboard-edit';

const stamp = { pm: 'PM chat', checked: new Date('2026-12-31T05:00:30Z'), report: 'https://example.com/report-2' };
const reason = { why: 'The owner said so.', decided_by: 'owner', affects: 'nothing' } as const;
const change = (old_text: string, new_text: string) => finishBoard(BOARD_TEXT, applyBoardEdits(BOARD_TEXT, [{ old_text, new_text }]), stamp);

describe('whiteboard change', () => {
  test('a changed entry raises only its section, gets its graph from the text and keeps every other word', () => {
    const text = change('- **P14** [Assumed] M2 · [Manual trial]', '- **P14** [Decided · Owner] M2 · [Live trial]');
    const board = readBoardText(text);
    expect(board.graphFaults).toEqual([]);
    expect(board.entries.find(entry => entry.id === 'P14')).toMatchObject({ title: 'Live trial', standing: 'decided', decidedBy: 'owner' });
    expect(text.match(/^## .*$/gmu)).toEqual(['## Open & Disputed v2', '## Overall v4', '## Expansion: M1 Contract v2', '## Earlier options']);
    expect(text).toContain('M2 --> P14["P14 Live trial"]');
    expect(text).toContain('PM: PM chat · Checked: 2026-12-31T05:00Z · Last report: https://example.com/report-2');
    // Without the graphs, the versions, the first line and the edit itself, the text is the old one.
    const words = (value: string) => value.replace(/```mermaid[\s\S]*?```\n/gu, '').replace(/^## Overall v\d$/mu, '').replace(/^PM: .*$/mu, '').replace(/\n{2,}/gu, '\n').trim();
    expect(words(text)).toBe(words(BOARD_TEXT).replace('[Assumed] M2 · [Manual trial]', '[Decided · Owner] M2 · [Live trial]'));
  });

  test('a second change of the same words draws the same text', () => {
    const once = change('Show the board for reading only.', 'The owner reads the board and talks with the PM.');
    expect(finishBoard(once, once, stamp)).toBe(once);
  });

  test('a new expansion starts at version 1 with a graph', () => {
    const text = change('## Earlier options', '## Expansion: M3 View v1\n\n- **V1** [Assumed] M3 · [Quote](https://example.com/v1): A press quotes an entry.\n\n## Earlier options');
    expect(text).toContain('## Expansion: M3 View v1\n\n- **V1**');
    expect(text).toContain('  M3(["View"])\n  M3 -.-> V1["V1 Quote"]');
  });

  test('refuses an edit that is not exact, a lost parent, a broken entry and a title that no graph can show', () => {
    expect(() => change('not there', 'x')).toThrow(BoardEditError);
    expect(() => change('[Decided · Owner]', '[Open]')).toThrow('more than once');
    expect(() => change('- **M1** [Decided · Owner] G · [Contract](https://example.com/m1): Define how people write, read and challenge the board.\n', '')).toThrow('the parent M1');
    expect(() => change('[Assumed] M2', '[Maybe] M2')).toThrow('not in the board format');
    expect(() => change('[View]', '[The "view"]')).toThrow('no double quote');
  });

  test('the report holds each old text in full and says nothing when nothing changed', () => {
    const after = change('- **P1** [Decided · PM] G · [Portability](https://example.com/p1): Keep the contract usable across runtimes.\n', '');
    const report = boardReport(BOARD_TEXT, after, reason)!;
    expect(report.split('\n')).toEqual([
      '**Whiteboard change** · Overall v4',
      'Removed: P1 "[Decided · PM] G · [Portability](https://example.com/p1): Keep the contract usable across runtimes."',
      'Why: The owner said so.', 'Decided by: owner', 'Affects: nothing',
      '', '<details><summary>Exact lines</summary>', '', '````diff', expect.stringMatching(/^ - \*\*/u),
      '-- **P1** [Decided · PM] G · [Portability](https://example.com/p1): Keep the contract usable across runtimes.', '````', '', '</details>',
    ]);
    const places = boardReport(BOARD_TEXT, change('meets `capability.core.board`', 'meets `capability.core.review`'), reason);
    expect(places).toContain('(lands in capability.core.operator; meets capability.core.board)" to "');
    const dropped = boardReport(BOARD_TEXT, change('Look again if a search fails.', 'Look again never.'), reason);
    expect(dropped).toContain('Changed: the text of Earlier options from "- **P5** Vector search: one project does not need it. Look again if a search fails.');
    expect(changedEntries(BOARD_TEXT, after)).toEqual([{ id: 'P1', title: 'Portability', before: expect.stringMatching(/^\[Decided · PM\] /u) }]);
    expect(boardReport(BOARD_TEXT, finishBoard(BOARD_TEXT, BOARD_TEXT, stamp), reason)).toBeNull();
  });

  test('the report also holds what is in no entry: a source of the goal, an unknown section and the order of lines', () => {
    const report = (after: string) => boardReport(BOARD_TEXT, finishBoard(BOARD_TEXT, after, stamp), reason);
    expect(report(BOARD_TEXT.replace('https://example.com/goal', 'https://example.com/other'))).toMatch(/\n-\*\*Goal\*\* .*example\.com\/goal\)\n\+\*\*Goal\*\* .*example\.com\/other\)\n/u);
    expect(report(`${BOARD_TEXT}\n## Private notes\n\nTwice.\nTwice.\n`)).toContain('\n+## Private notes\n+Twice.\n+Twice.\n');
    // The order and the repeats of the lines count.
    expect(lineDifferences('a\nb\nb\nc', 'b\nc\na\nb')).toEqual(['-a', ' b', '-b', ' c', '+a', '+b']);
    expect(lineDifferences('a\nb', 'a\nb')).toEqual([]);
    const graph = `${BOARD_TEXT}\n\`\`\`mermaid\nflowchart LR\n\`\`\`\n`;
    expect(report(graph)).toContain('\n+```mermaid\n+flowchart LR\n+```\n````\n');
  });

  test('the report withholds old text that cannot be public, also next to the change', () => {
    const key = ['-----BEGIN PRIVATE KEY-----', 'c3ludGhldGlj', '-----END PRIVATE KEY-----'];
    const old = ['A plain old line.', 'someone@example.com', '~/plans/next.md', 'API_TOKEN=synthetic-value', '--token synthetic-value', 'curl --token \\', '  synthetic-below', '', 'API_TOKEN: |', '  synthetic-scalar', '', 'password: |', '  synthetic-lower', '', '- run it with --token', '- synthetic-item', '- name: API_TOKEN', '  value: synthetic-named', '', ...key];
    const before = `${BOARD_TEXT}\n## Private notes\n\n${old.map(line => `${line}\n`).join('')}`;
    for (const taken of [old, old.slice(0, 2), old.slice(0, 1), ['c3ludGhldGlj']]) {
      const report = boardReport(before, before.replace(`${taken.join('\n')}\n`, ''), reason)!;
      expect(report).toContain('\n-[withheld]');
      for (const line of old.filter(line => line.trim() !== '')) expect(report).not.toContain(line);
    }
    const entry = BOARD_TEXT.replace('The mailbox queues notices.', 'The mailbox of someone@example.com queues notices.');
    const report = boardReport(entry, BOARD_TEXT, reason)!;
    expect(report).toMatch(/\nChanged: \w+ from \[withheld\] to \[withheld\]\n[\s\S]*\n-\[withheld\]\n\+.*The mailbox queues notices\./u);
    expect(report).not.toContain('someone@');
  });

  test('a board with a fault can be repaired, and the report names the lines', () => {
    const broken = BOARD_TEXT.replace('- **M3** [Decided · Owner]', '- **M3** [Decided]');
    const after = finishBoard(broken, broken.replace('- **M3** [Decided]', '- **M3** [Decided · Owner]'), stamp);
    expect(readBoardText(after).entries.some(entry => entry.id === 'M3')).toBe(true);
    expect(boardReport(broken, after, reason)).toContain('- **M3** [Decided] G');
  });
});

describe('public whiteboard text', () => {
  const token = (prefix: string) => `${prefix}${'a1'.repeat(20)}`;

  test('takes plain words and links that anybody can open', () => {
    for (const text of [
      'GET /pm-chat', '50%/60%', 'token：12000 一轮', '密钥：GitHub Actions 里', 'secret: none',
      'https://example.com/x#synthetic', 'https://example.com:8443/x', 'https://docs.example.com/guide#section', 'https://docs.example.com:3000/x?key1=1&sort=asc#section',
      'See https://github.com/owner/repo/issues/7#issuecomment-9, [the plan](https://github.com/owner/repo/blob/main/docs/plan.md#next-step): done.',
      '**P1** 见https://example.com/a/b。下一步', 'Is it https://docs.example.com/guide?', 'Clone git@github.com:owner/repo.git, then read `src/core/a.ts` and and/or.',
      '见[设计](https://github.com/owner/repo/issues/1)的说明，**[甲](https://example.com/a)**和[乙](https://example.com/b)。', '前端/后端，设计/UI/交互，密钥遮盖：聊天里，密码：由所有者输入', '密码规则：至少八位。密钥：#4700。密码是所有者输入的', '桌面端/web/CLI 和 中/en/ja', '密钥：\n- GitHub\n- npm\n\n## Overall', '分支 task-4687-whiteboard-pm-chat: ready', '分支 task-4687-whiteboard-pm-chat 和 claude/task-whiteboard-chat-feature/plan.md',
      '合并后（[#12](https://github.com/owner/repo/issues/12)已合并）再看 https://example.com/x，然后看#12。', '|https://example.com/a|https://example.com/b|', 'https://github.com/owner/repo/blob/main/app/[[...slug]]/page.tsx',
      '- 用 curl 看接口\n- 然后 git push -u origin main', '见[设计](https://example.com/x)，A&B 测试', '|[a](https://example.com/x)|R&D|', '|https://example.com/x|R&D|', 'The token is base64 encoded.', '- **P10** [Decided · Owner] M1 · [Credentials](https://github.com/owner/repo/issues/10): Only the owner approves them.', '[凭证](https://github.com/owner/repo/issues/10): GitHub token 不进白板。', 'The PM\'s list\n- run it with `--token`\n- then stop',
      'About ~5/10, _https://example.com/x_ and https://example.com/x，见#12。', '"https://example.com/a", (https://example.com/a(b)/c) and `https://example.com/@scope/x`.',
      '[a](https://github.com/owner/repo/blob/main/app/[id]/page.tsx),[b](https://github.com/owner/repo/blob/main/app/(auth)/C++/README.md#%E7%9B%AE%E6%A0%87)',
      '[设计](https://github.com/owner/repo/blob/main/docs/%E8%AE%BE%E8%AE%A1.md)：完成', 'https://github.com/owner/repo/blob/main/a.ts#L1-L9',
      'task_live_0123456789abcdef, highs_somethingLongEnough20 and ASIAPACIFICNORTHEAST are names.',
    ]) expect([text, isPrivateBoardText(text)]).toEqual([text, false]);
  });

  test('refuses what can hold a credential, a path of a computer or an address of a person', () => {
    for (const text of [
      ...['gho_', 'ghs_', 'glpat-', 'npm_', 'ya29.', 'sk_live_', 'rk_live_'].map(token), `AIza${'b'.repeat(35)}`, 'ASIA0123456789ABCDEF',
      '--token synthetic-value', `curl -H 'x-api-key: synthetic-value' https://example.com/x`, 'API_TOKEN=synthetic-value',
      '~/plans/next.md', '$HOME/plans', '/Users/someone/plan.md', '\\\\server\\share',
      'someone@example.com', 'mailto:someone@example.com', 'someone@github.com', '写信给someone@example.com。',
      'https://name@github.com/owner/repo', 'https://someone@example.com/x', 'https://example.com/cb#access_token=synthetic',
      'https://example.com/x?t%6fken=synthetic', 'https://example.com/x?session=synthetic', 'https://localhost/Users/someone/.env', 'https://Users/someone/x',
      'https://127.0.0.1/x', 'https://build.internal/x', 'http://example.com/x', 'https\u02d0//example.com/x', '%APPDATA%\\x', '%userprofile%\\x', 'git@github.com.example.org', 'example.com/x?session=synthetic', 'www.example.com/#access_token=synthetic',
      'https://docs.example.com/白板#access_token=synthetic', 'https://docs.example.com/白板?session=synthetic', 'https://docs.example.com/白板?t%6fken=synthetic',
      'https://github.com/owner/repo/blob/main/docs/设计.md#access_token=synthetic', "https://example.com/team/O'Brien?token=synthetic", 'https://example.com/a\u200b?t=synthetic',
      'Login owner, password: synthetic', 'api_key=synthetic', 'api-key: synthetic', '{"password": "synthetic"}', '密码：synthetic', 'password：synthetic', '计划写在/Users/someone/plan.md里', '写在/Users/张三', '写在C:\\x',
      ...['（草稿）#synthetic', '（草稿）?synthetic', '，草稿#synthetic', '—b#synthetic', '’b?auth[token]=synthetic', ')(#synthetic)', '·@github.com/x', '。?a==synthetic', '|?synthetic'].map(rest => `https://docs.example.com/plan${rest}`),
      'https://evil.co—m/Users/someone/.env', 'docs.example.com/plan#synthetic', '写信给某人@example.com', 'git@github.com.中国', '--token $https://example.com/a', '\ue000',
      'curl --token "\nsynthetic" x', 'curl -H "x-api-key:\n# synthetic" x', 'curl --header "x-api-key:\n# synthetic" x', 'curl --proxy-header "x-auth-token:\n synthetic" x', "curl -4H $'x-api-key:\n# synthetic' x", 'curl --oauth2-bearer "\nsynthetic" x', 'curl --token \\\n  synthetic x', 'password: |\n  synthetic', '- name: API_TOKEN\n  value: synthetic',
      '登录 staging，密码：“synthetic”。', '**密码：** synthetic', '密码：「synthetic」', '__密码__＝【synthetic】', 'password：“synthetic”', 'secret key：synthetic', '私钥：\n  synthetic', '密\u200b码：synthetic', 'ＰＡＳＳＷＯＲＤ：synthetic',
      '登录。\n密码：\nsynthetic', 'password:\n\nsynthetic', '**密码：**\nsynthetic', '密码：                synthetic', '密码：\n- synthetic9', '密码：#123456', '密码（staging）：synthetic', '写在/workspace/app/plan', '_/Users/someone/x_', '-~/plans/x', '密码꞉synthetic', 'https://example.com/x）＃synthetic', 'https://example.com/x，%23synthetic',
      '[a](https://example.com/x)?session=synthetic', '[a](https://example.com/x)/Users/someone', 'https://example.com/a%40b.com', 'https://example.com/%252Fx', 'https://x.localdomain/a', 'https://box.ts.net/a',
      'https://evil.coм/Users/someone/.env', 'https://evil.coм:8443/x', 'https://name.token中文@github.com/owner/repo', 'https://example.com/a)?session=synthetic', 'https://example.com/x)/Users/someone',
      'https://example.com/%2FUsers%2Fsomeone', 'https://github.com/x#access_token%3Dsynthetic', 'https://example.com/x%3Fsession%3Dsynthetic', 'https://example.com/x,https://localhost/y',
    ]) expect([text, isPrivateBoardText(`First line.\n${text}`)]).toEqual([text, true]);
  });

  test('a chat text shows links and names of branches whole, and hides each credential', () => {
    expect(publicPmText(`Read ${token('ghs_')}/x now`)).toBe('Read [REDACTED]/x now');
    for (const text of [
      '/Users/example/work/file.ts', 'https://docs.example.com/#/guide/setup', 'https://example.com/docs?page=/intro', 'https://github.com/o/r/blob/main/app/(auth)/page.tsx',
      'GET /pm-chat', '50%/60%', 'task-4687-whiteboard-pm-chat', 'https://docs.example.com/guide#section',
      'See claude/task-whiteboard-chat-feature/plan.md and fix-task-4687-whiteboard-pm-chat.', 'task-4687-PM-chat-on-the-whiteboard/desktop: ready', 'subtask-4687-whiteboard-pm-chat/plan.md', '[a](https://github.com/o/r/tree/task-4687-whiteboard-pm-chat/app/[id]/page.tsx),[b](https://example.com/b)。',
    ]) expect(publicPmText(text)).toBe(text);
    expect(publicPmText(`key ${token('sk-')} https://example.com/a)/Users/someone/x`)).toBe('key sk-[REDACTED] https://example.com/a)/Users/someone/x');
    for (const text of [
      '--task-token synthetic-value', '--mask-password=synthetic-value', '--disk-encryption-access-token synthetic-value', `-H "x-task-api-key: synthetic-value"`, '--task-whiteboard-chat-feature-token=synthetic-value',
    ]) expect(publicPmText(`curl ${text} https://example.com`)).not.toContain('synthetic-value');
  });

  test('refuses a name and its value also as the goal that the page writes', () => {
    expect(isPrivateBoardText(replaceGoal(BOARD_TEXT, '登录 staging。\n  密码：\n  synthetic', 'https://example.com/goal'))).toBe(true);
  });

  test('reads a long board in parts', () => {
    const long = '- A plain line of the board.\n'.repeat(1_500);
    expect(isPrivateBoardText(long)).toBe(false);
    for (const secret of ['see /Users/someone/x', 'curl -H "x-api-key:\n# synthetic" x', 'password: |\n  synthetic']) {
      for (const at of [0, 15_979, 16_008, 24_012, long.length]) expect([at, isPrivateBoardText(`${long.slice(0, at)}\n${secret}\n${long.slice(at)}`)]).toEqual([at, true]);
    }
  });

  test('a token that only the chat knows cuts no text that the shared rules hide whole', () => {
    for (const first of ['gho_', 'ghs_', 'sk_live_'].map(token)) {
      for (const text of [
        `https://example.com/hook?token=${first}&secret=synthetic-rest`, `https://name:${first}@example.com/synthetic-rest`,
        `https://hooks.slack.com/services/${first}/synthetic-rest`, `//registry.example.com/${first}/:_auth=synthetic-rest`, `curl -u name:${first}synthetic-rest https://example.com`,
      ]) {
        expect(withoutSecrets(text)).toBe(replaceSecrets(text).replace(first, '[REDACTED]'));
        for (const shown of [withoutSecrets(text), publicPmText(text)]) {
          expect(shown).not.toContain('synthetic-rest');
          expect(shown).not.toContain(first);
        }
      }
    }
    expect(withoutSecrets(JSON.stringify({ body: `Line\n${token('ghs_')}` }))).toBe('{"body":"Line\\n[REDACTED]"}');
  });
});

describe('whiteboard goal', () => {
  const goal = 'One person steers many agents.\nServes: owners of small teams.\nSuccess: a decision takes one minute.';

  test('takes a few short lines, links its report and leaves the rest alone', () => {
    const text = finishBoard(BOARD_TEXT, replaceGoal(BOARD_TEXT, `  ${goal.replaceAll('\n', ' \r\n\r\n')} `, 'https://example.com/r'), stamp);
    expect(readBoardText(text).goal).toEqual({ sentence: goal, source: 'https://example.com/r' });
    expect(readBoardText(text).order).toBe('The view first, then the plugin.');
    expect(boardReport(BOARD_TEXT, text, reason)!.split('\n').slice(0, 2)).toEqual([
      '**Whiteboard change** · goal and order',
      `Changed: goal from "Let one person steer many agents with little attention." to ${JSON.stringify(goal)}`,
    ]);
    // The next goal replaces every line of this one.
    expect(readBoardText(replaceGoal(text, 'Short.', 'https://example.com/r2')).goal).toEqual({ sentence: 'Short.', source: 'https://example.com/r2' });
  });

  test('refuses text that the board would read as something else, and a long goal', () => {
    for (const bad of ['', 'One.\n## Overall v9', 'One.\n```\ncode', 'One.\n**Order** first this', 'x'.repeat(601), Array.from({ length: 9 }, () => 'a').join('\n')]) {
      expect(() => replaceGoal(BOARD_TEXT, bad, 'https://example.com/r')).toThrow(BoardEditError);
    }
  });
});

describe('whiteboard notes', () => {
  const without = (text: string, id: string) => text.split('\n').filter(line => !line.startsWith(`- **${id}**`)).join('\n');
  const pin = (text: string, note: { on: string | null; text: string; when: string | null }) => finishBoard(text, pinNote(text, note), stamp);
  const first = pin(BOARD_TEXT, { on: 'P14', text: 'Ask two users first.', when: '#12 merged' });

  test('stand before the dropped options, change no entry, and never get an old id again', () => {
    expect(readBoardText(first).notes).toEqual([{ id: 'N1', on: 'P14', text: 'Ask two users first.', when: '#12 merged' }]);
    expect(readBoardText(first).entries).toEqual(readBoardText(BOARD_TEXT).entries);
    expect(first.match(/^## .*$/gmu)!.slice(-2)).toEqual(['## Notes v1', '## Earlier options']);
    expect(boardReport(BOARD_TEXT, first, reason)).toContain('Pinned: "- **N1** P14: Ask two users first. When: #12 merged"');
    const second = pin(first, { on: null, text: 'Look at the price.', when: null });
    expect(readBoardText(second).notes.map(({ id, on, when }) => [id, on, when])).toEqual([['N1', 'P14', '#12 merged'], ['N2', null, null]]);
    const removed = finishBoard(second, without(second, 'N2'), stamp);
    expect(boardReport(second, removed, reason)).toContain('Removed: the note "- **N2**: Look at the price."');
    expect(readBoardText(pin(finishBoard(removed, without(removed, 'N1'), stamp), { on: 'G', text: 'Again.', when: null })).notes[0]!.id).toBe('N5');
  });

  test('refuses a lost entry, a text that reads as something else, and an entry that leaves its note behind', () => {
    expect(() => pinNote(BOARD_TEXT, { on: 'P99', text: 'x', when: null })).toThrow('P99 is not on the board');
    expect(() => pinNote(BOARD_TEXT, { on: null, text: 'Tell them When: later', when: null })).toThrow('cannot hold this note');
    expect(() => pinNote(BOARD_TEXT, { on: null, text: 'a\n## Overall v9', when: null })).toThrow(BoardEditError);
    const entry = first.split('\n').findIndex((line) => line.startsWith('- **P14**'));
    expect(() => finishBoard(first, first.split('\n').filter((_line, index) => index !== entry && index !== entry + 1).join('\n'), stamp)).toThrow('the entry P14 of the note N1');
  });

  test('code proves only a condition that names GitHub facts', () => {
    expect(noteFacts('#12 merged')).toEqual([{ kind: 'merged', number: 12 }]);
    expect(noteFacts('#12 和 #13 关闭后')).toEqual([{ kind: 'closed', number: 12 }, { kind: 'closed', number: 13 }]);
    expect(noteFacts('v0.46.0 发布了')).toEqual([{ kind: 'released', tag: 'v0.46.0' }]);
    for (const open of ['#12 not merged', '#12 or #13', '#1 merged and #2 closed', 'two users asked', '发布后', '#12 失败', '#12 released', 'v1.2.0 merged', 'v1.2.0 关闭']) expect(noteFacts(open)).toBeNull();
  });
});
