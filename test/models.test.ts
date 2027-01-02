// Model support: the Codex agent, a model per phase, allowed models, company accounts only,
// and cost model by model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { accountProblems, agentProblems, modelProblems } from '../src/agent/account.ts';
import { claudeAgent, claudeModels } from '../src/agent/claude.ts';
import { codexAgent, dropNulls, parseCodexOutput, strictSchema } from '../src/agent/codex.ts';
import { DRIVE_SCHEMA, FIX_SCHEMA } from '../src/agent/prompt.ts';
import { spendByModel } from '../src/cli.ts';
import { parseConfig } from '../src/config.ts';
import { doctor } from '../src/doctor.ts';
import { run } from '../src/exec.ts';
import { agentEvent } from '../src/proof/proof.ts';
import { fakeExec, fixtureRepo, gitAndFakes, tempDir } from './fakes.ts';

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const cli = (args: string[]) => run(process.execPath, [CLI, ...args], { timeoutMs: 30_000 });

const lines = (...events: object[]) => events.map((e) => JSON.stringify(e)).join('\n') + '\n';
const FIX = { wrong: 'A typo.', changed: 'Fixed it.', tested: 'Ran the check.', notChecked: [] };
const CODEX_OK = lines(
  { type: 'thread.started', thread_id: 't1' },
  { type: 'turn.started' },
  { type: 'item.completed', item: { id: 'item_0', type: 'command_execution', command: 'npm test', exit_code: 0 } },
  { type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text: JSON.stringify(FIX) } },
  { type: 'turn.completed', usage: { input_tokens: 12000, cached_input_tokens: 8000, output_tokens: 900 } },
);

