import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ExecutionGuard } from '../../packages/api-authority/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { definePlugin } from '../../packages/core/src/index.js';
import cronEnginePlugin from '../../packages/plugin-cron-engine/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import processLocalPlugin from '../../packages/plugin-process-local/src/index.js';
import subagentPlugin from '../../packages/plugin-subagent/src/index.js';
import toolSystemPlugin from '../../packages/plugin-tool-system/src/index.js';
import { type Call, errorsIn, playSteps } from '../fixtures/agent-steps.js';
import { type ReachDirs, reachDirs, removeDirs } from '../fixtures/reach-host.js';

// ════════════════════════════════════════════════════════════
// 模型在同一步里先换当前目录、先改子代理的设置，再叫别的：后面的都按换过的做，前面的按换之前的做，与一步一次一样；先等子代理、等后台
// 任务，再停它、删它、看它做出来的，等到了才停、才删、才看。真的 agent、工具服务、触及与本地存储，真的磁盘；模型是替身，守卫一律
// 放行，先叫的那次晚一会儿。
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

/** 子代理每一轮先做 what，再跑一阵 */
const slowChild = (what = () => {}) =>
  definePlugin({
    name: '@aalis/test-fixture-slow-child',
    uses: { hooks, sessionManager },
    apply: ({ hooks, sessionManager }) =>
      void hooks.use.middleware('agent:turn:before', async ({ sessionId }, next) => {
        if (sessionManager.use.getSession(sessionId)?.parentId) {
          what();
          await new Promise(resolve => setTimeout(resolve, 200));
        }
        await next();
      }),
  });
const withTypes = (_work: string, self: string) => void mkdirSync(join(self, 'subagent/types'), { recursive: true });
const child: Call = ['subagent_create', { task: '<子代理的活>', name: 'zz-child' }];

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
      [child],
      [['subagent_wait', results => ({ ids: [results[0].id] })]],
      [
        ['subagent_set_setting', results => ({ id: results[0].id, key: 'enabledToolGroups', value: 'zz-only' })],
        ['session_send', results => ({ to: results[0].id, message: '<接着做>', wait: true })],
      ],
    ],
    {
      plugins: [gatewayPlugin, cronEnginePlugin, subagentPlugin, recorder],
      seed: withTypes,
      guard: late('subagent_set_setting'),
    },
  );
  expect(errorsIn(results)).toEqual([]);
  expect(groups.at(-1)).toEqual(['zz-only']);
});

it.each(['subagent_stop', 'subagent_delete'])('等子代理做完再 %s：等到了才动它，它的活不丢', async tool => {
  const { results } = await playSteps(
    dirs,
    [
      [child],
      [
        ['subagent_wait', results => ({ ids: [results[0].id] })],
        [tool, results => ({ id: results[0].id })],
      ],
    ],
    {
      plugins: [gatewayPlugin, cronEnginePlugin, subagentPlugin, slowChild()],
      seed: withTypes,
      guard: async () => ({ ok: true }),
    },
  );
  expect(errorsIn(results)).toEqual([]);
  expect(results[1]).toMatchObject({ allCompleted: true, subagents: [{ result: '好了' }] });
});

it('等后台任务做完再停它：等到了才停，它做得完', async () => {
  const id = (results: Record<string, unknown>[]) => results[0].taskId as string;
  const { results, work } = await playSteps(
    dirs,
    [
      [['exec', { command: 'sleep 0.5; echo b > out.txt', runInBackground: true }]],
      [
        ['background_wait', results => ({ taskIds: [id(results)], waitSeconds: 10 })],
        ['background_stop', results => ({ taskId: id(results) })],
      ],
    ],
    { plugins: [processLocalPlugin, toolSystemPlugin], guard: async () => ({ ok: true }) },
  );
  expect(results[2]).toMatchObject({ status: 'completed' });
  expect(existsSync(join(work, 'out.txt'))).toBe(true);
});

