// The pull request title and body. Sections: What was wrong, What changed,
// How it was tested, Checks, Videos, Devices, Not checked.
import { basename } from 'node:path';
import type { FixSummary } from '../agent/prompt.ts';
import { checksSection, devicesSection, type Check } from '../proof/checks.ts';
import { gifImage } from '../proof/gif.ts';
import { testLine, type TestResult, type Video } from '../proof/proof.ts';
import type { Task } from '../types.ts';

export const GRIDBUILD_URL = 'https://gridbuild.iterelle.tech';

/** The trailer under each commit message: "Gridbuild task <id>", or "Task <id>" with attribution off. */
export function taskTrailer(taskId: string, attribution = true): string {
  return `${attribution ? 'Gridbuild task' : 'Task'} ${taskId}`;
}

/** The disclosure line in the body of every pull request on a public repo. */
export const AI_DISCLOSURE = '> This pull request was written by an AI engineer (Gridbuild). A maintainer reviews it before anything is merged.';

export function prTitle(task: Task): string {
  const title = task.title.trim().replace(/\s+/g, ' ');
  return title.length > 100 ? `${title.slice(0, 97)}...` : title;
}

function sourceLine(task: Task): string {
  return task.source === 'github' ? `Fixes #${task.ref}` : '';
}

const PLATFORMS = [
  ['ios', 'iOS Simulator'],
  ['android', 'Android Emulator'],
] as const;

export function prBody(o: {
  task: Task;
  summary?: FixSummary;
  tests?: TestResult;
  videos: Video[];
  links: Record<string, string>;
  notChecked: string[];
  /** Name and link Gridbuild in the footer. Off with "pr": { "attribution": false }. */
  attribution?: boolean;
  /** PASS, FAIL or NOT CHECKED for the tests, each video and each device. */
  checks?: Check[];
  /** Say plainly that an AI engineer wrote this. On for public repos, whatever `attribution` says. */
  aiAssisted?: boolean;
}): string {
  const s = o.summary;
  const cell = (platform: string, phase: string) => {
    const v = o.videos.find((x) => x.platform === platform && x.phase === phase);
    if (!v) return 'not recorded';
    const name = basename(v.file);
    // No link when its GIF could not be made or published: name the video, which stays on this machine.
    return `${o.links[name] ? gifImage(name, o.links[name]) : `\`${name}\``}${v.attempt ? '<br>(attempt only, see Not checked)' : ''}`;
  };

  const tested = [s?.tested?.trim() || 'The AI engineer did not describe its own checks.', '', `Tests: ${testLine(o.tests)}`];
  if (o.tests?.tail) {
    tested.push('', `<details><summary>Test output (last lines)</summary>`, '', '```', o.tests.tail.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ''), '```', '', '</details>');
  }

  const notChecked = [...(s?.notChecked ?? []), ...o.notChecked].map((n) => n.trim()).filter(Boolean);
  if (o.tests && !o.tests.passed) notChecked.unshift('Tests fail on this branch; see How it was tested.');

  return [
    sourceLine(o.task),
    ...(o.aiAssisted ? [AI_DISCLOSURE] : []),
    '## What was wrong',
    s?.wrong?.trim() || o.task.title,
    '## What changed',
    s?.changed?.trim() || 'See the diff. The AI engineer gave no summary.',
    '## How it was tested',
    tested.join('\n'),
    ...(o.checks ? ['## Checks', checksSection(o.checks)] : []),
    '## Videos',
    ['| | Before | After |', '|---|---|---|', ...PLATFORMS.map(([p, name]) => `| ${name} | ${cell(p, 'before')} | ${cell(p, 'after')} |`)].join('\n'),
    ...(o.checks && devicesSection(o.checks, o.links) ? ['## Devices', devicesSection(o.checks, o.links)] : []),
    '## Not checked',
    notChecked.length ? notChecked.map((n) => `- ${n}`).join('\n') : '- Nothing the AI engineer knows of.',
    '---',
    o.attribution === false ? `Task \`${o.task.id}\`.` : `Opened by [Gridbuild](${GRIDBUILD_URL}) for task \`${o.task.id}\`: a free, open-source AI engineer that reproduces mobile bugs, fixes them and films the fix on iOS and Android, on your own machine.`,
  ].filter(Boolean).join('\n\n');
}