async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const saved = { ...process.env };
  for (const [k, v] of Object.entries(vars)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  try {
    return await fn();
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
}

test('codex: runs codex exec --json with the prompt on stdin, a strict output schema, and reads the answer and tokens', async () => {
  let schema: any;
  const exec = fakeExec((cmd, args) => {
    if (cmd !== 'codex') return undefined;
    schema = JSON.parse(readFileSync(args[args.indexOf('--output-schema') + 1], 'utf8'));
    return { stdout: CODEX_OK };
  });
  const r = await withEnv({ OPENAI_API_KEY: 'sk-test', GH_TOKEN: 'gh-secret', CODEX_HOME: '/codex' }, () =>
    codexAgent({ command: 'codex', args: ['--dangerously-bypass-approvals-and-sandbox'], model: 'gpt-fast', env: ['OPENAI_API_KEY'] }, exec)
      .run({ prompt: 'fix it', cwd: '/wt', timeoutMs: 1000, schema: FIX_SCHEMA, model: 'gpt-big' }));
  const [call] = exec.calls;
  assert.deepEqual(call.args.slice(0, 6), ['exec', '--json', '--color', 'never', '--model', 'gpt-big'], 'the job model wins over the agent model');
  assert.deepEqual(call.args.slice(-2), ['--dangerously-bypass-approvals-and-sandbox', '-'], 'the prompt comes from stdin');
  assert.deepEqual([call.opts.cwd, call.opts.input, call.opts.timeoutMs, call.opts.cleanEnv], ['/wt', 'fix it', 1000, true]);
  assert.equal(call.opts.env?.GH_TOKEN, undefined);
  assert.deepEqual([call.opts.env?.OPENAI_API_KEY, call.opts.env?.CODEX_API_KEY, call.opts.env?.CODEX_HOME], ['sk-test', 'sk-test', '/codex']);
  assert.equal(schema.additionalProperties, false);
  assert.ok(!call.args.includes('forced_login_method="api"'));
  assert.equal(r.ok, true);
  assert.deepEqual(r.data, FIX);
  assert.equal(r.costUsd, undefined, 'a model with no known price is never guessed');
  assert.deepEqual(r.models, [{ model: 'gpt-big', costUsd: undefined, inputTokens: 12000, outputTokens: 900 }]);
  assert.equal(typeof r.durationMs, 'number');
});

test('codex: its cost comes from the tokens it reports, cached ones at their own price', async () => {
  const r = await codexAgent({ command: 'codex', args: [], model: 'gpt-6.3-astra' }, fakeExec(() => ({ stdout: CODEX_OK }))).run({ prompt: 'p', cwd: '/', timeoutMs: 1 });
  // 4,000 new tokens at $8, 8,000 cached at $0.40 and 900 out at $40, per million.
  assert.equal(r.costUsd?.toFixed(4), '0.0712');
  assert.equal(r.models?.[0].costUsd, r.costUsd);
});

test('codex: reports failed turns, timeouts and a missing CLI, and companyAccountOnly never uses a ChatGPT login', async () => {
  const agent = (r: object, o = {}) => codexAgent({ command: 'codex', args: [], ...o }, fakeExec(() => r));
  const failed = await agent({ code: 1, stdout: lines({ type: 'turn.started' }, { type: 'turn.failed', error: { message: 'usage limit reached' } }) }).run({ prompt: 'p', cwd: '/', timeoutMs: 1 });
  assert.equal(failed.ok, false);
  assert.match(failed.error ?? '', /Codex stopped: usage limit reached/);
  const cut = await agent({ code: 124, timedOut: true, stdout: lines({ type: 'turn.started' }) }).run({ prompt: 'p', cwd: '/', timeoutMs: 1 });
  assert.match(cut.error ?? '', /Codex stopped: timed out/);
  const silent = await agent({ code: 124, timedOut: true }).run({ prompt: 'p', cwd: '/', timeoutMs: 60_000 });
  assert.match(silent.error ?? '', /Codex gave no result: timed out after 60s/);
  const missing = await agent({ code: 127, stderr: 'command not found: codex' }).run({ prompt: 'p', cwd: '/', timeoutMs: 1 });
  assert.match(missing.error ?? '', /command not found: codex/);

  const exec = fakeExec(() => ({ stdout: CODEX_OK }));
  const r = await codexAgent({ command: 'codex', args: [], companyAccountOnly: true }, exec).run({ prompt: 'p', cwd: '/', timeoutMs: 1 });
  assert.ok(exec.calls[0].args.includes('forced_login_method="api"'));
  assert.ok(!exec.calls[0].args.includes('--output-schema'), 'no schema, no schema file');
  assert.deepEqual(r.models?.[0].model, 'default');
  assert.equal(parseCodexOutput('not json\n' + CODEX_OK).inputTokens, 12000);
});

test('codex: a finished turn after very long output counts, and an earlier message never stands in for a final one left out', async () => {
  const message = (text: string) => JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } });
  const codex = (final: string) => codexAgent({ command: 'codex', args: [] }, (_cmd, _args, opts) => run(process.execPath, ['-e', `
    const command = JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', aggregated_output: 'x'.repeat(100_000) } }) + '\\n';
    process.stdout.write(${JSON.stringify(message('{"summary":"not done yet"}') + '\n')});
    for (let i = 0; i < 600; i++) process.stdout.write(command);
    process.stdout.write(${final} + '\\n' + ${JSON.stringify(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 5, output_tokens: 6 } }) + '\n')});
  `], { timeoutMs: opts?.timeoutMs })).run({ prompt: 'p', cwd: '/', timeoutMs: 60_000 });

  const r = await codex(JSON.stringify(message('{"summary":"done"}')));
  assert.equal(r.error, undefined);
  assert.deepEqual([r.ok, r.data], [true, { summary: 'done' }]);
  assert.deepEqual([r.models?.[0].inputTokens, r.models?.[0].outputTokens], [5, 6]);

  const lost = await codex(`JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'y'.repeat(40e6) } })`);
  assert.deepEqual([lost.text, lost.data], ['', undefined]);
});

