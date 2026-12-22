import { afterEach, describe, expect, it } from 'vitest';
import { type AccessTarget, accessOf, type ChatAddress } from '../../packages/api-session-manager/src/index.js';
import type { SessionSettingsLayer } from '../../packages/api-session-settings/src/index.js';
import type { App } from '../../packages/core/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { storedRoom } from '../fixtures/rooms.js';
import { ONEBOT_TYPES, startSettings } from '../fixtures/session-settings.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 对别的会话做事的一条规则（会话管理的 canAccess），只看两边，不看是谁要做：
// - 同一会话、同一棵会话树、同一个场所（同一个聊天窗口，或同一个本机工作区；目标是聊天地址时按它的窗口键比，不含机器人账号）：
//   读与操作都在范围内；
// - 同一棵会话树的根会话是判不出来历的空记录也一样在范围内；
// - 目标是会话记录、任一边的根会话判不出：拒绝；目标是聊天地址、当前会话判不出：在范围外，不拒；
// - 别的场所：读时多方的会话（群）所在的「平台:类型」在当前会话的读范围（readScope）里才在范围内，`*` 是全部；一对一窗口与 owner
//   的面（没有聊天窗口，类型按 private）勾不勾都在范围外；操作一律在范围外；
// - 被动的取法（passive）只对读：同一会话、同一棵会话树与当前会话所在窗口的地址恒取；别的按目标所在的「平台:类型」在不在当前
//   会话的「自动带进来的会话」（passiveScope）里，与读范围各管各的；操作恒为否。
// 两项都是会话管理的按会话字段，按当前会话取生效值，缺省都是全部；写坏了的按一项不勾。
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
/** 默认工作区里 owner 的另一个 WebUI 会话 */
const W2 = 'session-web00002';
/** 项目工作区 proj1 里 owner 的 WebUI 会话 */
const W3 = 'session-web00003';
/** G1 所在窗口里的另一段会话（不同一棵树） */
const G1B = 'session-g1second';
/** G1 里派出的子会话 */
const CHILD = 'session-child001';
/** 升级前只记了出生平台、没有聊天窗口的私聊记录 */
const OLD = 'onebot:10000:private:30003';
/** 按 id 兜底建档的空记录 */
const UNFILED = 'session-unfiled1';
/** 在空记录下开的子会话 */
const UNFILED_CHILD = 'session-unfchild';
/** 不在会话表里：会话表没有的群、工作流的一次性会话 */
const MISSING = 'onebot:10000:group:29999';
const WORKFLOW = 'workflow::run1::node1';

const OWNER_IM = { platform: 'onebot', userId: '39999' };

/** 聊天地址：G1 所在的窗口、会话表里没有的群、同一群号在另一个账号下、群成员 B 的私聊 */
const at = (selfId: string, type: string, targetId: string): ChatAddress => ({
  platform: 'onebot',
  selfId,
  type,
  targetId,
  multiParty: type !== 'private',
});
const G1_WINDOW = at('10000', 'group', '20001');
const NEW_GROUP = at('10000', 'group', '29999');
const G1_OTHER_ACCOUNT = at('10001', 'group', '20001');
const PB_WINDOW = at('10000', 'private', '30002');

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
  [W3]: { ...base, id: W3, createdFrom: 'webui', workspace: 'proj1' },
  [G1B]: {
    ...base,
    id: G1B,
    originPlatform: 'onebot',
    originChat: { type: 'group', multiParty: true, selfId: '10000', targetId: '20001' },
  },
  [CHILD]: { ...base, id: CHILD, parentId: G1 },
  [OLD]: { ...base, id: OLD, originPlatform: 'onebot' },
  [UNFILED]: { ...base, id: UNFILED },
  [UNFILED_CHILD]: { ...base, id: UNFILED_CHILD, parentId: UNFILED },
};
/** G1 所在窗口的场所记录：场所层的值写在这里 */
const G1_PLACE = 'onebot:group:20001';
const PLACES = {
  [G1_PLACE]: { key: G1_PLACE, kind: 'window', name: '<群名>', createdAt: 0, updatedAt: 0 },
  'workspace:proj1': {
    key: 'workspace:proj1',
    kind: 'workspace',
    name: 'proj1',
    root: '/u/proj1',
    createdAt: 0,
    updatedAt: 0,
  },
};

type Write = [target: { sessionId: string } | { layer: SessionSettingsLayer }, key: string, value: unknown];

