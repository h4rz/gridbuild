// End-to-end dry run, with nothing outside this Mac: a local fixture git repo, a fake AI
// engineer that edits a file, and fake devices that write placeholder videos. It runs the
// real runner (worktree, plan, commit, tests, proof, PR body) in --dry-run mode.
//
//   node test/dry-run.ts
//
// prints where the branch, PR body and proof folder are. test/e2e.test.ts checks the same run.
import { readdirSync, writeFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileActivity } from '../src/activity.ts';
import { FIX_SCHEMA } from '../src/agent/prompt.ts';
import { loadConfig } from '../src/config.ts';
import { run } from '../src/exec.ts';
import { fileLessons } from '../src/lessons.ts';
import { dryRunHost } from '../src/pr/dryrun.ts';
import { fileQueue } from '../src/queue.ts';
import { runOnce, type RunnerDeps } from '../src/runner.ts';
import { fakeAgent, fakeDevice, fakeFfmpeg, fixtureRepo, gitIn, tempDir } from './fakes.ts';

export async function dryRunDemo(opts: { echo?: (line: string) => void } = {}) {
  const state = tempDir('gridbuild-state-');
  const repo = await fixtureRepo({
    'package.json': '{ "type": "module" }\n',
    'src/greeting.js': 'export const greeting = (name) => `Helo, ${name}!`;\n',
    'CONTRIBUTING.md': 'Keep changes small. Run the tests before you push.\n',
    '.gitignore': 'build/\n',
    'gridbuild.json': JSON.stringify({
      baseBranch: 'main',
      test: 'node --test --test-reporter=tap',
      stateDir: state,
      proof: {
        seconds: 5,
        deepLink: 'demo://home',
        ios: { run: 'echo "built and launched on $GRIDBUILD_DEVICE_ID"' },
        android: { run: 'echo "built and launched on $GRIDBUILD_DEVICE_ID"' },
      },
    }, null, 2) + '\n',
  });
  const taskFile = join(state, 'fix-greeting.md');
  writeFileSync(taskFile, '# The home screen says "Helo"\n\nThe greeting on the home screen reads "Helo, Sam!". It should read "Hello, Sam!".\n');

  // The fake AI engineer: plans a small fix, fixes the typo, and drives nothing.
  const agent = fakeAgent(async (job) => {
    const file = join(job.cwd, 'src/greeting.js');
    if (job.schema === FIX_SCHEMA) {
      await writeFile(file, (await readFile(file, 'utf8')).replace('Helo', 'Hello'));
      await writeFile(join(job.cwd, 'greeting.test.js'), [
        "import assert from 'node:assert/strict';",
        "import { test } from 'node:test';",
        "import { greeting } from './src/greeting.js';",
        "test('spells the greeting correctly', () => assert.equal(greeting('Sam'), 'Hello, Sam!'));",
        '',
      ].join('\n'));
      return {
        text: 'Fixed the typo in the greeting.',
        data: {
          wrong: 'The greeting had a typo: "Helo" instead of "Hello".',
          changed: 'Fixed the spelling in src/greeting.js.',
          tested: 'Ran the test suite.',
          regression: { name: 'spells the greeting correctly', files: ['greeting.test.js'] },
          notChecked: ['Other languages: the app has no translations yet.'],
        },
      };
    }
    return { text: 'Showed the home screen greeting.' };
  });

  const config = await loadConfig(repo);
  const deps: RunnerDeps = {
    config,
    // The fake devices write placeholder videos, so a pretend ffmpeg makes the GIFs.
    exec: async (cmd, args, o) => (cmd === 'ffmpeg' ? { stdout: '', stderr: '', timedOut: false, ...fakeFfmpeg(cmd, args)! } : run(cmd, args, o)),
    queue: fileQueue(config.stateDir),
    activity: fileActivity(config.stateDir, opts.echo),
    lessons: fileLessons(config.stateDir),
    agent,
    devices: [fakeDevice('ios'), fakeDevice('android')],
    host: dryRunHost({ stateDir: config.stateDir, baseBranch: config.baseBranch }),
    sources: [],
    dryRun: true,
  };

  const pr = await runOnce(deps, taskFile);
  if (!pr) throw new Error(`The dry run failed: ${(await deps.queue.list())[0]?.error}`);
  const runDir = join(state, 'runs', 'file-fix-greeting');

  return { repo, state, runDir, pr, agent, deps };
}

if (import.meta.main && !process.env.NODE_TEST_CONTEXT) {
  const r = await dryRunDemo();
  const commits = await gitIn(r.pr.worktree, 'log', '--format=%h %s', 'main..HEAD');
  console.log(`Dry run finished. Nothing left this Mac.

  Fixture repo   ${r.repo}
  Branch         ${r.pr.branch} (worktree ${r.pr.worktree})
${commits.split('\n').map((c) => `                 ${c}`).join('\n')}
  PR body        ${join(r.runDir, 'pr.md')}
  Proof folder   ${join(r.runDir, 'proof')}: ${readdirSync(join(r.runDir, 'proof')).join(', ')}
  Activity log   ${join(r.state, 'activity.jsonl')}
`);
}