it('等后台任务做完再读它写的文件、取它的输出：看到的是做完之后的', async () => {
  const id = (results: Record<string, unknown>[]) => results[0].taskId as string;
  const { results } = await playSteps(
    dirs,
    [
      [['exec', { command: 'sleep 0.5; echo 新的 > out.txt; echo 完了', runInBackground: true }]],
      [
        ['background_wait', results => ({ taskIds: [id(results)], waitSeconds: 10 })],
        ['file_read', { path: 'out.txt' }],
        ['background_output', results => ({ taskId: id(results) })],
      ],
    ],
    {
      plugins: [processLocalPlugin, toolSystemPlugin],
      seed: work => writeFileSync(join(work, 'out.txt'), '旧的'),
      guard: async () => ({ ok: true }),
    },
  );
  expect(errorsIn(results)).toEqual([]);
  expect(JSON.stringify(results[2])).toContain('新的');
  expect(results[3]).toMatchObject({ status: 'completed', output: '完了\n' });
});

it('等子代理做完再读它写的文件、看它在不在忙：看到的是做完之后的', async () => {
  const out = join(dirs.base, 'work/out.txt');
  const { results } = await playSteps(
    dirs,
    [
      [child],
      [
        ['subagent_wait', results => ({ ids: [results[0].id] })],
        ['file_read', { path: 'out.txt' }],
        ['session_list', {}],
      ],
    ],
    {
      plugins: [
        gatewayPlugin,
        cronEnginePlugin,
        subagentPlugin,
        toolSystemPlugin,
        slowChild(() => void setTimeout(() => writeFileSync(out, '新的'), 100)),
      ],
      seed: (work, self) => {
        withTypes(work, self);
        writeFileSync(join(work, 'out.txt'), '旧的');
      },
      guard: async () => ({ ok: true }),
    },
  );
  expect(errorsIn(results)).toEqual([]);
  expect(JSON.stringify(results[2])).toContain('新的');
  expect(results[3].sessions).toContainEqual(expect.objectContaining({ kind: 'subagent', state: 'idle' }));
});

it('写好文件再给子代理传话去看：它那一轮看到的是写好的', async () => {
  const seen: string[] = [];
  const plan = join(dirs.base, 'work/plan.md');
  const { results } = await playSteps(
    dirs,
    [
      [child],
      [['subagent_wait', results => ({ ids: [results[0].id] })]],
      [
        ['file_write', { path: 'plan.md', content: '新的计划' }],
        ['session_send', results => ({ to: results[0].id, message: '<照 plan.md 做>', wait: true })],
      ],
    ],
    {
      plugins: [
        gatewayPlugin,
        cronEnginePlugin,
        subagentPlugin,
        toolSystemPlugin,
        slowChild(() => seen.push(readFileSync(plan, 'utf-8'))),
      ],
      seed: (work, self) => {
        withTypes(work, self);
        writeFileSync(join(work, 'plan.md'), '旧的计划');
      },
      guard: late('file_write'),
    },
  );
  expect(errorsIn(results)).toEqual([]);
  expect(seen).toEqual(['旧的计划', '新的计划']);
});

it.each(['general', 'reviewer'])('写一份子代理类型、写好它要看的文件，再派 %s：派得出去', async type => {
  let offered = () => '';
  const watcher = definePlugin({
    name: '@aalis/test-fixture-offered',
    uses: { tools },
    apply({ tools }) {
      offered = () => JSON.stringify(tools.use.getAll());
    },
  });
  const { results } = await playSteps(
    dirs,
    [
      [
        [
          'file_write',
          {
            path: join(dirs.data, 'self/subagent/types/reviewer.md'),
            content: '---\ndescription: 审查\n---\n只做审查。',
          },
        ],
        ['file_write', { path: 'task.md', content: '看这个' }],
        ['subagent_create', { task: '<看 task.md>', type, name: 'zz-child' }],
      ],
    ],
    {
      plugins: [gatewayPlugin, cronEnginePlugin, subagentPlugin, toolSystemPlugin, watcher],
      seed: withTypes,
      // 第二个文件等监听读到新的类型、subagent_create 随之重新登记了才批
      guard: async ({ args }) => {
        if ((args as { path?: string }).path === 'task.md')
          await vi.waitFor(() => expect(offered()).toContain('- reviewer：审查'), 20_000);
        return { ok: true };
      },
    },
  );
  expect(errorsIn(results)).toEqual([]);
  expect(results.at(-1)).toMatchObject({ type });
});