test('codex: optional schema fields become nullable for strict structured output, and nulls are dropped from the answer', () => {
  const drive = strictSchema(DRIVE_SCHEMA);
  assert.deepEqual(drive.required, Object.keys(DRIVE_SCHEMA.properties));
  assert.deepEqual(drive.properties.reproduced.type, ['boolean', 'null']);
  assert.deepEqual(drive.properties.steps.type, ['array', 'null']);
  assert.equal(drive.properties.shown.type, 'boolean', 'required fields stay as they are');
  assert.deepEqual(DRIVE_SCHEMA.required, ['shown', 'note'], 'the shared schema is not changed');
  assert.deepEqual(dropNulls({ shown: true, note: 'ok', reproduced: null, steps: [{ a: null, b: 1 }] }), { shown: true, note: 'ok', steps: [{ b: 1 }] });
});

test('claude: uses the job model, and reads cost model by model', async () => {
  const exec = fakeExec(() => ({ stdout: JSON.stringify({ type: 'result', subtype: 'success', result: 'ok', total_cost_usd: 0.5,
    modelUsage: { 'claude-big': { inputTokens: 10, cacheReadInputTokens: 90, outputTokens: 20, costUSD: 0.45 }, 'claude-small': { inputTokens: 5, outputTokens: 1, costUSD: 0.05 } } }) }));
  const r = await claudeAgent({ command: 'claude', args: [], model: 'claude-small' }, exec).run({ prompt: 'p', cwd: '/', timeoutMs: 1, model: 'claude-big' });
  assert.equal(exec.calls[0].args[exec.calls[0].args.indexOf('--model') + 1], 'claude-big');
  assert.deepEqual(r.models, [{ model: 'claude-big', costUsd: 0.45, inputTokens: 100, outputTokens: 20 }, { model: 'claude-small', costUsd: 0.05, inputTokens: 5, outputTokens: 1 }]);
  assert.deepEqual(claudeModels({ total_cost_usd: 0.2 }, undefined), [{ model: 'default', costUsd: 0.2, inputTokens: undefined, outputTokens: undefined }]);
  assert.deepEqual(agentEvent('t', 'fix', r).models, r.models, 'the activity log keeps them');
});

test('config: provider, model per phase and the account settings, with defaults that keep agent.model working', () => {
  const d = parseConfig({ agent: { model: 'opus' } }, '/repo');
  assert.deepEqual([d.agent.provider, d.agent.command, d.agent.args], ['claude', 'claude', ['--permission-mode', 'bypassPermissions']]);
  assert.deepEqual(d.agent.models, { plan: 'opus', write: 'opus' });
  assert.deepEqual([d.agent.allowedModels, d.agent.companyAccountOnly], [[], false]);
  const c = parseConfig({ agent: { provider: 'codex', model: 'gpt-a', models: { plan: 'gpt-big' } } }, '/repo');
  assert.deepEqual([c.agent.command, c.agent.args], ['codex', ['--dangerously-bypass-approvals-and-sandbox']]);
  assert.deepEqual(c.agent.models, { plan: 'gpt-big', write: 'gpt-a' });
  assert.throws(() => parseConfig({ agent: { provider: 'gemini' } }, '/repo'), /"agent.provider" must be "claude" or "codex"/);
  assert.throws(() => parseConfig({ agent: { models: { write: 3 } } }, '/repo'), /"agent.models.write" must be a model name/);
  assert.throws(() => parseConfig({ agent: { companyAccountOnly: 'yes' } }, '/repo'), /must be true or false/);
});

test('allowed models: every configured model must be on the list, and the coding agent may not pick its own', () => {
  const agent = (a: object) => parseConfig({ agent: a }, '/repo').agent;
  assert.deepEqual(modelProblems(agent({ model: 'anything' })), [], 'no list, no limit');
  assert.deepEqual(modelProblems(agent({ allowedModels: ['a', 'b'], models: { plan: 'a', write: 'b' } })), []);
  const [bad] = modelProblems(agent({ allowedModels: ['a'], model: 'a', models: { write: 'c' } }));
  assert.match(bad, /the write model "c" is not in "agent.allowedModels" \(a\)/);
  assert.match(modelProblems(agent({ allowedModels: ['a'] })).join(), /no model is set for the plan step/);
});

