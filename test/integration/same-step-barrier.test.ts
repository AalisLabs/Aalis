import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { ExecutionGuard } from '../../packages/api-authority/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { definePlugin } from '../../packages/core/src/index.js';
import cronEnginePlugin from '../../packages/plugin-cron-engine/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import subagentPlugin from '../../packages/plugin-subagent/src/index.js';
import toolSystemPlugin from '../../packages/plugin-tool-system/src/index.js';
import { errorsIn, playSteps } from '../fixtures/agent-steps.js';
import { type ReachDirs, reachDirs, removeDirs } from '../fixtures/reach-host.js';

// ════════════════════════════════════════════════════════════
// 模型在同一步里先换当前目录、先改子代理的设置，再叫别的：后面的都按换过的做，前面的按换之前的做，与一步一次一样；先等子代理再删它
// 的，等到了才删。真的 agent、工具服务、触及与本地存储，真的磁盘；模型是替身，守卫一律放行，先叫的那次晚一会儿。
// ════════════════════════════════════════════════════════════

let dirs: ReachDirs;
beforeEach(() => {
  dirs = reachDirs();
});
afterEach(() => removeDirs(dirs));

const late =
  (tool: string): ExecutionGuard =>
  async ({ name }) => {
    if (name === tool) await new Promise(resolve => setTimeout(resolve, 100));
    return { ok: true };
  };

it.each([
  'cd',
  'file_mkdir',
])('换了目录再写文件：写在新目录里，不盖掉旧目录里同名的；换之前叫的按旧目录做（%s 批得晚）', async tool => {
  const { results, work } = await playSteps(
    dirs,
    [
      [
        ['file_mkdir', { path: 'sub' }],
        ['cd', { target: 'sub' }],
        ['file_write', { path: 'a.txt', content: '新的' }],
        ['cd', { target: '..' }],
        ['file_write', { path: 'b.txt', content: '回来写的' }],
      ],
    ],
    { plugins: [toolSystemPlugin], seed: at => writeFileSync(join(at, 'a.txt'), '原来的'), guard: late(tool) },
  );
  expect(errorsIn(results)).toEqual([]);
  const read = (path: string) => readFileSync(join(work, path), 'utf-8');
  expect([read('a.txt'), read('sub/a.txt'), read('b.txt')]).toEqual(['原来的', '新的', '回来写的']);
});

it('改了子代理的设置再给它传话：它那一轮按改过的跑', async () => {
  const groups: unknown[] = [];
  /** 记下各轮开始时这个会话选的工具分组 */
  const recorder = definePlugin({
    name: '@aalis/test-fixture-turn-recorder',
    uses: { hooks, tools },
    apply: ({ hooks, tools }) =>
      void hooks.use.middleware('agent:turn:before', async ({ sessionId }, next) => {
        groups.push(tools.use.selectionOf(sessionId).groups);
        await next();
      }),
  });
  const { results } = await playSteps(
    dirs,
    [
      [['subagent_create', { task: '<子代理的活>', name: 'zz-child' }]],
      [['subagent_wait', results => ({ ids: [results[0].id] })]],
      [
        ['subagent_set_setting', results => ({ id: results[0].id, key: 'enabledToolGroups', value: 'zz-only' })],
        ['session_send', results => ({ to: results[0].id, message: '<接着做>', wait: true })],
      ],
    ],
    {
      plugins: [gatewayPlugin, cronEnginePlugin, subagentPlugin, recorder],
      seed: (_work, self) => mkdirSync(join(self, 'subagent/types'), { recursive: true }),
      guard: late('subagent_set_setting'),
    },
  );
  expect(errorsIn(results)).toEqual([]);
  expect(groups.at(-1)).toEqual(['zz-only']);
});

it('等子代理做完再删它：等到了才删，它的活不丢', async () => {
  /** 子代理那一轮要跑一阵 */
  const slow = definePlugin({
    name: '@aalis/test-fixture-slow-child',
    uses: { hooks, sessionManager },
    apply: ({ hooks, sessionManager }) =>
      void hooks.use.middleware('agent:turn:before', async ({ sessionId }, next) => {
        if (sessionManager.use.getSession(sessionId)?.parentId) await new Promise(resolve => setTimeout(resolve, 200));
        await next();
      }),
  });
  const { results } = await playSteps(
    dirs,
    [
      [['subagent_create', { task: '<子代理的活>', name: 'zz-child' }]],
      [
        ['subagent_wait', results => ({ ids: [results[0].id] })],
        ['subagent_delete', results => ({ id: results[0].id })],
      ],
    ],
    {
      plugins: [gatewayPlugin, cronEnginePlugin, subagentPlugin, slow],
      seed: (_work, self) => mkdirSync(join(self, 'subagent/types'), { recursive: true }),
      guard: async () => ({ ok: true }),
    },
  );
  expect(errorsIn(results)).toEqual([]);
  expect(JSON.stringify(results[1])).toContain('好了');
});
