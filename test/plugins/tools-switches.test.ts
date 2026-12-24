import { afterEach, describe, expect, it } from 'vitest';
import { hashedName } from '../../packages/api-authority/src/index.js';
import { type RegisteredTool, type ToolSelection, tools } from '../../packages/api-tools/src/index.js';
import type { App, Logger } from '../../packages/core/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { startSettings } from '../fixtures/session-settings.js';
import { toolRequest } from '../fixtures/tool-call.js';
import { makeToolRegistry } from '../fixtures/tool-registry.js';

// ════════════════════════════════════════════════════════════
// 单个工具的开关：按会话字段 toolSwitches（键写原名管所有同名的登记，写 alias 只管那一条，两条都写了时 alias 的为准；值 on 或
// off），与工具分组合成会话选的工具（ToolSelection）。一条登记选上与否：开关里有它的 alias 按 alias 那一项，否则有原名按原名
// 那一项，都没有按分组。列举面（清单、摘要）、执行面与近似名建议同一判据；四个后台任务工具也认开关。调用方不给 selection 时
// 只列默认开的分组里的工具，执行不过这道闸（MCP 服务端与工作流的 tool 节点）。
// ════════════════════════════════════════════════════════════

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => silent };
const TOOLS = '@aalis/plugin-tools';
const OWNER = { platform: 'onebot', userId: '<owner>' };
const TASK_TOOLS = ['background_list', 'background_output', 'background_wait', 'background_stop'];

const tool = (
  name: string,
  extra: Partial<Omit<RegisteredTool, 'pluginName' | 'definition' | 'handler'>> = {},
  reply = name,
): Omit<RegisteredTool, 'pluginName'> => ({
  definition: {
    type: 'function',
    function: { name, description: `${name} 的说明`, parameters: { type: 'object', properties: {} } },
  },
  handler: async () => reply,
  policy: { level: 0, confirm: false },
  ...extra,
});
const select = (groups: string[], switches: Record<string, 'on' | 'off'> = {}): ToolSelection => ({ groups, switches });
const call = (selection?: ToolSelection) => toolRequest({ sessionId: 's', platform: 'test', userId: 'u', selection });
const names = (defs: Array<{ function: { name: string } }>) => defs.map(d => d.function.name);

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

describe('一条登记选上与否', () => {
  function world() {
    const registry = makeToolRegistry(silent);
    registry.register(tool('zz_grouped', { groups: ['zz-g'] }), 'zz-a', 'zz-a');
    registry.register(tool('zz_plain'), 'zz-a', 'zz-a');
    const listed = (selection: ToolSelection) => ({
      definitions: names(registry.getDefinitions({ selection })),
      summaries: registry.getSummaries({ selection }).map(s => s.name),
    });
    return { registry, listed };
  }

  it('分组开着、单独关掉的不列，执行回「未找到」，与不存在的名字同一句', async () => {
    const { registry, listed } = world();
    const selection = select(['zz-g', 'other'], { zz_grouped: 'off' });
    expect(listed(selection)).toEqual({ definitions: ['zz_plain'], summaries: ['zz_plain'] });
    const closed = await registry.execute('zz_grouped', {}, call(selection));
    const missing = await registry.execute('zz_missing', {}, call(selection));
    expect(JSON.parse(closed.content).error).toContain('工具「zz_grouped」未找到');
    expect(closed.content).toBe(missing.content.replace('zz_missing', 'zz_grouped'));
  });

  it('分组没开、单独开的列出来，能执行', async () => {
    const { registry, listed } = world();
    const selection = select([], { zz_grouped: 'on' });
    expect(listed(selection).definitions).toEqual(['zz_grouped']);
    expect((await registry.execute('zz_grouped', {}, call(selection))).content).toBe('zz_grouped');
  });

  it('原名那一项管同名的每一条，含露出 alias 的；alias 那一项只管那一条；两项都写了时 alias 的为准', async () => {
    const registry = makeToolRegistry(silent);
    registry.register(tool('same', {}, '来自 a'), 'zz-a', 'zz-a');
    registry.register(tool('same', {}, '来自 b'), 'zz-b', 'zz-b');
    const aliasA = hashedName('same', 'zz-a');
    const aliasB = hashedName('same', 'zz-b');
    const listed = (switches: Record<string, 'on' | 'off'>) =>
      names(registry.getDefinitions({ selection: select(['*'], switches) }));
    expect(listed({})).toEqual(['same', aliasB]);
    expect(listed({ same: 'off' })).toEqual([]);
    expect(listed({ [aliasB]: 'off' })).toEqual(['same']);
    expect(listed({ [aliasA]: 'off' })).toEqual([aliasB]);
    expect(listed({ same: 'off', [aliasB]: 'on' })).toEqual([aliasB]);
    const selection = select(['*'], { same: 'off', [aliasB]: 'on' });
    expect(JSON.parse((await registry.execute('same', {}, call(selection))).content).error).toContain('未找到');
    expect((await registry.execute(aliasB, {}, call(selection))).content).toBe('来自 b');
  });

  it('开关里没写的名字按分组判：与对象原型上的键同名的工具（constructor、toString）不被当成写了', () => {
    const registry = makeToolRegistry(silent);
    registry.register(tool('constructor', { groups: ['zz-g'] }), 'zz-a', 'zz-a');
    registry.register(tool('toString', { groups: ['zz-g'] }), 'zz-a', 'zz-a');
    expect(names(registry.getDefinitions({ selection: select(['*']) }))).toEqual(['constructor', 'toString']);
  });

  it('近似名建议不念单独关掉的名字', async () => {
    const { registry } = world();
    const res = await registry.execute('zz_group', {}, call(select(['zz-g'], { zz_grouped: 'off' })));
    expect(res.content).toContain('未找到');
    expect(res.content).not.toContain('zz_grouped');
  });

  it('调用方不给 selection 时列举只给默认开的分组里的工具，执行不过这道闸', async () => {
    const { registry } = world();
    expect(names(registry.getDefinitions())).toEqual(['zz_plain']);
    expect((await registry.execute('zz_grouped', {}, call())).content).toBe('zz_grouped');
  });
});

