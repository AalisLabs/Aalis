import { afterEach, describe, expect, it } from 'vitest';
import { tools } from '../../packages/api-tools/src/index.js';
import { type App, definePlugin } from '../../packages/core/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { resolveText } from '../../packages/schema-i18n/src/index.js';
import { hostedApp, registerFromDoc } from '../fixtures/app.js';
import { registerHubs } from '../fixtures/hubs.js';
import { storedRoom } from '../fixtures/rooms.js';
import { sessionValuesPlugin, startSettings } from '../fixtures/session-settings.js';

// ════════════════════════════════════════════════════════════
// 工具分组是工具注册表的按会话字段 enabledToolGroups，只有 owner 能改。ToolService.selectionOf(sessionId, platform) 的 groups
// 是这个会话的生效值，platform 是入口平台，只对没有出生平台的会话起作用。
// 哪一层都没设（生效值是 undefined）时按会话从哪里建的算：根会话（子会话取根会话的）带创建来源，即在本机的 WebUI 或终端
// 建的，开全部分组；其余只开登记时声明了 byDefault 的几组，包括聊天平台的群与私聊（对端是 owner 的私聊也一样）和内部会话。不判 owner：
// 为了 owner 全开，owner 默认用什么工具就看不出来。会话管理缺席时也只开这几组。显式写的 []（任何一层）是一组不开。这时的值作为
// 字段的 actual 交给会话设置：会话的行上写「此刻：全部分组」或这几组的名字，编辑从它开始，建子会话时写下父会话此刻的这个值；按层
// 取的行没有 actual。
// ════════════════════════════════════════════════════════════

const TOOLS = '@aalis/plugin-tools';
const OWNER_QQ = '99999';
const OWNER = { platform: 'onebot', userId: OWNER_QQ };
const GROUP = 'onebot:10000:group:20001';
const OWNER_DM = `onebot:10000:private:${OWNER_QQ}`;
const OTHER_DM = 'onebot:10000:private:30001';
/** 哪一层都没设、不在本机建的会话开的几组：登记时声明了 byDefault 的，工具注册表自己的「其他」与下面登记的 zz-media */
const BY_DEFAULT = ['zz-media', 'other'];
/** 登记一个声明了 byDefault 的分组与一个没声明的；instanceId 排在工具注册表自己的前面 */
const GROUPS = definePlugin({
  name: '@aalis/a-zz-groups',
  uses: { tools },
  apply({ tools }) {
    tools.use.registerGroup({ name: 'zz-media', label: '媒体', byDefault: true });
    tools.use.registerGroup({ name: 'zz-system', label: '系统' });
  },
});
const ROOMS = Object.fromEntries([GROUP, OWNER_DM, OTHER_DM].map(id => [id, storedRoom(id)]));

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

describe('工具分组字段', () => {
  it('写在工具注册表的 configSchema 上：多选、可自填、没有作者默认（没设时的含义写在 unset）、各种会话都适用、只有 owner 能改', () => {
    const field = (toolsPlugin.configSchema as unknown as Record<string, Record<string, unknown>>).enabledToolGroups;
    expect(field).toMatchObject({
      type: 'multiselect',
      dynamicOptions: 'toolGroups',
      allowCustom: true,
      session: { prominence: 'common', order: 30 },
    });
    expect('default' in field).toBe(false);
    const session = field.session as { appliesTo?: unknown; minLevel?: number; unset?: unknown };
    expect([session.appliesTo, session.minLevel]).toEqual([undefined, undefined]);
    expect(resolveText(session.unset as never, ['zh-CN'])).toBe(
      '在本机（WebUI、终端）建的会话：全部分组；别的会话：默认开的几组',
    );
  });
});

describe('selectionOf 的分组', () => {
  it('按会话取生效值：本会话层压过平台档；没有出生平台的会话按入口平台选平台档', async () => {
    const { app, sm, admin } = await startSettings({
      doc: { sessionConfig: { platforms: { cli: { [TOOLS]: { enabledToolGroups: ['system'] } } } } },
      fields: [toolsPlugin],
      owners: [OWNER],
    });
    apps.push(app);
    const registry = app.bind({ tools }).tools.use;
    const owner = await sm.createSession({ name: '本机会话' }, { createdFrom: 'webui' });
    expect(registry.selectionOf(owner.id, 'cli').groups).toEqual(['system']);
    await admin.update({ sessionId: owner.id }, { plugin: TOOLS, key: 'enabledToolGroups', value: ['web'] });
    expect(registry.selectionOf(owner.id, 'cli').groups).toEqual(['web']);
  });
});

