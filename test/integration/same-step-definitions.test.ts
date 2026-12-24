import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { ExecutionGuard } from '../../packages/api-authority/src/index.js';
import cronEnginePlugin from '../../packages/plugin-cron-engine/src/index.js';
import customToolsPlugin from '../../packages/plugin-custom-tools/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import processLocalPlugin from '../../packages/plugin-process-local/src/index.js';
import subagentPlugin from '../../packages/plugin-subagent/src/index.js';
import { type Call, errorsIn, playSteps } from '../fixtures/agent-steps.js';
import { type ReachDirs, reachDirs, removeDirs } from '../fixtures/reach-host.js';

// ════════════════════════════════════════════════════════════
// 模型在同一步里叫的几次改用户工具、改工作流定义，留下的文件与一步一次一样：后一次看得到前一次的结果。真的 agent、工具服务、触及与
// 本地存储，真的磁盘；模型是替身，守卫一律放行，代替 owner 逐张点批准。
// ════════════════════════════════════════════════════════════

let dirs: ReachDirs;
let savedHome: string | undefined;
const fresh = () => {
  dirs = reachDirs();
  process.env.HOME = dirs.user;
};
beforeEach(() => {
  savedHome = process.env.HOME;
  fresh();
});
afterEach(() => {
  process.env.HOME = savedHome;
  removeDirs(dirs);
});

const PROJECT_TOOLS = 'work/.aalis/tools';
const GLOBAL_TOOLS = 'data/self/custom-tools';
const WORKFLOWS = 'data/self/subagent/workflows';

const toolYaml = (name: string, command: string) => `name: ${name}\ndescription: 原来的\ncommand: ${command}\n`;
const flow = (id: string, node: string) =>
  `id: ${id}\ntrigger: { type: manual }\nnodes:\n  - { id: ${node}, type: wait, seconds: 0 }\n`;
const create = (name: string, command = 'echo new'): Call => [
  'custom_tool_create',
  { name, description: '新的', command },
];

/** 起应用之前放好 seed 里的文件，跑一轮；交回各次的结果与三个目录里剩下的文件 */
async function play(
  steps: readonly (readonly Call[])[],
  seed: Record<string, string> = {},
  guard: ExecutionGuard = async () => ({ ok: true }),
) {
  const put = (work: string, self: string) => {
    for (const [file, text] of Object.entries(seed)) {
      const path = file.replace(/^work/, work).replace(/^data\/self/, self);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    }
  };
  const { results, work, self } = await playSteps(dirs, steps, {
    plugins: [processLocalPlugin, gatewayPlugin, cronEnginePlugin, customToolsPlugin, subagentPlugin],
    seed: put,
    guard,
  });
  const files = Object.fromEntries(
    [PROJECT_TOOLS, GLOBAL_TOOLS, WORKFLOWS].flatMap(dir => {
      const root = dir.replace(/^work/, work).replace(/^data\/self/, self);
      if (!existsSync(root)) return [];
      return readdirSync(root, { recursive: true, withFileTypes: true })
        .filter(entry => entry.isFile())
        .map(entry => {
          const path = join(entry.parentPath, entry.name);
          return [dir + path.slice(root.length), readFileSync(path, 'utf-8')];
        });
    }),
  );
  return { results, files };
}

it.each<[string, readonly Call[], Record<string, string>?]>([
  [
    '删掉用户工具再按同名新建',
    [['custom_tool_delete', { name: 'zz_a' }], create('zz_a')],
    { [`${PROJECT_TOOLS}/zz_a/tool.yaml`]: toolYaml('zz_a', 'echo old') },
  ],
  [
    '新建用户工具再补一个文件',
    [
      create('zz_a', 'sh "$TOOL_DIR/run.sh"'),
      ['custom_tool_update', { name: 'zz_a', files: [{ relPath: 'run.sh', content: 'echo hi' }] }],
    ],
  ],
  ['新建用户工具再删掉', [create('zz_a'), ['custom_tool_delete', { name: 'zz_a' }]]],
  ['新建用户工具再提升到全局', [create('zz_a'), ['custom_tool_promote', { name: 'zz_a' }]]],
  [
    '定义工作流再删掉',
    [
      ['workflow_define', { yaml: flow('zz-w', 'n') }],
      ['workflow_remove', { id: 'zz-w' }],
    ],
  ],
  [
    '删掉工作流再按同一个 id 定义',
    [
      ['workflow_remove', { id: 'zz-w' }],
      ['workflow_define', { yaml: flow('zz-w', 'new') }],
    ],
    { [`${WORKFLOWS}/zz-w.yaml`]: flow('zz-w', 'old') },
  ],
  [
    '删掉文件名与 id 不同的工作流，再按这个 id 定义',
    [
      ['workflow_remove', { id: 'zz-w' }],
      ['workflow_define', { yaml: flow('zz-w', 'new') }],
    ],
    { [`${WORKFLOWS}/other.yaml`]: flow('zz-w', 'old') },
  ],
])('%s：同一步里叫与一步一次一样', async (_what, calls, seed) => {
  const apart = await play(
    calls.map(call => [call]),
    seed,
  );
  expect(errorsIn(apart.results)).toEqual([]);
  removeDirs(dirs);
  fresh();
  const together = await play([calls], seed);
  expect(errorsIn(together.results)).toEqual([]);
  expect(together.files).toEqual(apart.files);
});

it('覆盖工作流再运行：跑的是新定义的那份', async () => {
  const { results } = await play(
    [
      [
        ['workflow_define', { yaml: flow('zz-w', 'new') }],
        ['workflow_run', { id: 'zz-w' }],
      ],
    ],
    { [`${WORKFLOWS}/zz-w.yaml`]: flow('zz-w', 'old') },
  );
  expect(results.at(-1)).toMatchObject({ ok: true, nodes: [{ id: 'new' }] });
});

it.each<[string, Call, Call, string]>([
  [
    '用户工具',
    create('zz_a'),
    ['custom_tool_update', { name: 'zz_a', description: '再改' }],
    '工具已不在：删掉了、挪走了，或没建成，请重新查看',
  ],
  ['工作流', ['workflow_define', { yaml: flow('zz-w', 'n') }], ['workflow_remove', { id: 'zz-w' }], '工作流不存在'],
])('新建%s没批：接着改它、删它的写明它不在，什么都不写', async (_what, first, second, error) => {
  const { results, files } = await play([[first, second]], {}, async ({ name }) =>
    name === first[0] ? { ok: false, reason: '没批' } : { ok: true },
  );
  expect(errorsIn(results)).toEqual(['没批', error]);
  expect(files).toEqual({});
});
