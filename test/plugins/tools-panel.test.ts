import { afterEach, describe, expect, it } from 'vitest';
import { hashedName } from '../../packages/api-authority/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { type RegisteredTool, tools } from '../../packages/api-tools/src/index.js';
import { webuiServer } from '../../packages/api-webui/src/index.js';
import { type App, definePlugin, provide } from '../../packages/core/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { type PageHost, pageHost, replyOf } from '../fixtures/page-host.js';
import { storedRoom } from '../fixtures/rooms.js';
import { fieldsPlugin, startSettings } from '../fixtures/session-settings.js';

// ════════════════════════════════════════════════════════════
// 会话右侧的「工具」页：三个标签（本会话、场所、全局）各列这一层看得见的分组与工具，状态按这一层的生效值写；开关写进这一层，以这一层
// 的生效值为底、键一律是 alias；分组的开关以生效分组为底，底里有 * 时展开成全部已知分组；场所与全局两层都没写分组时分组行没有开关，
// 「全部分组」那一行写 * 或空表。「恢复继承」「恢复默认」清掉这一层的分组与开关。子会话只有本会话一层，没有场所记录的会话没有场所层。
// 写全局层落盘失败时回执写明没写进配置文件。设置变了、登记与分组增减时推 invalidate。另一个插件声明的同名字段不算。
// ════════════════════════════════════════════════════════════

const TOOLS = '@aalis/plugin-tools';
const PAGE = 'session-tools';
/** 只预置进会话表、没有场所记录的旧群（升级前建档的房间）：有出生平台，窗口还没有场所记录 */
const ROOM = 'zz-im:1:group:g1';
/** 另一个插件声明的同名会话字段，比本插件先登记；值与本插件的不同 */
const DECOY = fieldsPlugin('zz-decoy', {
  enabledToolGroups: { type: 'multiselect', label: '同名的分组', default: [], session: { prominence: 'common' } },
  toolSwitches: { type: 'map', label: '同名的开关', default: { zz_plain: 'off' }, session: { prominence: 'advanced' } },
});

const apps: App[] = [];
const hosts: PageHost[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  for (const host of hosts.splice(0)) host.dispose();
});

const spec = (
  name: string,
  extra: Partial<Omit<RegisteredTool, 'pluginName'>> = {},
): Omit<RegisteredTool, 'pluginName'> => ({
  definition: {
    type: 'function',
    function: { name, description: `${name} 的说明`, parameters: { type: 'object', properties: {} } },
  },
  handler: async () => '',
  ...extra,
});

/**
 * 起会话设置、工具注册表与登记工具的 zz-tools（分组 zz-g 登记了称呼，zz-h 只写在工具上；zz_plain 没写分组，归进其他；zz_place 只在项目
 * zz-p 里）。sessions：项目 zz-p 里本机建的会话 local，它的子会话 child，按 id 留下的空记录 unfiled，预置的旧群 room。save 为真时
 * 宿主配置落盘失败
 */
async function start({ save = false }: { save?: boolean } = {}) {
  let place = '';
  const holder: { sm?: Awaited<ReturnType<typeof startSettings>>['sm'] } = {};
  const pages = pageHost({ sessions: id => holder.sm?.getSession(id) });
  hosts.push(pages);
  const started = await startSettings({
    first: [
      definePlugin({
        name: 'zz-webui',
        uses: { provide },
        apply: ({ provide }) => void provide.use(webuiServer, pages.service),
      }),
    ],
    plugins: [
      definePlugin({
        name: 'zz-place',
        uses: { sessionManager },
        apply({ sessionManager }) {
          place = `workspace:${sessionManager.use.addWorkspace('/zz-p').workspace.id}`;
        },
      }),
    ],
    stored: { [ROOM]: storedRoom(ROOM, '旧群') },
    fields: [
      DECOY.definition,
      toolsPlugin,
      definePlugin({
        name: 'zz-tools',
        uses: { tools },
        apply({ tools }) {
          tools.use.registerGroup({ name: 'zz-g', label: 'zz 分组', summary: 'zz 分组的概述' });
          tools.use.register(spec('zz_a', { groups: ['zz-g'] }));
          tools.use.register(spec('zz_b', { groups: ['zz-h'] }));
          tools.use.register(spec('zz_plain'));
          tools.use.register(spec('zz_place', { place }));
        },
      }),
    ],
    ...(save && {
      save: async () => {
        throw new Error('EACCES: permission denied');
      },
    }),
  });
  apps.push(started.app);
  const { sm, admin } = started;
  holder.sm = sm;
  const workspace = place.slice('workspace:'.length);
  const local = (await sm.createSession({ name: '本机' }, { createdFrom: 'webui', workspace })).id;
  const child = (await sm.createChildSession(local, { name: '子会话' })).id;
  const unfiled = (await sm.createSession({ name: '空记录' })).id;
  const registry = started.app.bind({ tools }).tools.use;
  const rows = <T = Record<string, unknown>>(component: string, sessionId = local) =>
    pages.data<T[]>(PAGE, component, { sessionId }).then(toSource) as Promise<T[]>;
  const act = (action: string, body: Record<string, unknown>, sessionId = local) =>
    pages.act(PAGE, action, { sessionId, ...body });
  const own = (target: Parameters<typeof admin.rows>[0], key: string) =>
    admin.rows(target).find(row => row.plugin === TOOLS && row.key === key)?.value;
  return { ...started, pages, place, sessions: { local, child, unfiled, room: ROOM }, registry, rows, act, own };
}