describe('认不出的分组', () => {
  it.each([
    ['单个字符串', 'zz-media'],
    ['夹着不是名字的列表', ['zz-media', { name: 'zz-system' }]],
  ])('平台类型档写成%s：按一组不开，不落回全局的全部分组，也不按没设处理', async (_case, value) => {
    const { app, warns } = await startSettings({
      doc: {
        plugins: { [TOOLS]: { enabledToolGroups: ['*'] } },
        sessionConfig: { platforms: { onebot: { [TOOLS]: { enabledToolGroups: value } } } },
      },
      fields: [toolsPlugin, GROUPS],
      stored: ROOMS,
      owners: [OWNER],
    });
    apps.push(app);
    const registry = app.bind({ tools }).tools.use;
    expect(registry.selectionOf(GROUP, 'onebot').groups).toEqual([]);
    expect(warns.some(line => line.includes('enabledToolGroups') && line.includes('按拒绝处理'))).toBe(true);
  });

  it('全局写坏：插件照常激活，按一组不开', async () => {
    const { app } = await startSettings({
      doc: { plugins: { [TOOLS]: { enabledToolGroups: '*' } } },
      fields: [toolsPlugin, GROUPS],
      stored: ROOMS,
      owners: [OWNER],
    });
    apps.push(app);
    expect(app.bind({ tools }).tools.use.selectionOf(GROUP, 'onebot').groups).toEqual([]);
  });

  it('从写坏的会话建子会话：照抄坏值，子会话里同样一组不开', async () => {
    const { app, sm, admin } = await startSettings({
      fields: [toolsPlugin, GROUPS],
      stored: {
        [GROUP]: {
          ...storedRoom(GROUP),
          metadata: { 'session-settings': { values: [{ plugin: TOOLS, key: 'enabledToolGroups', value: '*' }] } },
        },
      },
      owners: [OWNER],
    });
    apps.push(app);
    const registry = app.bind({ tools }).tools.use;
    expect(registry.selectionOf(GROUP, 'onebot').groups).toEqual([]);
    const child = await sm.createChildSession(GROUP, { metadata: admin.childMetadata(GROUP, { platform: 'onebot' }) });
    expect(registry.selectionOf(child.id, 'onebot').groups).toEqual([]);
  });
});

