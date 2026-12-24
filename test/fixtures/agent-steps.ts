import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { agent } from '../../packages/api-agent/src/index.js';
import type { ExecutionGuard } from '../../packages/api-authority/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import type { ChatModelRequest } from '../../packages/api-llm/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import type { PluginDefinition } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import authorityPlugin from '../../packages/plugin-authority/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import reachPlugin from '../../packages/plugin-reach/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import sessionSettingsPlugin from '../../packages/plugin-session-settings/src/index.js';
import storageLocalPlugin from '../../packages/plugin-storage-local/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { hostedApp } from './app.js';
import { provideHostPaths } from './host-paths.js';
import { registerHubs } from './hubs.js';
import { registerNetwork } from './network.js';
import { OWNER_TURN, projectSession, type ReachDirs, reachDirs, removeDirs } from './reach-host.js';
import { StepModel, stepModelPlugin } from './step-llm.js';

type Args = Record<string, unknown>;
/** 模型叫的一次工具：名字与参数；参数要照前面几步的结果写的，给一个函数，收到此前各次的结果 */
export type Call = readonly [name: string, args: Args | ((results: Args[]) => Args)];

interface PlayOptions {
  plugins: readonly PluginDefinition[];
  /** 起应用之前往项目目录与数据目录的 self/ 里放东西 */
  seed?: (work: string, self: string) => void;
  /** 执行前的钩子里做的事，n 是这一轮里的第几次（从 0 数） */
  before?: (n: number) => Promise<void>;
  /** 换掉权限插件的执行守卫，如一律放行（代替 owner 点批准） */
  guard?: ExecutionGuard;
  /** 会话不在项目工作区里 */
  project?: false;
  /** 派出的子代理在它那一轮里依次叫的几次；不给时直接收尾 */
  childSteps?: readonly (readonly Call[])[];
}

/** 结果按 JSON 读；不是 JSON 的（如改设置的回执）放在 text 里 */
function parsed(text: string): Args {
  try {
    return JSON.parse(text) as Args;
  } catch {
    return { text };
  }
}

interface Played {
  /** 各次的结果，按叫的先后 */
  results: Args[];
  /** 项目目录 */
  work: string;
  /** 数据目录的 self/ */
  self: string;
  /** 每次调用模型时它收到的消息，按先后；生成标题的那次不算 */
  calls: ChatModelRequest['messages'][];
  /** 同上，派出的子代理的 */
  childCalls: ChatModelRequest['messages'][];
}

/**
 * owner 的一轮，会话在一个项目工作区里：模型依次在各步里叫 steps 里的几次，拿到结果就收尾；空的一步也收尾，之后的几步是下一轮的。真的
 * agent、工具服务、触及、权限与本地存储，真的磁盘，模型是替身；plugins 是登记工具的插件。交回时应用已停
 */
export async function playSteps(
  dirs: ReachDirs,
  steps: readonly (readonly Call[])[],
  options: PlayOptions,
): Promise<Played> {
  const { app } = hostedApp({ owners: [OWNER_TURN] });
  await registerHubs(app);
  provideHostPaths(app, dirs.data, dirs.app);
  const work = join(dirs.base, 'work');
  const self = join(dirs.data, 'self');
  mkdirSync(work);
  options.seed?.(work, self);
  const order: string[] = [];
  const byCall = new Map<string, Args>();
  const played = () => order.map(callId => byCall.get(callId) as Args);
  const own = { left: [...steps], calls: [] as Played['calls'] };
  const child = { left: [...(options.childSteps ?? [])], calls: [] as Played['calls'] };
  let step = 0;
  const model = new StepModel(({ tools: offered, messages }) => {
    // 会话标题也由它生成，那次不带工具
    if (!offered) return { content: '好了' };
    const asked = JSON.stringify(messages).includes('你是派来做一件事的子代理') ? child : own;
    asked.calls.push(messages);
    const calls = asked.left.shift();
    if (!calls?.length) return { content: '好了' };
    step++;
    return {
      content: null,
      toolCalls: calls.map(([name, args], i) => ({
        id: `call-${step}-${i}`,
        type: 'function' as const,
        function: { name, arguments: JSON.stringify(typeof args === 'function' ? args(played()) : args) },
      })),
    };
  }, 1_000_000);
  for (const plugin of [
    storageLocalPlugin,
    memoryInMemoryPlugin,
    sessionManagerPlugin,
    authorityPlugin,
    sessionSettingsPlugin,
    reachPlugin,
    toolsPlugin,
    messageArchivePlugin,
    stepModelPlugin(model),
  ])
    await app.plugins.register(plugin, {});
  await app.plugins.register(agentPlugin, { systemPrompt: 'test' });
  await registerNetwork(app);
  for (const plugin of options.plugins) await app.plugins.register(plugin, {});
  await pluginsSettled(app);
  const host = app.bind({ agent, hooks, sessionManager, tools });
  if (options.guard) host.tools.use.setExecutionGuard(options.guard);
  const sessions = host.sessionManager.use;
  const sessionId =
    options.project === false
      ? (await sessions.createSession({}, { createdFrom: 'webui' })).id
      : await projectSession(sessions, work);
  host.hooks.use.middleware('agent:tool:before', async ({ toolCallContext }, next) => {
    const n = order.push(toolCallContext.callId as string) - 1;
    await options.before?.(n);
    await next();
  });
  host.hooks.use.middleware('agent:tool:after', async ({ toolCallContext, result }, next) => {
    byCall.set(toolCallContext.callId as string, parsed(result));
    await next();
  });
  for (let turns = 1 + steps.filter(calls => calls.length === 0).length; turns > 0; turns--)
    await host.agent.use.handleMessage({ content: '做', sessionId, ...OWNER_TURN });
  await app.stop();
  return { results: played(), work, self, calls: own.calls, childCalls: child.calls };
}

/**
 * lead 那几步照旧，last 里的几次先一步一次叫，再放在同一步里叫；各起一份应用与目录，用户主目录也换成它的。交回 look 在两遍之后各自看到的，
 * 交给它的结果只有 last 那几次的
 */
export async function bothWays<T>(
  lead: readonly (readonly Call[])[],
  last: readonly Call[],
  options: () => PlayOptions,
  look: (played: Played) => T,
): Promise<{ apart: T; together: T }> {
  const play = async (steps: readonly (readonly Call[])[]) => {
    const dirs = reachDirs();
    const home = process.env.HOME;
    process.env.HOME = dirs.user;
    try {
      const { results, ...rest } = await playSteps(dirs, [...lead, ...steps], options());
      return look({ results: results.slice(lead.flat().length), ...rest });
    } finally {
      process.env.HOME = home;
      removeDirs(dirs);
    }
  };
  return { apart: await play(last.map(call => [call])), together: await play([last]) };
}

/** 各次结果里的 error */
export const errorsIn = (results: readonly Args[]) =>
  results.flatMap(({ error }) => (error === undefined ? [] : [error]));
