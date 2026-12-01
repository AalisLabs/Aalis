import { afterEach, describe, expect, it } from 'vitest';
import { takeFrom } from '../../packages/api-session-manager/src/index.js';
import type { SessionSettingsLayer } from '../../packages/api-session-settings/src/index.js';
import type { App } from '../../packages/core/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { storedRoom } from '../fixtures/rooms.js';
import { ONEBOT_TYPES, startSettings } from '../fixtures/session-settings.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 取别的会话的东西一条规则（会话管理的 canTake），只按范围判，不看是谁要取：同一会话、同一棵会话树放行；任一边的根会话判不出
// （不在会话表里、按 id 兜底建档的空记录、只记了出生平台的旧记录）拒绝；再按当前会话的范围（本会话、同平台、全部）。范围是
// 会话管理的按会话字段，按当前会话取生效值。owner 的面（WebUI、终端、项目会话）的平台取创建来源。
// ════════════════════════════════════════════════════════════

const SM = '@aalis/plugin-session-manager';
const G1 = 'onebot:10000:group:20001';
const G2 = 'onebot:10000:group:20002';
/** 群成员 B 与她的私聊 */
const PB = 'onebot:10000:private:30002';
/** owner 在 onebot 上与她的私聊 */
const PO = 'onebot:10000:private:39999';
/** 另一个机器人账号下的群 */
const G3 = 'onebot:10001:group:20003';
/** 另一个平台的群 */
const X1 = 'chat2:group:40001';
const W1 = 'session-web00001';
const W2 = 'session-web00002';
/** G1 里派出的子任务 */
const CHILD = 'session-child001';
/** 升级前只记了出生平台、没有聊天窗口的私聊记录 */
const OLD = 'onebot:10000:private:30003';
/** 按 id 兜底建档的空记录 */
const UNFILED = 'session-unfiled1';
/** 不在会话表里：会话表没有的群、编排的一次性会话、没写目标会话的定时任务 */
const MISSING = 'onebot:10000:group:29999';
const WORKFLOW = 'workflow::run1::node1';
const SCHEDULER = 'scheduler::job1';

const OWNER_IM = { platform: 'onebot', userId: '39999' };

const base = { children: [], status: 'waiting', createdAt: 0, updatedAt: 0 };
const STORED: Record<string, Record<string, unknown>> = {
  ...Object.fromEntries([G1, G2, PB, PO, G3].map(id => [id, storedRoom(id)])),
  [X1]: {
    ...base,
    id: X1,
    originPlatform: 'chat2',
    originChat: { type: 'group', multiParty: true, selfId: '777', targetId: '40001' },
  },
  [W1]: { ...base, id: W1, createdFrom: 'webui' },
  [W2]: { ...base, id: W2, createdFrom: 'webui' },
  [CHILD]: { ...base, id: CHILD, parentId: G1 },
  [OLD]: { ...base, id: OLD, originPlatform: 'onebot' },
  [UNFILED]: { ...base, id: UNFILED },
};
/** G1 所在窗口的场所记录：场所层的值写在这里 */
const G1_PLACE = 'onebot:group:20001';
const PLACES = { [G1_PLACE]: { key: G1_PLACE, kind: 'window', name: '<群名>', createdAt: 0, updatedAt: 0 } };

type Write = [target: { sessionId: string } | { layer: SessionSettingsLayer }, key: string, value: unknown];
type Expected = 'ok' | 'takeUnknown' | 'scopeSession' | 'scopePlatform';
type Scope = 'session' | 'platform' | 'all';

interface Row {
  current: string;
  target: string;
  /** 宿主配置文档里本插件的全局层与平台档 */
  global?: Record<string, unknown>;
  platforms?: Record<string, Record<string, unknown>>;
  /** 经会话设置的管理面写的场所层与本会话层 */
  writes?: Write[];
  /** ok 或拒绝原因的键 */
  expected: Expected;
}

const atG1 = (key: string, value: unknown): Write => [{ layer: { scope: 'place', key: G1_PLACE } }, key, value];

const SCOPE_LABEL: Record<Scope, string> = { session: '本会话', platform: '同平台', all: '全部' };

/** 在 G1 里取各个目标：范围三档下各自的结论 */
const GRID: Array<[label: string, target: string, verdicts: Record<Scope, Expected>]> = [
  ['本会话', G1, { session: 'ok', platform: 'ok', all: 'ok' }],
  ['同一棵树的子会话', CHILD, { session: 'ok', platform: 'ok', all: 'ok' }],
  ['同平台的群', G2, { session: 'scopeSession', platform: 'ok', all: 'ok' }],
  ['同平台别人的私聊', PB, { session: 'scopeSession', platform: 'ok', all: 'ok' }],
  ['同平台 owner 的私聊', PO, { session: 'scopeSession', platform: 'ok', all: 'ok' }],
  ['另一个机器人账号的群', G3, { session: 'scopeSession', platform: 'ok', all: 'ok' }],
  ['另一个平台的会话', X1, { session: 'scopeSession', platform: 'scopePlatform', all: 'ok' }],
  ['判不出的会话', MISSING, { session: 'takeUnknown', platform: 'takeUnknown', all: 'takeUnknown' }],
];

