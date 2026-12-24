import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import cronEnginePlugin from '../../packages/plugin-cron-engine/src/index.js';
import customSkillsPlugin from '../../packages/plugin-custom-skills/src/index.js';
import customToolsPlugin from '../../packages/plugin-custom-tools/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import processLocalPlugin from '../../packages/plugin-process-local/src/index.js';
import skillsPlugin from '../../packages/plugin-skills/src/index.js';
import subagentPlugin from '../../packages/plugin-subagent/src/index.js';
import toolSystemPlugin from '../../packages/plugin-tool-system/src/index.js';
import { type Call, errorsIn, playSteps } from '../fixtures/agent-steps.js';
import { type ReachDirs, reachDirs, removeDirs } from '../fixtures/reach-host.js';

// ════════════════════════════════════════════════════════════
// 不看状态就知道写错的参数在请人批准之前就回错：批了也做不成的调用不出卡。同一步里前面还有没做完的时一样。真的 agent、工具服务、触及与
// 本地存储，真的磁盘；模型是替身，守卫记下问到的工具、一律放行。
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

const flow = (fields: string, node = '{ id: a, type: wait, seconds: 0 }'): Call => [
  'workflow_define',
  { yaml: `${fields}\nnodes: [${node}]\n` },
];
const MANUAL = 'trigger: { type: manual }';

const WRONG: [string, Call, string][] = [
  [
    '工作流的依赖写了不存在的节点',
    flow(`id: zz-w\n${MANUAL}`, '{ id: a, type: wait, seconds: 0, deps: [none] }'),
    '节点「a」引用未知 dep「none」',
  ],
  [
    '工作流的 cron 写错',
    flow('id: zz-w\ntrigger: { type: cron, expr: bad }'),
    '非法 cron 表达式（需 5 字段或别名）：bad',
  ],
  [
    '工作流的 id 带空格',
    flow(`id: zz w\n${MANUAL}`),
    '工作流 id 只能用字母、数字、下划线与连字符（它是定义文件的文件名）：zz w',
  ],
  [
    '工作流的 id 是一份读不成的定义文件的',
    flow(`id: zz-broken\n${MANUAL}`),
    '工作流 id zz-broken 已被无效的定义文件 workflows/zz-broken.yaml 占用，请先修好或删除该文件',
  ],
  [
    '用户工具的参数表写错',
    ['custom_tool_update', { name: 'zz_a', parameters: { type: 'array' } }],
    'parameters 要写成 type: object、带 properties 对象的 JSON Schema',
  ],
  ['用户工具的说明改成空白', ['custom_tool_update', { name: 'zz_a', description: ' ' }], 'description 要是非空字符串'],
  ['技能的说明改成空白', ['skill_update', { name: 'zz-s', description: ' ' }], 'name 和 description 必须是非空文字'],
  [
    '技能的说明在 frontmatter 里不是文字',
    ['skill_update', { name: 'zz-s', frontmatter: { description: 7 } }],
    'name 和 description 必须是非空文字',
  ],
  [
    '技能的正文超过大小上限',
    ['skill_create', { name: 'zz-new', description: '新的', body: 'x'.repeat(200_001) }],
    '正文 超出大小上限 200001B > 200000B',
  ],
  ['读环境变量什么都没写', ['env_get', { names: [] }], '请提供 names 或 pattern 参数'],
  [
    '搜文件的正则写错',
    ['file_search', { path: '/', pattern: '(', isRegex: true }],
    'Invalid regular expression: /(/i: Unterminated group',
  ],
  [
    '下载的网址没写协议',
    ['http_download', { url: 'example.com/a.zip', savePath: 'a.zip' }],
    'url 要是完整的 http 或 https 网址',
  ],
];

describe.each<[string, readonly Call[]]>([
  ['单独叫', []],
  ['同一步里前面还有没做完的', [['file_write', { path: 'a.txt', content: 'a' }]]],
])('%s', (_which, before) => {
  it.each(WRONG)('%s：回错，不请人批准', async (_what, call, error) => {
    const asked: string[] = [];
    const { results } = await playSteps(dirs, [[...before, call]], {
      plugins: [
        processLocalPlugin,
        gatewayPlugin,
        cronEnginePlugin,
        toolSystemPlugin,
        skillsPlugin,
        customSkillsPlugin,
        customToolsPlugin,
        subagentPlugin,
      ],
      seed: (work, self) => {
        const put = (path: string, text: string) => {
          mkdirSync(dirname(path), { recursive: true });
          writeFileSync(path, text);
        };
        put(join(work, '.aalis/tools/zz_a/tool.yaml'), 'name: zz_a\ndescription: 原来的\ncommand: echo\n');
        put(join(work, '.aalis/skills/zz-s/SKILL.md'), '---\nname: zz-s\ndescription: 原来的\n---\n');
        put(join(self, 'subagent/workflows/zz-broken.yaml'), 'nodes: 3\n');
      },
      guard: async ({ name }) => {
        asked.push(name);
        return { ok: true };
      },
    });
    expect(errorsIn(results)).toEqual([error]);
    expect(asked).toEqual(before.map(([name]) => name));
  });
});
