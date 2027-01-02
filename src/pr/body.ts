// The pull request title and body. The AI engineer fills in the repo's pull request template (or
// Gridbuild's own), and Gridbuild puts in the proof; `prBody` is Gridbuild's own body, the fallback.
import { basename } from 'node:path';
import type { FixSummary } from '../agent/prompt.ts';
import { checksSection, devicesSection, type Check } from '../proof/checks.ts';
import { CLIP_NOTE, videoLink } from '../proof/clip.ts';
import { stillBroken, testLine, type TestResult, type Video } from '../proof/proof.ts';
import { cut } from '../redact.ts';
import type { Task } from '../types.ts';

export const GRIDBUILD_URL = 'https://gridbuild.h4rz.dev';

/** The trailer under each commit message: "Gridbuild task <id>", or "Task <id>" with attribution off. */
export function taskTrailer(taskId: string, attribution = true): string {
  return `${attribution ? 'Gridbuild task' : 'Task'} ${taskId}`;
}

/** The disclosure line in the body of every pull request on a public repo. */
export const AI_DISCLOSURE = '> This pull request was written by an AI engineer (Gridbuild). A maintainer reviews it before anything is merged.';

export function prTitle(task: Task): string {
  const title = task.title.trim().replace(/\s+/g, ' ');
  return title.length > 100 ? cut(title, 97, '...') : title;
}

function sourceLine(task: Task): string {
  return task.source === 'github' ? `Fixes #${task.ref}` : '';
}

const PLATFORMS = [
  ['ios', 'iOS Simulator'],
  ['android', 'Android Emulator'],
] as const;

export interface BodyInput {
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
}

/** Before and after for each platform. */
function videosBlock(o: BodyInput): string {
  const cell = (platform: string, phase: string) => {
    const v = o.videos.find((x) => x.platform === platform && x.phase === phase);
    if (!v) return 'not recorded';
    const name = basename(v.file);
    // No link when its short version could not be made or published: name the video, which stays on this machine.
    return o.links[name] ? videoLink(name, o.links[name]) : `\`${name}\``;
  };
  // A platform with no video at all (not set up) gets no row; Not checked says why.
  const shown = PLATFORMS.filter(([p]) => o.videos.some((v) => v.platform === p));
  // Under the table: GitHub plays a video only when its link is alone in the cell.
  const named = (which: (v: Video) => boolean | undefined) => shown.flatMap(([p, name]) => ['before', 'after'].filter((phase) => o.videos.some((x) => x.platform === p && x.phase === phase && which(x))).map((phase) => `${name} ${phase}`));
  const broken = named(stillBroken);
  const attempts = named((v) => v.attempt && !stillBroken(v));
  const notes = [
    ...(o.videos.some((v) => o.links[basename(v.file)]) ? [CLIP_NOTE] : []),
    ...(broken.length ? [`Still broken, see Checks: ${broken.join(', ')}.`] : []),
    ...(attempts.length ? [`Attempt only, see Not checked: ${attempts.join(', ')}.`] : []),
  ];
  return ['| | Before | After |', '|---|---|---|', ...(shown.length ? shown : PLATFORMS).map(([p, name]) => `| ${name} | ${cell(p, 'before')} | ${cell(p, 'after')} |`), ...(notes.length ? ['', notes.join(' ')] : [])].join('\n');
}

function testOutputBlock(tests?: TestResult): string {
  if (!tests?.tail) return '';
  return ['<details><summary>Test output (last lines)</summary>', '', '```', tests.tail.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ''), '```', '', '</details>'].join('\n');
}

function footer(o: Pick<BodyInput, 'task' | 'attribution'>): string {
  return o.attribution === false
    ? `Task \`${o.task.id}\`.`
    : `Opened by [Gridbuild](${GRIDBUILD_URL}) for task \`${o.task.id}\`: a free, open-source AI engineer that reproduces mobile bugs, fixes them and films the fix on iOS and Android, on your own machine.`;
}

/** Gridbuild's own layout, for repos without a pull request template. The {{markers}} are filled by Gridbuild. */
export const DEFAULT_PR_TEMPLATE = [
  'Fixes #<issue number, or leave this line out when there is none>',
  '## What was wrong',
  '## What changed',
  '## How it was tested',
  '{{test-output}}',
  '## Checks',
  '{{checks}}',
  '## Videos',
  '{{videos}}',
  '## Not checked',
].join('\n\n');