interface Row {
  current: string;
  target: AccessTarget;
  action?: 'read' | 'operate';
  /** 宿主配置文档里本插件的全局层与平台档 */
  global?: Record<string, unknown>;
  platforms?: Record<string, Record<string, unknown>>;
  /** 经会话设置的管理面写的场所层与本会话层 */
  writes?: Write[];
  /** 判不出时只写 'unknown'；否则在不在范围内、被动的取不取 */
  expected: 'unknown' | { inRange: boolean; passive: boolean };
}

const atG1 = (key: string, value: unknown): Write => [{ layer: { scope: 'place', key: G1_PLACE } }, key, value];
const IN = { inRange: true, passive: true };
const OUT = { inRange: false, passive: false };

const ROWS: Record<string, Row> = {
  // ── 读，缺省（两项都是全部） ──
  '缺省：读本会话在范围内': { current: G1, target: G1, expected: IN },
  '缺省：读同一棵树的子会话在范围内': { current: G1, target: CHILD, expected: IN },
  '缺省：读同平台的群在范围内': { current: G1, target: G2, expected: IN },
  '缺省：读另一个账号的群在范围内': { current: G1, target: G3, expected: IN },
  '缺省：读另一个平台的群在范围内': { current: G1, target: X1, expected: IN },
  '缺省：读别人的私聊（别的场所的一对一窗口）在范围外，被动的照取': {
    current: G1,
    target: PB,
    expected: { inRange: false, passive: true },
  },
  '缺省：读 owner 的 WebUI 会话（别的场所，没有聊天窗口）在范围外，被动的照取': {
    current: G1,
    target: W1,
    expected: { inRange: false, passive: true },
  },
  '同一个聊天窗口里的另一段会话：读在范围内，被动的照取': { current: G1, target: G1B, expected: IN },
  '同一个工作区：默认工作区里 owner 的两个 WebUI 会话，读在范围内': { current: W1, target: W2, expected: IN },
  '别的工作区：项目工作区里的 WebUI 会话读在范围外，被动的照取': {
    current: W1,
    target: W3,
    expected: { inRange: false, passive: true },
  },
  'owner 在 QQ 私聊里读 WebUI 会话：别的场所，在范围外': {
    current: PO,
    target: W1,
    expected: { inRange: false, passive: true },
  },
  '判不出：读会话表里没有的会话拒绝': { current: G1, target: MISSING, expected: 'unknown' },
  '判不出：读按 id 兜底建档的空记录拒绝': { current: G1, target: UNFILED, expected: 'unknown' },
  '判不出：读只有出生平台、没有聊天窗口的旧记录拒绝': { current: G1, target: OLD, expected: 'unknown' },
  '判不出：当前会话不在会话表里读别的会话拒绝': { current: WORKFLOW, target: G1, expected: 'unknown' },
  不在会话表里的会话读它自己在范围内: { current: WORKFLOW, target: WORKFLOW, expected: IN },
  '判不出：两边都不在会话表里拒绝，不算同一棵树': { current: WORKFLOW, target: MISSING, expected: 'unknown' },
  '空记录为根的会话树：子会话读根会话在范围内（同一棵树不看根会话判不判得出）': {
    current: UNFILED_CHILD,
    target: UNFILED,
    expected: IN,
  },
  '空记录为根的会话树：根会话读子会话在范围内': { current: UNFILED, target: UNFILED_CHILD, expected: IN },
  '空记录为根的会话树：子会话读别的树仍拒绝': { current: UNFILED_CHILD, target: G1, expected: 'unknown' },

  // ── 读范围 ──
  '读范围只勾 onebot 的群：同平台的群与另一个账号的群在范围内': {
    current: G1,
    target: G3,
    global: { readScope: ['onebot:group'] },
    expected: IN,
  },
  '读范围只勾 onebot 的群：另一个平台的群在范围外，被动的照「自动带进来的会话」取': {
    current: G1,
    target: X1,
    global: { readScope: ['onebot:group'] },
    expected: { inRange: false, passive: true },
  },
  '读范围一项不勾：同平台的群在范围外': {
    current: G1,
    target: G2,
    global: { readScope: [], passiveScope: [] },
    expected: OUT,
  },
  '读范围一项不勾：同一棵树照旧在范围内': {
    current: CHILD,
    target: G1,
    global: { readScope: [], passiveScope: [] },
    expected: IN,
  },
  '读范围写在场所层：G1 只勾另一个平台的群，读它在范围内、读同平台的群在范围外': {
    current: G1,
    target: G2,
    writes: [atG1('readScope', ['chat2:group'])],
    expected: { inRange: false, passive: true },
  },
  '读范围写在场所层：G1 只勾另一个平台的群，读那个平台的群在范围内': {
    current: G1,
    target: X1,
    writes: [atG1('readScope', ['chat2:group'])],
    expected: IN,
  },
  '读范围写在平台档：onebot 那一层勾 onebot 的群，全局一项不勾，G1 读同平台的群在范围内': {
    current: G1,
    target: G2,
    global: { readScope: [] },
    platforms: { onebot: { readScope: ['onebot:group'] } },
    expected: IN,
  },
  '读范围写在平台档：WebUI 那一层没设，按全局一项不勾，读群在范围外': {
    current: W1,
    target: G1,
    global: { readScope: [] },
    platforms: { onebot: { readScope: ['onebot:group'] } },
    expected: { inRange: false, passive: true },
  },
  '读范围只管多方的会话：只勾 onebot 的私聊，读别人的私聊照样在范围外': {
    current: G1,
    target: PB,
    global: { readScope: ['onebot:private'] },
    expected: { inRange: false, passive: true },
  },
  读范围写坏了按一项不勾: {
    current: G1,
    target: G2,
    global: { readScope: 'everything' },
    expected: { inRange: false, passive: true },
  },

  // ── 自动带进来的会话 ──
  '自动带进来的只勾 onebot 的群：别人的私聊不取': {
    current: G1,
    target: PB,
    global: { passiveScope: ['onebot:group'] },
    expected: OUT,
  },
  '自动带进来的只勾 onebot 的群：WebUI 会话不取': {
    current: G1,
    target: W1,
    global: { passiveScope: ['onebot:group'] },
    expected: OUT,
  },
  '自动带进来的勾 WebUI：owner 的 WebUI 会话按 private 类型取，onebot 的私聊不取': {
    current: G1,
    target: W1,
    writes: [atG1('passiveScope', ['webui:private'])],
    expected: { inRange: false, passive: true },
  },
  '自动带进来的只勾 onebot 的群：同一个工作区的会话在范围内，被动的照它不取': {
    current: W1,
    target: W2,
    global: { passiveScope: ['onebot:group'] },
    expected: { inRange: true, passive: false },
  },
  '自动带进来的一项不勾：同平台的群在读范围内也不取': {
    current: G1,
    target: G2,
    global: { passiveScope: [] },
    expected: { inRange: true, passive: false },
  },
  '自动带进来的一项不勾：同一棵树照取': {
    current: G1,
    target: CHILD,
    global: { passiveScope: [] },
    expected: IN,
  },
  '自动带进来的按父会话取：群里派出的子会话读别人的私聊，G1 一项不勾时不取': {
    current: CHILD,
    target: PB,
    writes: [atG1('passiveScope', [])],
    expected: OUT,
  },
  自动带进来的写坏了按一项不勾: {
    current: G1,
    target: G2,
    global: { passiveScope: 'yes' },
    expected: { inRange: true, passive: false },
  },

  // ── 操作 ──
  '操作本会话在范围内，被动的恒为否': {
    current: G1,
    target: G1,
    action: 'operate',
    expected: { inRange: true, passive: false },
  },
  '操作父会话（同一棵树）在范围内': {
    current: CHILD,
    target: G1,
    action: 'operate',
    expected: { inRange: true, passive: false },
  },
  '操作同平台的群在范围外，读范围是全部也一样': { current: G1, target: G2, action: 'operate', expected: OUT },
  操作别人的私聊在范围外: { current: G1, target: PB, action: 'operate', expected: OUT },
  操作同一个聊天窗口里的另一段会话在范围内: {
    current: G1,
    target: G1B,
    action: 'operate',
    expected: { inRange: true, passive: false },
  },
  操作同一个工作区的会话在范围内: {
    current: W1,
    target: W2,
    action: 'operate',
    expected: { inRange: true, passive: false },
  },
  操作别的工作区的会话在范围外: { current: W1, target: W3, action: 'operate', expected: OUT },
  'owner 在 QQ 私聊里操作 WebUI 会话：别的场所，在范围外': {
    current: PO,
    target: W1,
    action: 'operate',
    expected: OUT,
  },
  '判不出：操作会话表里没有的会话拒绝': { current: G1, target: MISSING, action: 'operate', expected: 'unknown' },
  '空记录为根的会话树：子会话操作根会话在范围内': {
    current: UNFILED_CHILD,
    target: UNFILED,
    action: 'operate',
    expected: { inRange: true, passive: false },
  },

  // ── 目标是聊天地址 ──
  '地址就是当前会话所在的窗口：读、操作都在范围内': {
    current: G1,
    target: G1_WINDOW,
    action: 'operate',
    expected: { inRange: true, passive: false },
  },
  '子会话判地址按根会话的窗口：群里派出的子会话操作父群的窗口在范围内': {
    current: CHILD,
    target: G1_WINDOW,
    action: 'operate',
    expected: { inRange: true, passive: false },
  },
  '会话表里没有的群：不拒，读按读范围在范围内': { current: G1, target: NEW_GROUP, expected: IN },
  '会话表里没有的群：读范围一项不勾时在范围外': {
    current: G1,
    target: NEW_GROUP,
    global: { readScope: [], passiveScope: [] },
    expected: OUT,
  },
  '会话表里没有的群：操作在范围外': { current: G1, target: NEW_GROUP, action: 'operate', expected: OUT },
  '同一群号在另一个机器人账号下是同一个窗口（窗口键不含机器人账号）：操作在范围内': {
    current: G1,
    target: G1_OTHER_ACCOUNT,
    action: 'operate',
    expected: { inRange: true, passive: false },
  },
  '与这个群同号的私聊不是它的窗口：操作在范围外': {
    current: G1,
    target: at('10000', 'private', '20001'),
    action: 'operate',
    expected: OUT,
  },
  '另一个平台上账号与群号都相同的群不是这个窗口：操作在范围外': {
    current: G1,
    target: { platform: 'chat2', selfId: '10000', type: 'group', targetId: '20001', multiParty: true },
    action: 'operate',
    expected: OUT,
  },
  '一对一的地址：读在范围外，被动的照「自动带进来的会话」取': {
    current: G1,
    target: PB_WINDOW,
    expected: { inRange: false, passive: true },
  },
  '一对一的地址：操作在范围外': { current: G1, target: PB_WINDOW, action: 'operate', expected: OUT },
  '当前会话判不出、目标是地址：在范围外，不拒': {
    current: WORKFLOW,
    target: NEW_GROUP,
    action: 'operate',
    expected: OUT,
  },
  '当前会话是兜底建档的空记录、目标是一对一的地址：读在范围外': { current: UNFILED, target: PB_WINDOW, expected: OUT },
};

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

