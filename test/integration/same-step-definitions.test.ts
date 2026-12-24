import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { ExecutionGuard } from '../../packages/api-authority/src/index.js';
import cronEnginePlugin from '../../packages/plugin-cron-engine/src/index.js';
import customSkillsPlugin from '../../packages/plugin-custom-skills/src/index.js';
import customToolsPlugin from '../../packages/plugin-custom-tools/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import processLocalPlugin from '../../packages/plugin-process-local/src/index.js';
import schedulerPlugin from '../../packages/plugin-scheduler/src/index.js';
import skillsPlugin from '../../packages/plugin-skills/src/index.js';
import subagentPlugin from '../../packages/plugin-subagent/src/index.js';
import toolSystemPlugin from '../../packages/plugin-tool-system/src/index.js';
import { bothWays, type Call, errorsIn, playSteps } from '../fixtures/agent-steps.js';
import { type ReachDirs, reachDirs, removeDirs } from '../fixtures/reach-host.js';

// ════════════════════════════════════════════════════════════
// 模型在同一步里叫的几次改用户工具、改技能、改工作流定义、删了再建定时任务，留下的与一步一次一样：后一次看得到前一次的结果，先用它
// 再改它、删它的，用的那次做得完。真的 agent、工具服务、触及与本地存储，真的磁盘；模型是替身，守卫一律放行，代替 owner 逐张点批准。
// ════════════════════════════════════════════════════════════

let dirs: ReachDirs;
let savedHome: string | undefined;
beforeEach(() => {
  savedHome = process.env.HOME;
  dirs = reachDirs();
  process.env.HOME = dirs.user;
});
afterEach(() => {
  process.env.HOME = savedHome;
  removeDirs(dirs);
});

const PROJECT_TOOLS = 'work/.aalis/tools';
const GLOBAL_TOOLS = 'data/self/custom-tools';
const PROJECT_SKILLS = 'work/.aalis/skills';
const GLOBAL_SKILLS = 'data/self/custom-skills';
const WORKFLOWS = 'data/self/subagent/workflows';

const toolYaml = (name: string, command: string) => `name: ${name}\ndescription: 原来的\ncommand: ${command}\n`;
const flow = (id: string, node: string) =>
  `id: ${id}\ntrigger: { type: manual }\nnodes:\n  - { id: ${node}, type: wait, seconds: 0 }\n`;
const create = (name: string, command = 'echo new'): Call => [
  'custom_tool_create',
  { name, description: '新的', command },
];

const promote: Call = ['custom_tool_promote', { name: 'zz_a' }];
const createJob = (interval: number): Call => ['scheduler_create_job', { name: 'zz-job', interval, content: '<提醒>' }];
const onJob = (action: 'remove' | 'pause' | 'resume'): Call => [`scheduler_${action}_job`, { name: 'zz-job' }];