/** The proof only Gridbuild writes: the AI engineer places these markers, never the content. */
export const PR_MARKERS = ['{{checks}}', '{{videos}}', '{{test-output}}'] as const;

/** Everything the AI engineer may say in the pull request, as plain facts. */
export function prFacts(o: BodyInput & { agent: string }): string {
  const s = o.summary;
  const lines = [
    o.task.source === 'github' ? `Issue: #${o.task.ref}` : 'Issue: none (the task came from a file), so no "Fixes #" or "Closes #" line.',
    `What was wrong (the AI engineer's words): ${s?.wrong?.trim() || o.task.title}`,
    `What changed: ${s?.changed?.trim() || 'no summary given; see the diff'}`,
    `How the AI engineer tested it: ${s?.tested?.trim() || 'not described'}`,
    `Tests: ${testLine(o.tests)}`,
    'Checks Gridbuild ran after the fix (the {{checks}} table shows these):',
    ...(o.checks ?? []).map((c) => `- ${c.name}: ${c.state}${c.reason ? ` (${c.reason})` : ''}`),
    'Videos (the {{videos}} block shows them):',
    ...o.videos.map((v) => `- ${v.platform} ${v.phase}${stillBroken(v) ? ': the problem still happens' : v.attempt ? ': only an attempt, it does not show the change' : ''}${v.steps?.length ? `; steps: ${v.steps.join('; ')}` : ''}${v.reason ? `; ${v.reason}` : ''}`),
    "Not checked, as the AI engineer wrote it while fixing (before Gridbuild's checks above ran):",
    ...[...(s?.notChecked ?? []), ...o.notChecked].map((n) => `- ${n.trim()}`),
    ...(o.tests && !o.tests.passed ? ['- Tests fail on this branch.'] : []),
    `Written by: ${o.agent}, run by Gridbuild.`,
  ];
  return lines.join('\n');
}

/**
 * The AI engineer's filled-in template with the proof put in. A marker it left out goes at the end, so
 * the proof is always there. Returns undefined when the text is unusable, and Gridbuild writes its own.
 */
export function fillPrBody(written: string, o: BodyInput): string | undefined {
  let body = written.trim().replace(/<!--[\s\S]*?-->/g, '').trim();
  if (body.length < 40) return undefined;
  const devices = o.checks ? devicesSection(o.checks, o.links) : '';
  const parts: Record<(typeof PR_MARKERS)[number], string> = {
    '{{checks}}': o.checks ? checksSection(o.checks) : `Tests: ${testLine(o.tests)}`,
    '{{videos}}': [videosBlock(o), devices && `**Devices**\n\n${devices}`].filter(Boolean).join('\n\n'),
    '{{test-output}}': testOutputBlock(o.tests),
  };
  const missing: string[] = [];
  for (const marker of PR_MARKERS) {
    if (body.includes(marker)) body = body.split(marker).join(parts[marker]);
    else if (parts[marker] && marker !== '{{test-output}}') missing.push(parts[marker]);
  }
  if (o.task.source === 'github' && !new RegExp(`#${o.task.ref}(?!\\d)`).test(body)) body = `Fixes #${o.task.ref}\n\n${body}`;
  return [
    ...(o.aiAssisted ? [AI_DISCLOSURE] : []),
    body.replace(/\n{3,}/g, '\n\n'),
    ...missing,
    '---',
    footer(o),
  ].join('\n\n');
}

export function prBody(o: BodyInput): string {
  const s = o.summary;
  const tested = [s?.tested?.trim() || 'The AI engineer did not describe its own checks.', '', `Tests: ${testLine(o.tests)}`];
  const output = testOutputBlock(o.tests);
  if (output) tested.push('', output);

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
    videosBlock(o),
    ...(o.checks && devicesSection(o.checks, o.links) ? ['## Devices', devicesSection(o.checks, o.links)] : []),
    '## Not checked',
    notChecked.length ? notChecked.map((n) => `- ${n}`).join('\n') : '- Nothing the AI engineer knows of.',
    '---',
    footer(o),
  ].filter(Boolean).join('\n\n');
}