describe('哪一层都没设：按会话从哪里建的算', () => {
  /** 权限服务在场、认得 owner：它在不在都不影响这条规则 */
  async function start() {
    const started = await startSettings({ fields: [toolsPlugin, GROUPS], stored: ROOMS, owners: [OWNER] });
    apps.push(started.app);
    return { ...started, registry: started.app.bind({ tools }).tools.use };
  }

  it('在 WebUI 或别的审批面建的根会话开全部分组，它们的子会话也开', async () => {
    const { sm, registry } = await start();
    const webui = await sm.createSession({ name: 'w' }, { createdFrom: 'webui' });
    const other = await sm.createSession({ name: 'o' }, { createdFrom: '<别的审批面>' });
    expect(registry.selectionOf(webui.id, 'webui').groups).toEqual(['*']);
    expect(registry.selectionOf(other.id, 'webui').groups).toEqual(['*']);
    expect(registry.selectionOf((await sm.createChildSession(webui.id, {})).id, 'webui').groups).toEqual(['*']);
    expect(registry.selectionOf((await sm.createChildSession(other.id, {})).id, 'webui').groups).toEqual(['*']);
  });

  it('会话的行上带此刻实际在用的值：本机建的是全部分组，聊天平台的写出默认开的几组；按层取的行没有', async () => {
    const { sm, admin } = await start();
    const webui = await sm.createSession({ name: 'w' }, { createdFrom: 'webui' });
    const actual = (target: Parameters<typeof admin.rows>[0]) => {
      const found = admin.rows(target).find(r => r.plugin === TOOLS && r.key === 'enabledToolGroups')?.actual;
      return found && { value: found.value, label: resolveText(found.label as never, ['zh-CN']) };
    };
    expect(actual({ sessionId: webui.id, at: { platform: 'webui' } })).toEqual({ value: ['*'], label: '全部分组' });
    expect(actual({ sessionId: GROUP, at: { platform: 'onebot' } })).toEqual({
      value: BY_DEFAULT,
      label: '媒体、其他',
    });
    expect(actual({ layer: { scope: 'platform', platform: 'webui' } })).toBeUndefined();
    await admin.update({ sessionId: webui.id }, { plugin: TOOLS, key: 'enabledToolGroups', value: ['web'] });
    expect(actual({ sessionId: webui.id, at: { platform: 'webui' } }), '设了就没有').toBeUndefined();
  });

  it('子会话建立时写下父会话的生效值：父会话没设工具分组时写下它此刻实际在用的值', async () => {
    const { sm, admin, registry } = await start();
    const webui = await sm.createSession({ name: 'w' }, { createdFrom: 'webui' });
    const metadata = admin.childMetadata(webui.id, { platform: 'webui' });
    const written = (metadata['session-settings'] as { values: Array<{ plugin: string; key: string; value: unknown }> })
      .values;
    expect(written.filter(entry => entry.plugin === TOOLS)).toEqual([
      { plugin: TOOLS, key: 'enabledToolGroups', value: ['*'] },
      { plugin: TOOLS, key: 'toolSwitches', value: {} },
    ]);
    const child = await sm.createChildSession(webui.id, { metadata });
    expect(registry.selectionOf(child.id, 'webui').groups).toEqual(['*']);
  });

  it('聊天平台的群只开默认的几组，群的子会话也一样', async () => {
    const { sm, registry } = await start();
    expect(registry.selectionOf(GROUP, 'onebot').groups).toEqual(BY_DEFAULT);
    expect(registry.selectionOf((await sm.createChildSession(GROUP, {})).id, 'onebot').groups).toEqual(BY_DEFAULT);
  });

  it('聊天平台的私聊只开默认的几组：对端是 owner 的也一样', async () => {
    const { registry } = await start();
    expect(registry.selectionOf(OWNER_DM, 'onebot').groups).toEqual(BY_DEFAULT);
    expect(registry.selectionOf(OTHER_DM, 'onebot').groups).toEqual(BY_DEFAULT);
  });

  it('内部会话（工作流、定时任务、mcp-server、按 id 兜底建档的）只开默认的几组', async () => {
    const { sm, registry } = await start();
    for (const id of ['workflow::daily', 'scheduler:zz-job', 'mcp:zz-client', 'zz-unfiled']) {
      await sm.ensureSession(id);
      expect(registry.selectionOf(id, 'webui').groups, id).toEqual(BY_DEFAULT);
    }
  });

  it('显式写的 []（本会话层或平台档）是一组不开，与没设分开', async () => {
    const { sm, admin, registry } = await start();
    const webui = await sm.createSession({ name: 'w' }, { createdFrom: 'webui' });
    await admin.update({ sessionId: webui.id }, { plugin: TOOLS, key: 'enabledToolGroups', value: [] });
    expect(registry.selectionOf(webui.id, 'webui').groups).toEqual([]);
    await admin.update({ sessionId: webui.id }, { plugin: TOOLS, key: 'enabledToolGroups', value: null });
    expect(registry.selectionOf(webui.id, 'webui').groups).toEqual(['*']);
    await admin.update(
      { layer: { scope: 'platform', platform: 'webui' } },
      { plugin: TOOLS, key: 'enabledToolGroups', value: [] },
    );
    expect(registry.selectionOf(webui.id, 'webui').groups).toEqual([]);
  });

  it('会话管理缺席时只开默认的几组（会话设置由不需要会话管理的一方提供）', async () => {
    const { app, store } = hostedApp({});
    apps.push(app);
    await registerHubs(app);
    // 工具注册表必需会话设置；第一方的会话设置又必需会话管理，这里换成不需要它的替身
    await app.plugins.register(sessionValuesPlugin({}));
    await registerFromDoc(app, store, toolsPlugin);
    expect(app.bind({ tools }).tools.use.selectionOf('<任意会话>', 'webui').groups).toEqual(['other']);
  });
});
