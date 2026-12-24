import { afterAll, describe, expect, it } from 'vitest';
import type { SessionItem } from '../../packages/api-session-protocol/src/index.js';
import * as cli from '../../packages/cli/src/fold.js';
import { duration } from '../../packages/plugin-webui-client/src/format.js';
import { setLanguage } from '../../packages/plugin-webui-client/src/language.js';
import * as webui from '../../packages/plugin-webui-client/src/workbench/fold.js';
import { type Localized, resolveSource, resolveText } from '../../packages/schema-i18n/src/index.js';

// ════════════════════════════════════════════════════════════
// 工具调用的收起规则 WebUI 与终端各有一份（plugin-webui-client 的 workbench/fold.ts，终端客户端 cli 的 fold.ts：收起是界面的取舍，
// 不进会话协议），两份必须是同一条规则：同一张用例表上，一段条目交出的行相同（收起的一组按 itemId 列出，单条按 itemId），收起那
// 一行的句子在原文与英文下逐字相同。用例表照 WebUI 时间线用例的几组写。工具行的用时与 WebUI 工具卡同一写法，同样在原文与英文下比
// ════════════════════════════════════════════════════════════

type Item = Localized<Exclude<SessionItem, { kind: 'turn' | 'plan' | 'usage' | 'queue' | 'rewind' }>>;
type ToolCall = Extract<Item, { kind: 'tool-call' }>;

const AT = 0;
const tool = (itemId: string, name: string, fields: Partial<ToolCall> = {}): ToolCall => ({
  kind: 'tool-call',
  itemId,
  turnId: 't1',
  at: AT,
  name,
  args: {},
  status: 'completed',
  ...fields,
});
const command = (itemId: string, line: string, fields: Partial<ToolCall> = {}) =>
  tool(itemId, 'exec', { display: { kind: 'command', command: line }, ...fields });
const edit = (itemId: string, path: string, fields: Partial<ToolCall> = {}) =>
  tool(itemId, 'file_edit', {
    display: {
      kind: 'file-change',
      path,
      hunks: [
        {
          lines: [
            { op: 'removed', text: 'a' },
            { op: 'added', text: 'b' },
          ],
        },
      ],
    },
    ...fields,
  });
const unknown = (itemId: string, batch: string) =>
  tool(itemId, 'zz_fetch', { batch, display: { kind: 'zz-fetch' } as unknown as ToolCall['display'] });
const reasoning = (itemId: string): Item => ({ kind: 'reasoning', itemId, turnId: 't1', at: AT, text: '想' });
const said = (itemId: string): Item => ({
  kind: 'agent-message',
  itemId,
  turnId: 't1',
  at: AT,
  text: '说',
  attachments: [],
});
const asked = (itemId: string): Item => ({
  kind: 'user-message',
  itemId,
  turnId: 't1',
  at: AT,
  text: '问',
  attachments: [],
  speaker: { platform: 'webui', userId: 'console', owner: true },
});