async function start(row: Pick<Row, 'global' | 'platforms' | 'writes'>) {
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
  return started;
}

describe('对别的会话做事：会话管理的 canAccess', () => {
  it.each(Object.entries(ROWS))('%s', async (_name, row) => {
    const { sm } = await start(row);
    const verdict = sm.canAccess(row.current, row.target, row.action ?? 'read');
    if (row.expected === 'unknown') {
      expect(verdict).toMatchObject({ ok: false, reason: { key: 'accessUnknown' } });
      if (!verdict.ok) expect(toSource(verdict.reason)).not.toMatch(/onebot|webui|chat2|cli/i);
      return;
    }
    expect(verdict).toEqual({ ok: true, ...row.expected });
  });
});

describe('会话设置不在', () => {
  it('别的场所算范围外，被动的只取同一会话与同一棵会话树里的：某个会话收窄过的范围读不到，不退回全局；同一个场所照常在范围内', async () => {
    const started = await start({ writes: [atG1('readScope', [])] });
    expect(started.sm.canAccess(G1, G2, 'read')).toEqual({ ok: true, inRange: false, passive: true });

    await started.app.plugins.unload('@aalis/plugin-session-settings');
    await pluginsSettled(started.app);
    expect(started.sm.canAccess(G1, G2, 'read'), '退回了全局的范围（全部）').toEqual({
      ok: true,
      inRange: false,
      passive: false,
    });
    expect(started.sm.canAccess(G1, G1, 'read')).toEqual({ ok: true, inRange: true, passive: true });
    expect(started.sm.canAccess(CHILD, G1, 'read')).toEqual({ ok: true, inRange: true, passive: true });
    expect(started.sm.canAccess(G1, G1B, 'read'), '同一个窗口里的另一段会话').toEqual({
      ok: true,
      inRange: true,
      passive: false,
    });
  });
});

describe('契约的包装函数', () => {
  it('会话管理不在：同一会话 id 在范围内；别的会话 id 判不出；聊天地址在范围外', () => {
    const absent = { present: false, use: undefined as never };
    expect(accessOf(absent, G1, G1, 'read')).toEqual({ ok: true, inRange: true, passive: true });
    expect(accessOf(absent, G1, G1, 'operate')).toEqual({ ok: true, inRange: true, passive: false });
    expect(accessOf(absent, G1, G2, 'read')).toMatchObject({ ok: false, reason: { key: 'accessUnknown' } });
    expect(accessOf(absent, G1, NEW_GROUP, 'operate')).toEqual({ ok: true, inRange: false, passive: false });
    expect(accessOf(absent, G1, PB_WINDOW, 'read')).toEqual({ ok: true, inRange: false, passive: false });
  });
});