const ROWS: Record<string, Row> = {
  ...Object.fromEntries(
    GRID.flatMap(([label, target, verdicts]) =>
      (Object.keys(SCOPE_LABEL) as Scope[]).map(scope => [
        `范围${SCOPE_LABEL[scope]}：群里取${label}`,
        { current: G1, target, global: { takeScope: scope }, expected: verdicts[scope] },
      ]),
    ),
  ),
  '范围本会话：群里派出的子任务读父群放行': {
    current: CHILD,
    target: G1,
    writes: [atG1('takeScope', 'session')],
    expected: 'ok',
  },
  '范围本会话：群里派出的子任务读同平台另一个群拒绝': {
    current: CHILD,
    target: G2,
    writes: [atG1('takeScope', 'session')],
    expected: 'scopeSession',
  },
  范围填错时按本会话: { current: G1, target: G2, global: { takeScope: 'everything' }, expected: 'scopeSession' },
  '判不出：范围全部时读按 id 兜底建档的空记录拒绝': {
    current: G1,
    target: UNFILED,
    global: { takeScope: 'all' },
    expected: 'takeUnknown',
  },
  '判不出：当前会话是按 id 兜底建档的空记录，范围全部时读群拒绝': {
    current: UNFILED,
    target: G1,
    global: { takeScope: 'all' },
    expected: 'takeUnknown',
  },
  '不在会话表里的会话（编排的一次性会话）读它自己放行': { current: WORKFLOW, target: WORKFLOW, expected: 'ok' },
  '判不出：两个会话都不在会话表里、id 不同，范围全部也拒绝': {
    current: WORKFLOW,
    target: SCHEDULER,
    global: { takeScope: 'all' },
    expected: 'takeUnknown',
  },
  '判不出：只有出生平台、没有聊天窗口的私聊记录，默认从同平台的群读拒绝': {
    current: G1,
    target: OLD,
    expected: 'takeUnknown',
  },
  '判不出：当前会话不在会话表里（编排的一次性会话）读别的会话拒绝': {
    current: WORKFLOW,
    target: G1,
    global: { takeScope: 'all' },
    expected: 'takeUnknown',
  },
  'WebUI 守同平台：默认读 IM 群拒绝': { current: W1, target: G1, expected: 'scopePlatform' },
  'WebUI 守同平台：读别的 WebUI 会话放行': { current: W1, target: W2, expected: 'ok' },
  'WebUI 守同平台：WebUI 平台档的范围设成全部后读群放行': {
    current: W1,
    target: G1,
    platforms: { webui: { takeScope: 'all' } },
    expected: 'ok',
  },
  '目标是 owner 的面：群的范围设成全部，群里读 owner 的 WebUI 会话放行': {
    current: G1,
    target: W1,
    writes: [atG1('takeScope', 'all')],
    expected: 'ok',
  },
};

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

async function verdictOf(row: Row) {
  const started = await startSettings({
    doc: {
      plugins: row.global ? { [SM]: row.global } : {},
      sessionConfig: {
        platforms: Object.fromEntries(Object.entries(row.platforms ?? {}).map(([p, values]) => [p, { [SM]: values }])),
      },
    },
    adapters: [
      { platform: 'onebot', sessionTypes: ONEBOT_TYPES },
      { platform: 'chat2', sessionTypes: ONEBOT_TYPES },
    ],
    owners: [OWNER_IM],
    stored: structuredClone(STORED),
    places: structuredClone(PLACES),
  });
  apps.push(started.app);
  for (const [target, key, value] of row.writes ?? []) await started.admin.update(target, { plugin: SM, key, value });
  return started.sm.canTake(row.current, row.target);
}

describe('取别的会话的东西：会话管理的 canTake', () => {
  it.each(Object.entries(ROWS))('%s', async (_name, row) => {
    const verdict = await verdictOf(row);
    if (row.expected === 'ok') {
      expect(verdict).toEqual({ ok: true });
      return;
    }
    expect(verdict).toMatchObject({ ok: false, reason: { key: row.expected } });
    if (verdict.ok) return;
    expect(toSource(verdict.reason)).not.toMatch(/onebot|webui|chat2|cli/i);
  });
});

describe('会话设置不在', () => {
  it('跨会话取用一律拒：某个会话收窄过的范围读不到，不退回全局的范围；同一会话、同一棵会话树照常放行', async () => {
    const started = await startSettings({
      adapters: [{ platform: 'onebot', sessionTypes: ONEBOT_TYPES }],
      owners: [OWNER_IM],
      stored: structuredClone(STORED),
      places: structuredClone(PLACES),
    });
    apps.push(started.app);
    const [target, key, value] = atG1('takeScope', 'session');
    await started.admin.update(target, { plugin: SM, key, value });
    expect(started.sm.canTake(G1, G2)).toMatchObject({ ok: false, reason: { key: 'scopeSession' } });

    await started.app.plugins.unload('@aalis/plugin-session-settings');
    await pluginsSettled(started.app);
    expect(started.sm.canTake(G1, G2), '退回了全局的范围（同平台）').toMatchObject({
      ok: false,
      reason: { key: 'scopeUnknown' },
    });
    expect(started.sm.canTake(G1, G1)).toEqual({ ok: true });
    expect(started.sm.canTake(CHILD, G1)).toEqual({ ok: true });
  });
});

describe('契约的包装函数', () => {
  it('会话管理不在：只放行同一会话 id，其余回「判不出」', () => {
    const absent = { present: false, use: undefined as never };
    expect(takeFrom(absent, G1, G1)).toEqual({ ok: true });
    expect(takeFrom(absent, G1, G2)).toMatchObject({ ok: false, reason: { key: 'takeUnknown' } });
  });
});
