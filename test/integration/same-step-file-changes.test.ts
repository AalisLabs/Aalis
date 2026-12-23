import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { agent } from '../../packages/api-agent/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import authorityPlugin from '../../packages/plugin-authority/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import reachPlugin from '../../packages/plugin-reach/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import sessionSettingsPlugin from '../../packages/plugin-session-settings/src/index.js';
import storageLocalPlugin from '../../packages/plugin-storage-local/src/index.js';
import toolSystemPlugin from '../../packages/plugin-tool-system/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { hostedApp } from '../fixtures/app.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { registerHubs } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { OWNER_TURN, projectSession, type ReachDirs, reachDirs, removeDirs } from '../fixtures/reach-host.js';
import { StepModel, stepModelPlugin } from '../fixtures/step-llm.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 模型在同一步里叫的几次文件改动，效果与一次一次叫一样：先写后追加的两段都在，几次追加按叫的先后，先写后编辑的编辑得到。真的
// agent、工具服务、文件工具、触及与本地存储，真的磁盘；模型是替身。
// ════════════════════════════════════════════════════════════

let dirs: ReachDirs;
let savedHome: string | undefined;
beforeEach(() => {
  dirs = reachDirs();
  savedHome = process.env.HOME;
  process.env.HOME = dirs.user;
});
afterEach(() => {
  process.env.HOME = savedHome;
  removeDirs(dirs);
});

type Call = readonly [name: string, args: Record<string, string>];

/** owner 的一轮：模型第一步叫 calls 这几次，拿到结果就收尾。交回各次的结果（有 error 的取它）与读工作目录里文件的办法 */
async function step(calls: readonly Call[], slowFirst = false) {
  const { app } = hostedApp({ owners: [OWNER_TURN] });
  await registerHubs(app);
  provideHostPaths(app, dirs.data, dirs.app);
  const model = new StepModel(
    // 会话标题也由它生成，那次不带工具
    ({ tools, messages }) =>
      tools && !messages.some(message => message.role === 'tool')
        ? {
            content: null,
            toolCalls: calls.map(([name, args], i) => ({
              id: `call-${i}`,
              type: 'function',
              function: { name, arguments: JSON.stringify(args) },
            })),
          }
        : { content: '好了' },
    1_000_000,
  );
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
  await app.plugins.register(toolSystemPlugin, {});
  await pluginsSettled(app);
  const host = app.bind({ agent, hooks, sessionManager });
  const work = join(dirs.base, 'work');
  mkdirSync(work);
  const sessionId = await projectSession(host.sessionManager.use, work);
  const results: string[] = [];
  let first = true;
  host.hooks.use.middleware('agent:tool:before', async (_data, next) => {
    const slow = slowFirst && first;
    first = false;
    if (slow) await new Promise(resolve => setTimeout(resolve, 50));
    await next();
  });
  host.hooks.use.middleware('agent:tool:after', async (data, next) => {
    const { error } = JSON.parse(data.result) as { error?: string };
    if (error) results.push(error);
    await next();
  });
  await host.agent.use.handleMessage({ content: '写', sessionId, ...OWNER_TURN });
  await app.stop();
  return { errors: results, read: (path: string) => readFileSync(join(work, path), 'utf-8') };
}

const ROUNDS = Array.from({ length: 60 }, (_, i) => i);
const LONG = 'X'.repeat(5000);

it('先写后追加：两段都在', async () => {
  const { errors, read } = await step(
    ROUNDS.flatMap(i => [
      ['file_write', { path: `a${i}`, content: LONG }],
      ['file_append', { path: `a${i}`, content: '尾' }],
    ]),
  );
  expect(errors).toEqual([]);
  expect(ROUNDS.filter(i => read(`a${i}`) !== `${LONG}尾`)).toEqual([]);
});

it('连着追加三次：按叫的先后', async () => {
  const { errors, read } = await step(
    ROUNDS.flatMap(i => ['1', '2', '3'].map(content => ['file_append', { path: `b${i}`, content }] as const)),
  );
  expect(errors).toEqual([]);
  expect(ROUNDS.filter(i => read(`b${i}`) !== '123')).toEqual([]);
});

it('先写后编辑、再改名：编辑得到，改名带着编辑后的内容', async () => {
  const { errors, read } = await step(
    ROUNDS.flatMap(i => [
      ['file_mkdir', { path: `d${i}` }],
      ['file_write', { path: `d${i}/c`, content: '原文' }],
      ['file_edit', { path: `d${i}/c`, oldText: '原文', newText: '改过' }],
      ['file_move', { from: `d${i}`, to: `e${i}` }],
    ]),
  );
  expect(errors).toEqual([]);
  expect(ROUNDS.filter(i => read(`e${i}/c`) !== '改过')).toEqual([]);
});

it('执行前的钩子让先叫的后到：仍按叫的先后', async () => {
  const { errors, read } = await step(
    [
      ['file_write', { path: 'f', content: '头' }],
      ['file_append', { path: 'f', content: '尾' }],
    ],
    true,
  );
  expect(errors).toEqual([]);
  expect(read('f')).toBe('头尾');
});