type Files = Record<string, string>;
/** 起应用之前放好的文件：路径从 work（项目目录）或 data/self 写起 */
const seeded = (files: Files) => (work: string, self: string) => {
  for (const [file, text] of Object.entries(files)) {
    const path = file.replace(/^work/, work).replace(/^data\/self/, self);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
};
const PLUGINS = [
  processLocalPlugin,
  gatewayPlugin,
  cronEnginePlugin,
  toolSystemPlugin,
  customToolsPlugin,
  skillsPlugin,
  customSkillsPlugin,
  subagentPlugin,
  schedulerPlugin,
];

/** 几个目录里剩下的文件 */
const filesIn = ({ work, self }: { work: string; self: string }): Files =>
  Object.fromEntries(
    [PROJECT_TOOLS, GLOBAL_TOOLS, PROJECT_SKILLS, GLOBAL_SKILLS, WORKFLOWS].flatMap(dir => {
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

/** 起应用之前放好 seed 里的文件，跑一轮；交回各次的结果与几个目录里剩下的文件 */
async function play(
  steps: readonly (readonly Call[])[],
  seed: Files = {},
  { guard = async () => ({ ok: true }), project }: { guard?: ExecutionGuard; project?: false } = {},
) {
  const played = await playSteps(dirs, steps, { plugins: PLUGINS, seed: seeded(seed), guard, project });
  return { results: played.results, files: filesIn(played) };
}

it.each<[string, readonly Call[], Files?]>([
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
  ['新建用户工具再提升到全局', [create('zz_a'), promote]],
  [
    '删掉全局的用户工具、在项目里同名新建、再提升到全局',
    [['custom_tool_delete', { name: 'zz_a' }], create('zz_a'), promote],
    { [`${GLOBAL_TOOLS}/zz_a/tool.yaml`]: toolYaml('zz_a', 'echo old') },
  ],
  [
    '新建别的工具，再提升文件夹名与工具名不同的',
    [create('zz_b'), promote],
    { [`${PROJECT_TOOLS}/other/tool.yaml`]: toolYaml('zz_a', 'echo old') },
  ],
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
  [
    '删掉全局的用户工具、在项目里同名新建、再改它',
    [
      ['custom_tool_delete', { name: 'zz_a' }],
      create('zz_a'),
      ['custom_tool_update', { name: 'zz_a', groups: ['zz'] }],
    ],
    { [`${GLOBAL_TOOLS}/zz_a/tool.yaml`]: toolYaml('zz_a', 'echo old') },
  ],
  [
    '改用户工具、换目录、再用它',
    [
      ['custom_tool_update', { name: 'zz_a', command: 'echo new' }],
      ['cd', { target: '.aalis' }],
      ['zz_a', {}],
    ],
    { [`${PROJECT_TOOLS}/zz_a/tool.yaml`]: toolYaml('zz_a', 'echo old') },
  ],
  ['新建用户工具再用它', [create('zz_a'), ['zz_a', {}]]],
])('%s：同一步里叫与一步一次一样', async (_what, calls, seed = {}) => {
  const { apart, together } = await bothWays(
    [],
    calls,
    () => ({ plugins: PLUGINS, seed: seeded(seed), guard: async () => ({ ok: true }) }),
    played => ({ errors: errorsIn(played.results), stdout: played.results.at(-1)?.stdout, files: filesIn(played) }),
  );
  expect(apart.errors).toEqual([]);
  expect(together).toEqual(apart);
});

it.each<[string, Call, string]>([
  ['删掉它', ['custom_tool_delete', { name: 'zz_a' }], PROJECT_TOOLS],
  ['改它的说明', ['custom_tool_update', { name: 'zz_a', description: '改过的' }], PROJECT_TOOLS],
  ['提升到全局', promote, PROJECT_TOOLS],
])('用一次用户工具，再%s：先叫的那次做得完', async (_what, second, level) => {
  const { results } = await play(
    [[['zz_a', {}], second]],
    { [`${level}/zz_a/tool.yaml`]: toolYaml('zz_a', 'sleep 0.5; echo done') },
    {
      // 命令起来之后才批后一次
      guard: async ({ name }) => {
        if (name === second[0]) await new Promise(resolve => setTimeout(resolve, 200));
        return { ok: true };
      },
    },
  );
  expect(errorsIn(results)).toEqual([]);
  expect(results[0]).toMatchObject({ stdout: 'done\n' });
});

it('同一个技能连着提升两次：后一次回已有同名的，与一步一次一样', async () => {
  const twice: Call = ['skill_promote', { name: 'zz-p' }];
  const { apart, together } = await bothWays(
    [],
    [twice, twice],
    () => ({
      plugins: PLUGINS,
      seed: seeded({ [`${PROJECT_SKILLS}/zz-p/SKILL.md`]: '---\nname: zz-p\ndescription: 原来的\n---\n' }),
      guard: async () => ({ ok: true }),
    }),
    played => ({
      errors: errorsIn(played.results).map(error => String(error).replace(played.self, '<self>')),
      files: filesIn(played),
    }),
  );
  expect(apart.errors).toEqual([expect.stringContaining('已有同名的技能 zz-p')]);
  expect(together).toEqual(apart);
});

it('手写的定义文件里 id 不合新文件名的写法，删掉它再按这个 id 定义：报 id 的写法，不写文件', async () => {
  const { results, files } = await play(
    [
      [
        ['workflow_remove', { id: 'zz w' }],
        ['workflow_define', { yaml: flow('zz w', 'new') }],
      ],
    ],
    { [`${WORKFLOWS}/old.yaml`]: flow('zz w', 'old') },
  );
  expect(errorsIn(results)).toEqual(['工作流 id 只能用字母、数字、下划线与连字符（它是定义文件的文件名）：zz w']);
  expect(files).toEqual({});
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
  ['用户工具', create('zz_a'), ['custom_tool_update', { name: 'zz_a', description: '再改' }], '工具不存在'],
  ['工作流', ['workflow_define', { yaml: flow('zz-w', 'n') }], ['workflow_remove', { id: 'zz-w' }], '工作流不存在'],
  ['定时任务', createJob(3600), onJob('remove'), '任务不存在'],
])('新建%s没批：接着改它、删它的写明它不在，什么都不写', async (_what, first, second, error) => {
  const { results, files } = await play(
    [[first, second]],
    {},
    {
      guard: async ({ name }) => (name === first[0] ? { ok: false, reason: '没批' } : { ok: true }),
    },
  );
  expect(errorsIn(results)).toEqual(['没批', error]);
  expect(files).toEqual({});
});

it.each<[string, readonly Call[], Files]>([
  ['连着提升两次', [promote, promote], { [`${PROJECT_TOOLS}/zz_a/tool.yaml`]: toolYaml('zz_a', 'echo old') }],
  [
    '新建别的工具，再提升一个全局的',
    [create('zz_b'), promote],
    { [`${GLOBAL_TOOLS}/zz_a/tool.yaml`]: toolYaml('zz_a', 'echo old') },
  ],
])('%s：没得提升的那次回工具已经在全局，与一步一次一样', async (_what, calls, seed) => {
  const { results, files } = await play([calls], seed);
  expect(errorsIn(results)).toEqual(['工具 zz_a 已经在全局']);
  expect(files).toHaveProperty([`${GLOBAL_TOOLS}/zz_a/tool.yaml`]);
});

it.each<[string, Call, boolean, Files, string]>([
  ['新建没批', create('zz_a'), false, {}, '工具不存在'],
  ['新建成了', create('zz_a'), true, {}, '工具 zz_a 已经在全局'],
  [
    '删掉它',
    ['custom_tool_delete', { name: 'zz_a' }],
    true,
    { [`${GLOBAL_TOOLS}/zz_a/tool.yaml`]: toolYaml('zz_a', 'echo old') },
    '工具不存在',
  ],
])('不在项目里的会话，%s，接着提升它：轮到时它在不在就怎么回，提升不出卡', async (_what, first, ok, seed, error) => {
  const asks: Record<string, number> = {};
  const { results } = await play([[first, promote]], seed, {
    project: false,
    guard: async ({ name, judgments = [] }) => {
      asks[name] = judgments.filter(judgment => judgment.ok && judgment.ask !== undefined).length;
      return ok || name !== first[0] ? { ok: true } : { ok: false, reason: '没批' };
    },
  });
  expect(results.at(-1)).toEqual({ error });
  expect(asks).toEqual({ [first[0]]: 1 });
});

it.each<[string, readonly (readonly Call[])[], object[]]>([
  [
    '删掉再按同名新建',
    [[createJob(3600)], [onJob('remove'), createJob(7200)]],
    [{ schedule: '每 7200s', paused: false }],
  ],
  ['新建再暂停', [[createJob(3600), onJob('pause')]], [{ schedule: '每 3600s', paused: true }]],
  ['暂停再恢复', [[createJob(3600)], [onJob('pause'), onJob('resume')]], [{ schedule: '每 3600s', paused: false }]],
  ['新建再删掉', [[createJob(3600), onJob('remove')]], []],
  [
    '删掉、按同名新建、再暂停',
    [[createJob(3600)], [onJob('remove'), createJob(7200), onJob('pause')]],
    [{ schedule: '每 7200s', paused: true }],
  ],
])('定时任务，%s：前一次等着批时后一次也等，留下的与一步一次一样', async (_what, steps, left) => {
  let later = steps.flat().length;
  const { results } = await playSteps(dirs, [...steps, [['scheduler_list_jobs', {}]]], {
    plugins: [gatewayPlugin, cronEnginePlugin, schedulerPlugin],
    // 最后一步里除了最后一次，都晚一会儿才批
    guard: async () => {
      const left = --later;
      if (left > 0 && left < steps.at(-1)!.length) await new Promise(resolve => setTimeout(resolve, 50));
      return { ok: true };
    },
  });
  expect(errorsIn(results)).toEqual([]);
  expect(results.at(-1)).toMatchObject({ total: left.length, jobs: left });
});
