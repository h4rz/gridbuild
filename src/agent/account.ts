// Which models and which AI account the AI engineer may use: `agent.allowedModels` and
// `agent.companyAccountOnly`. `gridbuild doctor` reports these problems and `once` and `run` refuse to start.
import type { AgentProvider, Config } from '../config.ts';
import type { Exec } from '../exec.ts';

type AgentConfig = Config['agent'];

/** Problems with the configured models: empty when they are all allowed. */
export function modelProblems(agent: AgentConfig): string[] {
  if (!agent.allowedModels.length) return [];
  const allowed = agent.allowedModels.join(', ');
  const problems: string[] = [];
  for (const [phase, model] of [['plan', agent.models.plan], ['write', agent.models.write]] as const) {
    if (!model) problems.push(`no model is set for the ${phase} step, so the coding agent would pick its own. Set "agent.model" or "agent.models.${phase}" to one of: ${allowed}`);
    else if (!agent.allowedModels.includes(model)) problems.push(`the ${phase} model "${model}" is not in "agent.allowedModels" (${allowed})`);
  }
  return problems;
}

function isOpenRouter(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === 'openrouter.ai' || host.endsWith('.openrouter.ai');
  } catch {
    return true;
  }
}

/** The environment variables that make each coding agent use a company account instead of a personal login. */
const ACCOUNT_ENV = {
  claude: { keys: ['ANTHROPIC_API_KEY'], baseUrl: 'ANTHROPIC_BASE_URL' },
  codex: { keys: ['OPENAI_API_KEY', 'CODEX_API_KEY'], baseUrl: 'OPENAI_BASE_URL' },
} as const;

/**
 * With `agent.companyAccountOnly`, the AI engineer must get an API key or a company gateway, never a
 * personal subscription login or OpenRouter. A variable counts only when it is set and listed in
 * `agent.env`, since nothing else reaches the coding agent.
 */
export function accountProblems(agent: AgentConfig, env: NodeJS.ProcessEnv = process.env): string[] {
  if (!agent.companyAccountOnly) return [];
  const { keys, baseUrl } = ACCOUNT_ENV[agent.provider];
  const passed = (name: string) => !!env[name] && agent.env.includes(name);
  const url = passed(baseUrl) ? env[baseUrl]! : undefined;
  if (url && isOpenRouter(url)) return [`"agent.companyAccountOnly" is on, but ${baseUrl} points to OpenRouter. Use your company's API key or gateway.`];
  if (url || keys.some(passed)) return [];
  const listed = [...keys, baseUrl].filter((k) => env[k] && !agent.env.includes(k));
  return [
    `"agent.companyAccountOnly" is on, but the coding agent would sign in with a personal login. Set ${keys.join(' or ')} (or ${baseUrl} for a company gateway) in the environment and list it in "agent.env"` +
      (listed.length ? `; ${listed.join(', ')} ${listed.length > 1 ? 'are' : 'is'} set but not listed.` : '.'),
  ];
}

/** Everything that stops the AI engineer from starting with this config. */
export function agentProblems(agent: AgentConfig, env: NodeJS.ProcessEnv = process.env): string[] {
  return [...modelProblems(agent), ...accountProblems(agent, env)];
}

/** What the AI engineer will use, for `gridbuild doctor`. */
export function describeAgent(agent: AgentConfig): string {
  const models = agent.models.plan === agent.models.write
    ? `model ${agent.models.write ?? 'the coding agent default'}`
    : `plan with ${agent.models.plan ?? 'the default'}, write with ${agent.models.write ?? 'the default'}`;
  const account = agent.companyAccountOnly
    ? `company account only (${agent.provider === 'codex' ? 'OPENAI_API_KEY, CODEX_API_KEY or OPENAI_BASE_URL' : 'ANTHROPIC_API_KEY or ANTHROPIC_BASE_URL'})`
    : 'any account the coding agent is signed in with';
  return `${agent.provider}, ${models}; ${account}`;
}

/** Whether the coding agent is signed in on this machine. API keys and gateways don't count. */
export async function hasLogin(exec: Exec, provider: AgentProvider): Promise<boolean> {
  if (provider === 'codex') return (await exec('codex', ['login', 'status'], { timeoutMs: 15_000 })).code === 0;
  const r = await exec('claude', ['auth', 'status', '--json'], { timeoutMs: 15_000 });
  try { return r.code === 0 && JSON.parse(r.stdout).loggedIn === true; } catch { return false; }
}
