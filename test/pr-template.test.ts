// The pull request follows the repo's template, rules and skills; Gridbuild's own layout is the fallback.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileActivity } from '../src/activity.ts';
import { DRIVE_SCHEMA, FIX_SCHEMA, fixPrompt, PR_SCHEMA, readPrTemplate, readRepoSkills } from '../src/agent/prompt.ts';
import { parseConfig } from '../src/config.ts';
import { fileLessons } from '../src/lessons.ts';
import { fillPrBody } from '../src/pr/body.ts';
import type { OpenRequest, PrHost } from '../src/pr/host.ts';
import { fileQueue } from '../src/queue.ts';
import { runOnce, type RunnerDeps } from '../src/runner.ts';
import type { Source, Task } from '../src/types.ts';
import { fakeAgent, fakeDevice, fixtureRepo, gitAndFakes, tempDir, writeFiles } from './fakes.ts';

const task: Task = { id: 'github-5', source: 'github', ref: '5', title: 'Labels squeezed', body: 'The labels are squeezed.' };
const TEMPLATE = '<!-- Read CONTRIBUTING.md first. -->\n\n## Problem\n\n## Change\n\n## Verification\n';

test('repo files: the PR template where GitHub looks, and the skills with their descriptions', async () => {
  const repo = await fixtureRepo({
    '.github/PULL_REQUEST_TEMPLATE.md': TEMPLATE,
    '.agents/skills/test-mobile/SKILL.md': '---\nname: test-mobile\ndescription: Test the iOS and Android app.\n---\n# Test',
    '.claude/skills/test-mobile/SKILL.md': '---\nname: test-mobile\ndescription: A copy.\n---\n',
    '.claude/skills/release/SKILL.md': '---\nname: release\ndescription: "Ship a release."\n---\n',
  });
  assert.deepEqual(await readPrTemplate(repo), { name: '.github/PULL_REQUEST_TEMPLATE.md', text: TEMPLATE });
  assert.equal(await readPrTemplate(await fixtureRepo({ 'a.txt': 'x' })), undefined);
  const skills = await readRepoSkills(repo);
  assert.deepEqual(skills, [
    { name: 'test-mobile', path: '.agents/skills/test-mobile/SKILL.md', description: 'Test the iOS and Android app.' },
    { name: 'release', path: '.claude/skills/release/SKILL.md', description: 'Ship a release.' },
  ]);
  const prompt = fixPrompt({ task, rules: [], lessons: '', branch: 'b', skills });
  assert.match(prompt, /## The repo's skills \(use them first\)/);
  assert.match(prompt, /- `test-mobile` \(\.agents\/skills\/test-mobile\/SKILL\.md\): Test the iOS and Android app\./);
  assert.doesNotMatch(fixPrompt({ task, rules: [], lessons: '', branch: 'b' }), /repo's skills/);
});

test('PR body: the proof goes where the markers are, a missing one at the end, and the issue is linked', () => {
  const input = { task, videos: [], links: {}, notChecked: [], checks: [{ name: 'Tests', state: 'PASS' as const }] };
  const body = fillPrBody('<!-- comment -->\n## Problem\n\nSqueezed labels.\n\n## Verification\n\n{{checks}}', input)!;
  assert.match(body, /^Fixes #5\n\n## Problem/);
  assert.doesNotMatch(body, /comment|\{\{/);
  assert.match(body, /## Verification\n\nAll 1 check passed\./);
  assert.match(body, /\| \| Before \| After \|[\s\S]*---\n\nOpened by \[Gridbuild\]/, 'the videos it left out come before the footer');
  assert.equal(fillPrBody('Closes #5. Short.', input), undefined, 'too short to be a description: Gridbuild writes its own');
});

test('runner: the AI engineer fills in the repo template and title, and Gridbuild falls back to its own body', async () => {
  for (const writes of [true, false]) {
    const repo = await fixtureRepo({ 'a.txt': 'Helo\n', '.github/pull_request_template.md': TEMPLATE });
    const state = tempDir();
    const agent = fakeAgent((job) => {
      if (job.schema === FIX_SCHEMA) {
        writeFiles(job.cwd, { 'a.txt': 'Hello\n' });
        return { data: { wrong: 'A typo.', changed: 'Fixed it.', tested: 'Read it.', notChecked: ['I did not run the app on a device.'] } };
      }
      if (job.schema === PR_SCHEMA) {
        assert.match(job.prompt, /The repo's pull request template \(\.github\/pull_request_template\.md\): fill it in/);
        assert.match(job.prompt, /- android after; steps: Opened it/);
        return writes ? { data: { title: 'fix(mobile): labels are no longer squeezed', body: '## Problem\n\nLabels were squeezed.\n\n## Change\n\nFixed the typo.\n\n## Verification\n\n{{checks}}\n\n{{videos}}' } } : { ok: false, error: 'stopped' };
      }
      return { data: { shown: true, reproduced: true, note: 'Shows it.', steps: ['Opened it'] } };
    });
    const opened: OpenRequest[] = [];
    const host: PrHost = {
      async publishProof() { return {}; },
      async open(req) { opened.push(req); return { url: 'https://github.com/me/app/pull/7', number: 7, branch: req.branch, worktree: req.worktree }; },
      async push() {},
    };
    const source: Source = { name: 'github', get: async () => task };
    const config = parseConfig({ stateDir: state, proof: { android: { run: 'true' } }, limits: { perTaskUsd: 1 } }, repo);
    const deps: RunnerDeps = {
      config, exec: gitAndFakes(), queue: fileQueue(state), activity: fileActivity(state), lessons: fileLessons(state),
      agent, devices: [fakeDevice('android')], host, sources: [source], dryRun: false,
    };
    assert.ok(await runOnce(deps, '5'));
    assert.ok(agent.jobs.some((j) => j.schema === DRIVE_SCHEMA));
    const { title, body } = opened[0];
    if (writes) {
      assert.equal(title, 'fix(mobile): labels are no longer squeezed');
      assert.match(body, /^Fixes #5\n\n## Problem\n\nLabels were squeezed\.\n\n## Change\n\nFixed the typo\.\n\n## Verification\n\n.*checks passed\./s);
      assert.match(body, /\| Android Emulator \| `android-before\.mp4` \| `android-after\.mp4` \|/);
      assert.doesNotMatch(body, /## Not checked|did not run the app/);
    } else {
      assert.equal(title, 'Labels squeezed');
      assert.match(body, /## What was wrong\n\nA typo\./, "Gridbuild's own body");
    }
  }
});