test('company account only: needs an API key or a non-OpenRouter gateway that reaches the coding agent', () => {
  const agent = (a: object) => parseConfig({ agent: { companyAccountOnly: true, ...a } }, '/repo').agent;
  const none = {};
  assert.deepEqual(accountProblems(parseConfig({}, '/repo').agent, none), [], 'off by default');
  assert.match(accountProblems(agent({}), none)[0], /would sign in with a personal login. Set ANTHROPIC_API_KEY \(or ANTHROPIC_BASE_URL/);
  assert.match(accountProblems(agent({}), { ANTHROPIC_API_KEY: 'k' })[0], /ANTHROPIC_API_KEY is set but not listed/);
  assert.deepEqual(accountProblems(agent({ env: ['ANTHROPIC_API_KEY'] }), { ANTHROPIC_API_KEY: 'k' }), []);
  assert.deepEqual(accountProblems(agent({ env: ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN'] }), { ANTHROPIC_BASE_URL: 'https://ai.example.com' }), []);
  assert.match(accountProblems(agent({ env: ['ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY'] }), { ANTHROPIC_BASE_URL: 'https://openrouter.ai/api', ANTHROPIC_API_KEY: 'k' })[0], /points to OpenRouter/);
  const codex = (env: string[]) => agent({ provider: 'codex', env });
  assert.match(accountProblems(codex([]), none)[0], /Set OPENAI_API_KEY or CODEX_API_KEY \(or OPENAI_BASE_URL/);
  assert.match(accountProblems(codex(['ANTHROPIC_API_KEY']), { ANTHROPIC_API_KEY: 'k' })[0], /personal login/, 'an Anthropic key does not count for Codex');
  assert.deepEqual(accountProblems(codex(['OPENAI_API_KEY']), { OPENAI_API_KEY: 'k' }), []);
  assert.match(accountProblems(codex(['OPENAI_BASE_URL']), { OPENAI_BASE_URL: 'https://api.openrouter.ai/v1' })[0], /OpenRouter/);
  assert.equal(agentProblems(agent({ allowedModels: ['a'] }), none).length, 3);
});

test('status: AI spend model by model, with Codex tokens and older events', () => {
  const runs = [
    { ts: '', type: 'agent.finished', costUsd: 0.5, models: [{ model: 'claude-big', costUsd: 0.45, inputTokens: 1_200_000, outputTokens: 3000 }, { model: 'claude-small', costUsd: 0.05 }] },
    { ts: '', type: 'agent.finished', costUsd: 0.25, models: [{ model: 'claude-big', costUsd: 0.25 }] },
    { ts: '', type: 'agent.finished', models: [{ model: 'gpt-fast', inputTokens: 12000, outputTokens: 900 }] },
    { ts: '', type: 'agent.finished', costUsd: 0.1 },
  ];
  assert.deepEqual(spendByModel(runs), [
    'claude-big: $0.70 (2 runs, 1.2M tokens in, 3k out)',
    'claude-small: $0.05 (1 run)',
    'gpt-fast: cost not reported (1 run, 12k tokens in, 900 out)',
    'unknown model: $0.10 (1 run)',
  ]);
});

test('doctor: checks the Codex CLI and its login, and reports a model outside the allowed list', async () => {
  const repo = await fixtureRepo({ 'gridbuild.json': JSON.stringify({ agent: { provider: 'codex', allowedModels: ['gpt-a'], model: 'gpt-b' } }) });
  const exec = gitAndFakes((cmd, args) => {
    if (cmd === 'codex' && args[0] === '--version') return { stdout: 'codex-cli 1.0.0\n' };
    if (cmd === 'codex' && args[0] === 'login') return { stdout: 'Logged in using ChatGPT\n' };
    return { code: 127, stderr: `command not found: ${cmd}` };
  });
  const by = Object.fromEntries((await doctor({ repoDir: repo, exec, devices: [] })).map((r) => [r.name, r]));
  assert.deepEqual([by.Codex.status, by.Codex.detail], ['ok', 'codex-cli 1.0.0, Logged in using ChatGPT']);
  assert.equal(by['Claude Code'], undefined);
  assert.equal(by['AI account'].status, 'problem');
  assert.match(by['AI account'].fix ?? '', /"gpt-b" is not in "agent.allowedModels"/);
});

test('cli: a Codex run plans with the plan model and writes with the write model, and status shows cost by model', async () => {
  const state = tempDir();
  const fakeCodex = join(state, 'fake-codex.mjs');
  writeFileSync(fakeCodex, `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const prompt = readFileSync(0, 'utf8');
const model = args[args.indexOf('--model') + 1];
const schema = JSON.parse(readFileSync(args[args.indexOf('--output-schema') + 1], 'utf8'));
if (args[0] !== 'exec' || !args.includes('--json') || args.at(-1) !== '-' || schema.additionalProperties !== false) process.exit(3);
appendFileSync(${JSON.stringify(join(state, 'calls.txt'))}, (prompt.includes('plan the fix') ? 'plan ' : prompt.includes('Write the pull request') ? 'pr ' : 'fix ') + model + '\\n');
const say = (answer) => {
  console.log(JSON.stringify({ type: 'thread.started', thread_id: 't' }));
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(answer) } }));
  console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 2000, cached_input_tokens: 0, output_tokens: 100 } }));
};
if (prompt.includes('plan the fix')) say({ plan: '1. Fix the spelling.', files: ['src/greeting.js'], estimatedLines: 2 });
else {
  writeFileSync('src/greeting.js', readFileSync('src/greeting.js', 'utf8').replace('Helo', 'Hello'));
  say({ wrong: 'A typo.', changed: 'Fixed it.', tested: 'Ran the check.', notChecked: null });
}
`, { mode: 0o755 });
  const config = { stateDir: state, test: 'grep -q Hello src/greeting.js', agent: { provider: 'codex', command: fakeCodex, args: [], models: { plan: 'gpt-big', write: 'gpt-fast' }, allowedModels: ['gpt-big', 'gpt-fast'] } };
  const repo = await fixtureRepo({ 'src/greeting.js': 'export const greeting = (name) => `Helo, ${name}!`;\n', 'gridbuild.json': JSON.stringify(config) });
  writeFileSync(join(state, 'typo.md'), '# Greeting typo\n\nIt says Helo.\n');
  const r = await cli(['once', join(state, 'typo.md'), '--dry-run', '--repo', repo]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(readFileSync(join(state, 'calls.txt'), 'utf8'), 'plan gpt-big\nfix gpt-fast\npr gpt-fast\n', 'the pull request is written with the write model');
  assert.match(readFileSync(join(state, 'runs', 'file-typo', 'pr.md'), 'utf8'), /## What was wrong\n\nA typo\./);
  const status = await cli(['status', '--repo', repo]);
  assert.match(status.stdout, /gpt-big: cost not reported \(1 run, 2k tokens in, 100 out\)/);
  assert.match(status.stdout, /gpt-fast: cost not reported \(2 runs, 4k tokens in, 200 out\)/);

  writeFileSync(join(repo, 'gridbuild.json'), JSON.stringify({ ...config, agent: { ...config.agent, allowedModels: ['gpt-big'] } }));
  const refused = await cli(['once', join(state, 'typo.md'), '--dry-run', '--repo', repo]);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /Gridbuild won't start: the write model "gpt-fast" is not in "agent.allowedModels" \(gpt-big\)/);
});