describe('四个后台任务工具', () => {
  function world() {
    const registry = makeToolRegistry(silent);
    registry.register(tool('zz_slow', { groups: ['zz-g'], background: {} }), 'zz-a', 'zz-a');
    registry.register(tool('zz_plain'), 'zz-a', 'zz-a');
    return registry;
  }

  it('可转后台的工具都被单独关掉时不出现，也不能执行', async () => {
    const registry = world();
    const selection = select(['*'], { zz_slow: 'off' });
    expect(names(registry.getDefinitions({ selection }))).toEqual(['zz_plain']);
    const res = await registry.execute('background_list', {}, call(selection));
    expect(JSON.parse(res.content).error).toContain('未找到');
  });

  it('单独关掉其中一个只少它一个，执行它回「未找到」', async () => {
    const registry = world();
    const selection = select(['*'], { background_wait: 'off' });
    expect(names(registry.getDefinitions({ selection }))).toEqual([
      'zz_slow',
      'zz_plain',
      ...TASK_TOOLS.filter(name => name !== 'background_wait'),
    ]);
    const res = await registry.execute('background_wait', { taskId: '<任务>' }, call(selection));
    expect(JSON.parse(res.content).error).toContain('未找到');
    expect(JSON.parse((await registry.execute('background_list', {}, call(selection))).content).tasks).toEqual([]);
  });
});

describe('按会话的开关字段与 selectionOf', () => {
  it('写在工具注册表的 configSchema 上：键值表、默认空表、收进高级、只有 owner 能改', () => {
    const field = (toolsPlugin.configSchema as unknown as Record<string, Record<string, unknown>>).toolSwitches;
    expect(field).toMatchObject({ type: 'map', default: {}, session: { prominence: 'advanced' } });
    expect((field.session as { minLevel?: number }).minLevel).toBeUndefined();
  });

  it('哪一层都没设时开关是空表、分组按会话从哪里建的算；写了的层按那一层；取值不是 on 或 off 的写不进去', async () => {
    const started = await startSettings({ fields: [toolsPlugin], owners: [OWNER] });
    apps.push(started.app);
    const { sm, admin } = started;
    const registry = started.app.bind({ tools }).tools.use;
    const local = await sm.createSession({ name: '本机会话' }, { createdFrom: 'webui' });
    expect(registry.selectionOf(local.id, 'webui')).toEqual({ groups: ['*'], switches: {} });
    await admin.update({ sessionId: local.id }, { plugin: TOOLS, key: 'toolSwitches', value: { zz_x: 'off' } });
    expect(registry.selectionOf(local.id, 'webui')).toEqual({ groups: ['*'], switches: { zz_x: 'off' } });
    await expect(
      admin.update({ sessionId: local.id }, { plugin: TOOLS, key: 'toolSwitches', value: { zz_x: 'maybe' } }),
    ).rejects.toThrow();
  });

  /** 全局关着 zz_x，工具分组全开；cli 平台档的开关直接写成给的值。交出在 cli 里用的会话选的工具 */
  async function platformSwitches(value: unknown) {
    const started = await startSettings({
      doc: {
        plugins: { [TOOLS]: { enabledToolGroups: ['*'], toolSwitches: { zz_x: 'off' } } },
        sessionConfig: { platforms: { cli: { [TOOLS]: { toolSwitches: value } } } },
      },
      fields: [toolsPlugin],
    });
    apps.push(started.app);
    const local = await started.sm.createSession({ name: '本机会话' }, { createdFrom: 'webui' });
    const registry = started.app.bind({ tools }).tools.use;
    expect(registry.selectionOf(local.id, 'webui')).toEqual({ groups: ['*'], switches: { zz_x: 'off' } });
    return { ...started, registry, local };
  }

  it('一层里不是 on 的取值都按 off 算并告警，不落回下一层；写成 on 的照开', async () => {
    const { registry, local, warns } = await platformSwitches({ zz_x: 'no', zz_y: true, zz_z: 'on' });
    expect(registry.selectionOf(local.id, 'cli')).toEqual({
      groups: ['*'],
      switches: { zz_x: 'off', zz_y: 'off', zz_z: 'on' },
    });
    expect(warns.some(line => line.includes('toolSwitches') && line.includes('按拒绝处理'))).toBe(true);
  });

  it.each([
    ['字符串', 'zz_x'],
    ['列表', ['zz_x']],
  ])('整份写成%s、不是映射时按一个工具都不开', async (_case, value) => {
    const { registry, local } = await platformSwitches(value);
    expect(registry.selectionOf(local.id, 'cli')).toEqual({ groups: [], switches: {} });
    registry.register(tool('zz_find', { groups: [] }));
    registry.register(tool('zz_plain'));
    const listed = (platform: string) =>
      names(registry.getDefinitions({ selection: registry.selectionOf(local.id, platform), sessionId: local.id }));
    expect(listed('cli')).toEqual([]);
    expect(listed('webui')).toEqual(['zz_find', 'zz_plain', 'background_output']);
  });
});
