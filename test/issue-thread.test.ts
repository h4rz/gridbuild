// What the AI engineer reads from an issue: its comments too.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { issueToTask } from '../src/github.ts';

test('issue comments come after the description, oldest first, and newer ones are said to win', () => {
  const task = issueToTask({
    number: 5, title: 'Crash', body: 'Tapping save crashes', url: 'u', labels: [],
    comments: [
      { author: { login: 'ana' }, body: 'Only on iOS', createdAt: '2026-12-01T10:00:00Z' },
      { author: { login: 'bo' }, body: '  ' },
      { author: { login: 'cy' }, body: 'Actually both platforms', createdAt: '2026-12-02T10:00:00Z' },
    ],
  });
  assert.match(task.body, /^Tapping save crashes\n\nComments, oldest first \(a newer comment overrides older ones and the description\):\n\nana \(2026-12-01\): Only on iOS\n\ncy \(2026-12-02\): Actually both platforms$/);
  assert.equal(issueToTask({ number: 6, title: 't', body: 'b', url: 'u' }).body, 'b');
});