const alias = (name: string, place?: string) =>
  hashedName(name, place === undefined ? 'zz-tools' : `zz-tools\u0000${place}`);
/** 工具注册表自己的、取全文的那一个：记忆服务在就有，排在末尾 */
const OUTPUT = 'background_output';

describe('会话右侧的工具页', () => {
  it('会话面板页，三个标签；本会话标签按此刻生效的分组与开关写状态，列这个会话看得见的工具', async () => {
    const { pages, rows, place } = await start();
    expect(pages.logs).toEqual([]);
    const view = toSource(pages.view(PAGE)) as {
      placement: string;
      title: string;
      content: { tabs: Array<{ key: string; title: string }> };
    };
    expect([view.placement, view.title, view.content.tabs.map(tab => [tab.key, tab.title])]).toEqual([
      'session',
      '工具',
      [
        ['session', '本会话'],
        ['place', '场所'],
        ['global', '全局（插件配置）'],
      ],
    ]);
    expect(
      (await rows<{ name: string; status: { text: string }; canOn: boolean; canOff: boolean }>('groups-session')).map(
        r => [r.name, r.status.text, r.canOn, r.canOff],
      ),
    ).toEqual([
      ['全部分组', '开', false, true],
      ['其他', '开', false, true],
      ['zz 分组', '开', false, true],
      ['zz-h', '开', false, true],
    ]);
    expect(
      (await rows<{ key: string; name: string; status: { text: string } }>('tools-session')).map(r => [
        r.key,
        r.status.text,
      ]),
    ).toEqual([
      [`session:${alias('zz_a')}`, '开，分组开着'],
      [`session:${alias('zz_b')}`, '开，分组开着'],
      [`session:${alias('zz_plain')}`, '开，分组开着'],
      [`session:${alias('zz_place', place)}`, '开，分组开着'],
      [`session:${hashedName(OUTPUT, TOOLS)}`, '随别的工具一起给'],
    ]);
  });

  it('关一个工具：以生效的开关为底写进本会话层，继承来的条目也在，键是 alias；模型清单随之少它；清除单独设置去掉 alias 键', async () => {
    const { admin, act, own, registry, sessions, place } = await start();
    await admin.update(
      { layer: { scope: 'place', key: place } },
      { plugin: TOOLS, key: 'toolSwitches', value: { zz_plain: 'off' } },
    );
    expect((await act('toolOff', { rowKey: `session:${alias('zz_a')}` })).status).toBe(200);
    expect(own({ sessionId: sessions.local }, 'toolSwitches')).toEqual({ zz_plain: 'off', [alias('zz_a')]: 'off' });
    const listed = () =>
      registry
        .getDefinitions({ selection: registry.selectionOf(sessions.local, 'webui'), sessionId: sessions.local })
        .map(d => d.function.name);
    expect(listed()).not.toContain('zz_a');
    await act('toolOn', { rowKey: `session:${alias('zz_plain')}` });
    expect(own({ sessionId: sessions.local }, 'toolSwitches')).toEqual({
      zz_plain: 'off',
      [alias('zz_a')]: 'off',
      [alias('zz_plain')]: 'on',
    });
    await act('toolClear', { rowKey: `session:${alias('zz_a')}` });
    expect(own({ sessionId: sessions.local }, 'toolSwitches')).toEqual({ zz_plain: 'off', [alias('zz_plain')]: 'on' });
    expect(listed()).toContain('zz_a');
  });

  it('状态写明按名字的单独设置；能做的动作按状态只出现其一，有 alias 键时才能清除', async () => {
    const { admin, rows, sessions } = await start();
    await admin.update(
      { sessionId: sessions.local },
      { plugin: TOOLS, key: 'toolSwitches', value: { zz_a: 'off', [alias('zz_b')]: 'on' } },
    );
    const flags = (
      await rows<{
        name: string;
        status: { text: string; state?: string };
        canOn: boolean;
        canOff: boolean;
        canClear: boolean;
      }>('tools-session')
    )
      .slice(0, 2)
      .map(r => [r.name, r.status, r.canOn, r.canOff, r.canClear]);
    expect(flags).toEqual([
      ['zz_a', { text: '关，单独关（按名字）', state: 'inactive' }, true, false, false],
      ['zz_b', { text: '开，单独开' }, false, true, true],
    ]);
  });

  it('场所标签列这个场所的工具、写进场所层；全局标签不列限场所的、写进插件配置', async () => {
    const { rows, act, own, place } = await start();
    const names = async (component: string) => (await rows<{ name: string }>(component)).map(r => r.name);
    expect(await names('tools-place')).toEqual(['zz_a', 'zz_b', 'zz_plain', 'zz_place', OUTPUT]);
    expect(await names('tools-global')).toEqual(['zz_a', 'zz_b', 'zz_plain', OUTPUT]);
    await act('toolOff', { rowKey: `place:${alias('zz_place', place)}` });
    expect(own({ layer: { scope: 'place', key: place } }, 'toolSwitches')).toEqual({
      [alias('zz_place', place)]: 'off',
    });
    await act('toolOff', { rowKey: `global:${alias('zz_b')}` });
    expect(own({ layer: { scope: 'global' } }, 'toolSwitches')).toEqual({ [alias('zz_b')]: 'off' });
    expect((await act('toolOff', { rowKey: `global:${alias('zz_place', place)}` })).status).toBe(500);
  });

  it('场所标签的底是解析到场所为止的生效值：场所没写、全局写了时按全局的值写状态，分组行能开关，写下的以全局的值为底', async () => {
    const { admin, rows, act, own, place } = await start();
    const global = { layer: { scope: 'global' as const } };
    await admin.update(global, { plugin: TOOLS, key: 'enabledToolGroups', value: ['zz-g'] });
    await admin.update(global, { plugin: TOOLS, key: 'toolSwitches', value: { [alias('zz_plain')]: 'off' } });
    const groups = await rows<{ name: string; status: { text: string }; canOn: boolean; canOff: boolean }>(
      'groups-place',
    );
    expect(groups.map(r => [r.name, r.status.text, r.canOn, r.canOff])).toEqual([
      ['全部分组', '部分开着', true, true],
      ['其他', '关', true, false],
      ['zz 分组', '开', false, true],
      ['zz-h', '关', true, false],
    ]);
    const statuses = await rows<{ name: string; status: { text: string } }>('tools-place');
    expect(statuses.map(r => [r.name, r.status.text])).toEqual([
      ['zz_a', '开，分组开着'],
      ['zz_b', '关，分组没开'],
      ['zz_plain', '关，单独关'],
      ['zz_place', '关，分组没开'],
      [OUTPUT, '随别的工具一起给'],
    ]);
    await act('groupOn', { rowKey: 'place:zz-h' });
    expect(own({ layer: { scope: 'place', key: place } }, 'enabledToolGroups')).toEqual(['zz-g', 'zz-h']);
    await act('toolOn', { rowKey: `place:${alias('zz_a')}` });
    expect(own({ layer: { scope: 'place', key: place } }, 'toolSwitches')).toEqual({
      [alias('zz_plain')]: 'off',
      [alias('zz_a')]: 'on',
    });
  });

  it('存着认不出的值时照实际在用的写：分组是一组不开，单个开关里不是 on 的写成单独关；再开一组、开一个工具写进的是合法的值', async () => {
    const { store, rows, act, own } = await start();
    const states = async (component: string) =>
      (await rows<{ name: string; status: { text: string } }>(component)).map(r => [r.name, r.status.text]);
    store.setPluginConfig(TOOLS, { enabledToolGroups: 'zz-g', toolSwitches: { zz_plain: 'yes', zz_a: 'on' } });
    expect(await states('groups-session')).toEqual([
      ['全部分组', '关'],
      ['其他', '关'],
      ['zz 分组', '关'],
      ['zz-h', '关'],
    ]);
    expect(await states('tools-session')).toEqual([
      ['zz_a', '开，单独开（按名字）'],
      ['zz_b', '关，分组没开'],
      ['zz_plain', '关，单独关（按名字）'],
      ['zz_place', '关，分组没开'],
      [OUTPUT, '随别的工具一起给'],
    ]);
    expect((await act('groupOn', { rowKey: 'global:zz-h' })).status).toBe(200);
    expect(own({ layer: { scope: 'global' } }, 'enabledToolGroups')).toEqual(['zz-h']);
    expect((await act('toolOn', { rowKey: `global:${alias('zz_b')}` })).status).toBe(200);
    expect(own({ layer: { scope: 'global' } }, 'toolSwitches')).toEqual({
      zz_plain: 'off',
      zz_a: 'on',
      [alias('zz_b')]: 'on',
    });
  });

  it('开关整份不是映射时照实际在用的写：分组与工具都关着', async () => {
    const { store, rows } = await start();
    store.setPluginConfig(TOOLS, { enabledToolGroups: ['*'], toolSwitches: 'zz_a' });
    const texts = async (component: string) => [
      ...new Set((await rows<{ status: { text: string } }>(component)).map(r => r.status.text)),
    ];
    expect(await texts('groups-session')).toEqual(['关']);
    expect(await texts('tools-session')).toEqual(['关，分组没开', '随别的工具一起给']);
  });

  it('本会话标签按调用者的平台算：平台档写的分组在本会话标签上生效', async () => {
    const { admin, rows } = await start();
    await admin.update(
      { layer: { scope: 'platform', platform: 'webui' } },
      { plugin: TOOLS, key: 'enabledToolGroups', value: ['zz-h'] },
    );
    expect(
      (await rows<{ name: string; status: { text: string } }>('groups-session')).map(r => [r.name, r.status.text]),
    ).toEqual([
      ['全部分组', '部分开着'],
      ['其他', '关'],
      ['zz 分组', '关'],
      ['zz-h', '开'],
    ]);
  });

  it('分组：底里有 * 时关掉一组写入其余各组；场所、全局两层都没写时分组行没有开关、按有没有声明默认开写没设时在哪开，「全部分组」写 * 或空表', async () => {
    const { app, rows, act, own, sessions, place } = await start();
    await app.plugins.register(
      definePlugin({
        name: 'zz-mixed',
        uses: { tools },
        apply: ({ tools }) => void tools.use.register(spec('zz_mixed', { groups: ['zz-g', 'other'] })),
      }),
    );
    await act('groupOff', { rowKey: 'session:zz-g' });
    expect(own({ sessionId: sessions.local }, 'enabledToolGroups')).toEqual(['other', 'zz-h']);
    await act('groupOn', { rowKey: 'session:zz-g' });
    expect(own({ sessionId: sessions.local }, 'enabledToolGroups')).toEqual(['other', 'zz-h', 'zz-g']);
    const placeRows = await rows<{ name: string; status: { text: string }; canOn: boolean; canOff: boolean }>(
      'groups-place',
    );
    const everywhere = '没设时：都开';
    const local = '没设时：只在本机（WebUI、终端）建的会话开';
    expect(placeRows.map(r => [r.name, r.status.text, r.canOn, r.canOff])).toEqual([
      ['全部分组', '在本机（WebUI、终端）建的会话：全部分组；别的会话：默认开的几组', true, true],
      ['其他', everywhere, false, false],
      ['zz 分组', local, false, false],
      ['zz-h', local, false, false],
    ]);
    const placeTools = await rows<{ name: string; status: { text: string }; canOn: boolean; canOff: boolean }>(
      'tools-place',
    );
    expect(
      placeTools.map(r => [r.name, r.status.text, r.canOn, r.canOff]),
      '没有底时按所在的分组里有没有默认开的写',
    ).toEqual([
      ['zz_mixed', everywhere, true, true],
      ['zz_a', local, true, true],
      ['zz_b', local, true, true],
      ['zz_plain', everywhere, true, true],
      ['zz_place', everywhere, true, true],
      [OUTPUT, '随别的工具一起给', false, true],
    ]);
    expect(toSource(await act('groupOff', { rowKey: 'place:zz-g' }))).toEqual({
      status: 500,
      body: { error: '分组 zz-g 不能单独开关：这一层与上面都没写工具分组时先在「全部分组」选开或关' },
    });
    await act('groupOff', { rowKey: 'place:*' });
    expect(own({ layer: { scope: 'place', key: place } }, 'enabledToolGroups')).toEqual([]);
    await act('groupOn', { rowKey: 'global:*' });
    expect(own({ layer: { scope: 'global' } }, 'enabledToolGroups')).toEqual(['*']);
  });

  it('只为找工具的没有分组、随别的工具一起给：三个标签都写明，单独关照常', async () => {
    const { app, rows, act } = await start();
    await app.plugins.register(
      definePlugin({
        name: 'zz-find',
        uses: { tools },
        apply: ({ tools }) => void tools.use.register(spec('zz_find', { lookup: true })),
      }),
    );
    const found = async (component: string) =>
      (
        await rows<{ name: string; status: { text: string }; groups: string[]; canOn: boolean; canOff: boolean }>(
          component,
        )
      )
        .filter(r => r.name === 'zz_find')
        .map(r => [r.status.text, r.groups, r.canOn, r.canOff]);
    for (const component of ['tools-session', 'tools-place', 'tools-global']) {
      expect(await found(component), component).toEqual([['随别的工具一起给', [], false, true]]);
    }
    await act('toolOff', { rowKey: `session:${hashedName('zz_find', 'zz-find')}` });
    expect(await found('tools-session')).toEqual([['关，单独关', [], true, false]]);
  });

  it('恢复继承清掉本会话层的分组与开关；恢复默认清掉插件配置里的', async () => {
    const { act, own, sessions } = await start();
    await act('groupOff', { rowKey: 'session:zz-g' });
    await act('toolOff', { rowKey: `session:${alias('zz_a')}` });
    await act('inheritSession', {});
    expect([
      own({ sessionId: sessions.local }, 'enabledToolGroups'),
      own({ sessionId: sessions.local }, 'toolSwitches'),
    ]).toEqual([undefined, undefined]);
    await act('toolOff', { rowKey: `global:${alias('zz_a')}` });
    await act('resetGlobal', {});
    expect(own({ layer: { scope: 'global' } }, 'toolSwitches'), '回到默认的空表').toEqual({});
  });

  it('子会话只有本会话一层；按 id 留下的空记录与还没有场所记录的会话没有场所层', async () => {
    const { rows, act, sessions } = await start();
    expect(await rows('groups-place', sessions.child)).toEqual([]);
    expect(await rows('tools-global', sessions.child)).toEqual([]);
    expect((await rows('tools-session', sessions.child)).length).toBeGreaterThan(0);
    const noLayer = {
      status: 500,
      body: { error: '这个会话没有这一层：子会话只有本会话一层，按 id 留下的空记录与还没有场所记录的会话没有场所层' },
    };
    expect(toSource(await act('groupOn', { rowKey: 'global:*' }, sessions.child))).toEqual(noLayer);
    expect(toSource(await act('toolOff', { rowKey: `global:${alias('zz_a')}` }, sessions.child))).toEqual(noLayer);
    for (const sessionId of [sessions.unfiled, sessions.room]) {
      expect(await rows('tools-place', sessionId), sessionId).toEqual([]);
      expect((await rows('tools-global', sessionId)).length, sessionId).toBeGreaterThan(0);
    }
    expect(toSource(await act('inheritPlace', {}, sessions.room))).toEqual(noLayer);
  });

  it('写全局层落盘失败：动作照常成功，回执写明没写进配置文件', async () => {
    const { act } = await start({ save: true });
    const reply = await act('toolOff', { rowKey: `global:${alias('zz_a')}` });
    expect(reply.status).toBe(200);
    expect(String(toSource(replyOf(reply)))).toContain('EACCES');
  });

  it('设置变了、登记增减时推 invalidate', async () => {
    const { admin, pages, sessions, app } = await start();
    const page = { instance: TOOLS, pageKey: PAGE };
    let before = pages.invalidations.length;
    await admin.update({ sessionId: sessions.local }, { plugin: TOOLS, key: 'toolSwitches', value: { zz_a: 'off' } });
    expect(pages.invalidations.slice(before)).toContainEqual(page);
    before = pages.invalidations.length;
    await admin.update({ layer: { scope: 'global' } }, { plugin: TOOLS, key: 'toolSwitches', value: { zz_b: 'off' } });
    expect(pages.invalidations.slice(before), '全局层在宿主配置文档里').toContainEqual(page);
    before = pages.invalidations.length;
    await app.plugins.register(
      definePlugin({
        name: 'zz-groups',
        uses: { tools },
        apply: ({ tools }) => void tools.use.registerGroup({ name: 'zz-k', label: 'zz-k' }),
      }),
    );
    expect(pages.invalidations.slice(before), '分组登记').toContainEqual(page);
    before = pages.invalidations.length;
    await app.plugins.unload('zz-groups');
    expect(pages.invalidations.slice(before), '分组撤回').toContainEqual(page);
    before = pages.invalidations.length;
    await app.plugins.unload('zz-tools');
    expect(pages.invalidations.slice(before)).toContainEqual(page);
  });
});