/** [名字, 一段的条目, 是还在跑的这一轮的最后一段, 还在跑的后台任务] */
const CASES: Array<[string, Item[], boolean, string[]]> = [
  [
    '同一批的收成一行，按展示种类计数；挨着的不同批分开收；一批只有一个的不收；思考与写给用户的正文不收',
    [
      asked('u1'),
      reasoning('r1'),
      command('c1', 'ls', { batch: 'b1' }),
      edit('c2', 'a.ts', { batch: 'b1' }),
      tool('c3', 'web_search', { batch: 'b1' }),
      command('c4', 'pwd', { batch: 'b1' }),
      command('c5', 'git status', { batch: 'b2' }),
      command('c6', 'git diff', { batch: 'b2' }),
      command('c7', 'npm test', { batch: 'b3' }),
      reasoning('r2'),
      command('c8', 'npm run lint', { batch: 'b4' }),
      said('a1'),
    ],
    false,
    [],
  ],
  [
    '同一批被别的条目隔开的分开收；没有批次的（还在生成参数、存档里没记调用 id 的）不收',
    [
      command('c1', 'a1', { batch: 'b1' }),
      command('c2', 'a2', { batch: 'b1' }),
      asked('u1'),
      command('c3', 'a3', { batch: 'b1' }),
      command('c4', 'a4', { batch: 'b1' }),
      said('m1'),
      command('n1', 'n1'),
      command('n2', 'n2'),
    ],
    false,
    [],
  ],
  [
    '只为找工具的调用（lookup）不占行，也不把一批隔开；失败的与等审批的照常显示',
    [
      tool('l1', 'search_tools', { batch: 'b1', lookup: true }),
      command('c1', 'ls', { batch: 'b2' }),
      tool('l2', 'search_tools', { batch: 'b2', lookup: true }),
      command('c2', 'pwd', { batch: 'b2' }),
      tool('l3', 'search_tools', { batch: 'b3', lookup: true, status: 'failed' }),
      tool('l4', 'search_tools', { batch: 'b4', lookup: true, approvalId: 'ap-1' }),
      tool('l5', 'search_tools', { lookup: true, status: 'generating' }),
    ],
    false,
    [],
  ],
  [
    '只有改文件的一组、只有通用调用的一组',
    [
      edit('f1', 'a.ts', { batch: 'b1' }),
      edit('f2', 'b.ts', { batch: 'b1' }),
      edit('f3', 'c.ts', { batch: 'b1' }),
      tool('g1', 'zz_a', { batch: 'b2' }),
      tool('g2', 'zz_b', { batch: 'b2' }),
    ],
    false,
    [],
  ],
  [
    '认不出的展示种类算作其他',
    [unknown('k1', 'b1'), unknown('k2', 'b2'), unknown('k3', 'b2'), command('k4', 'ls', { batch: 'b2' })],
    false,
    [],
  ],
  [
    '有待审批、失败、运行中、排队中、正在生成的不收，被停止的照收',
    [
      command('c1', 'a1', { batch: 'b1' }),
      command('c2', 'a2', { batch: 'b1', status: 'failed' }),
      command('c4', 'b1', { batch: 'b2' }),
      command('c5', 'b2', { batch: 'b2', approvalId: 'ap-1' }),
      command('c7', 'c1', { batch: 'b3' }),
      command('c8', 'c2', { batch: 'b3', status: 'aborted' }),
      command('e1', 'e1', { batch: 'b4' }),
      command('e2', 'e2', { batch: 'b4', status: 'running' }),
      command('q1', 'q1', { batch: 'b6' }),
      command('q2', 'q2', { batch: 'b6', status: 'queued' }),
      tool('g1', 'zz', { status: 'generating' }),
      command('s1', 's1', {
        batch: 'b5',
        approvalId: 'ap-2',
        settlement: { state: 'approved', source: 'answer', at: AT },
      }),
      command('s2', 's2', {
        batch: 'b5',
        status: 'denied',
        approvalId: 'ap-3',
        settlement: { state: 'denied', source: 'answer', at: AT },
      }),
    ],
    false,
    [],
  ],
  [
    '转到后台、任务还在跑的不收，任务结束的照收',
    [
      command('b1', 'b1', { batch: 'b1', taskId: 'task-1' }),
      command('b2', 'b2', { batch: 'b1' }),
      command('b4', 'b4', { batch: 'b2', taskId: 'task-2' }),
      command('b5', 'b5', { batch: 'b2' }),
    ],
    false,
    ['task-1'],
  ],
  [
    '还在跑的这一轮最后一段末尾那一批不收',
    [asked('u1'), command('d1', 'd1', { batch: 'b1' }), command('d2', 'd2', { batch: 'b1' })],
    true,
    [],
  ],
  [
    '还在跑的这一轮最后一段：末尾之前的各批照收',
    [
      command('c1', 'ls', { batch: 'b1' }),
      command('c2', 'pwd', { batch: 'b1' }),
      command('c3', 'whoami', { batch: 'b2' }),
      command('c4', 'id', { batch: 'b2' }),
      command('c5', 'date', { batch: 'b3' }),
      command('c6', 'uname', { batch: 'b3' }),
    ],
    true,
    [],
  ],
];

const idsOf = (rows: ReadonlyArray<{ item: Item } | { group: readonly Item[] }>) =>
  rows.map(row => ('group' in row ? row.group.map(item => item.itemId) : row.item.itemId));
const groupsOf = <G>(rows: ReadonlyArray<{ item: unknown } | { group: G }>) =>
  rows.flatMap(row => ('group' in row ? [row.group] : []));

/** 原文与英文：WebUI 的语言链，与终端按同一条链渲染文字对象 */
const LANGUAGES = [
  [[], resolveSource],
  [['en'], (text: Parameters<typeof resolveSource>[0]) => resolveText(text, ['en'])],
] as const;

afterAll(() => setLanguage({ chain: [], timeZone: 'UTC', packs: new Map() }));

describe('工具调用的收起规则：WebUI 与终端同一条', () => {
  it.each(CASES)('%s', (_name, items, live, running) => {
    const taskRunning = (taskId: string) => running.includes(taskId);
    const webRows = webui.rowsOf(items, live, taskRunning);
    const cliRows = cli.rowsOf(items, live, taskRunning);
    expect(idsOf(cliRows)).toEqual(idsOf(webRows));
    const webGroups = groupsOf(webRows);
    for (const [chain, render] of LANGUAGES) {
      setLanguage({ chain, timeZone: 'UTC', packs: new Map() });
      expect(groupsOf(cliRows).map(calls => render(cli.groupSummary(calls)))).toEqual(
        webGroups.map(calls => webui.groupSummary(calls).summary),
      );
    }
  });

  it('工具行的用时与 WebUI 同一写法：十分之一秒的舍入、一分钟起写分与秒', () => {
    const durations = [0, 49, 50, 149, 150, 250, 350, 949, 950, 999, 1_050, 59_949, 59_950, 60_000, 65_400, 3_599_500];
    for (const [chain, render] of LANGUAGES) {
      setLanguage({ chain, timeZone: 'UTC', packs: new Map() });
      const language = cli.languageOf(render);
      const written = durations.map(ms => {
        const status = cli.toolLine(tool('d1', 'zz', { durationMs: ms }), () => false, language).status;
        return status && render(status.text);
      });
      expect(written).toEqual(durations.map(duration));
    }
  });
});
