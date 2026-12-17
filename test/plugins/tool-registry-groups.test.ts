import { describe, expect, it } from 'vitest';
import type { RegisteredTool } from '../../packages/api-tools/src/index.js';
import { resolveText } from '../../packages/schema-i18n/src/index.js';
import { toolRequest } from '../fixtures/tool-call.js';
import { makeToolRegistry } from '../fixtures/tool-registry.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 分组过滤语义（getDefinitions、getSummaries 与 execute 同一判据）：一个工具命中 groups 里的一个分组时选上，'*' 为全部分组。
// 登记时没写分组的归进 other（「其他」，工具注册表自己登记的分组），和别的分组一样能开能关。只为找工具的（lookup）不归分组：
// 选上了别的工具时跟着给，一个别的工具都没选上时也不给。不给 selection 时按登记时声明了 byDefault 的分组列。
// ════════════════════════════════════════════════════════════

function world() {
  const registry = makeToolRegistry(silentLogger());
  const add = (name: string, extra: Partial<RegisteredTool> = {}) =>
    registry.register(
      {
        definition: {
          type: 'function',
          function: { name, description: name, parameters: { type: 'object', properties: {} } },
        },
        policy: { level: 0, confirm: false },
        handler: async () => `${name} 跑了`,
        ...extra,
      },
      'zz-owner',
      'zz-owner',
    );
  const definitions = (groups?: string[]) =>
    registry
      .getDefinitions(groups && { selection: { groups, switches: {} } })
      .map(d => d.function.name)
      .sort();
  const summaries = (groups?: string[]) =>
    registry
      .getSummaries(groups && { selection: { groups, switches: {} } })
      .map(s => s.name)
      .sort();
  const run = async (name: string, groups: string[]) =>
    (await registry.execute(name, {}, toolRequest({ sessionId: 's', selection: { groups, switches: {} } }))).content;
  return { registry, add, definitions, summaries, run };
}

describe('按分组过滤', () => {
  it('只给命中分组的；空列表一个都不给；不认识的分组不命中', () => {
    const { add, definitions, summaries } = world();
    add('plain');
    add('sys_a', { groups: ['system'] });
    add('skill_a', { groups: ['skills'] });
    expect(definitions([])).toEqual([]);
    expect(summaries([])).toEqual([]);
    expect(definitions(['system'])).toEqual(['sys_a']);
    expect(definitions(['system', 'skills'])).toEqual(['skill_a', 'sys_a']);
    expect(summaries(['skills'])).toEqual(['skill_a']);
    expect(definitions(['nope'])).toEqual([]);
  });

  it("'*' 为全部分组，含其他（可与具体组名混写）", () => {
    const { add, definitions, summaries } = world();
    add('plain');
    add('sys_a', { groups: ['system'] });
    expect(definitions(['*'])).toEqual(['plain', 'sys_a']);
    expect(definitions(['system', '*'])).toEqual(['plain', 'sys_a']);
    expect(summaries(['*'])).toEqual(['plain', 'sys_a']);
  });
});

describe('登记时没写分组的归进其他', () => {
  it('没写与写了空列表的都归进 other：开了它才给，没开时按名直调也不执行；登记与摘要上写着这个分组', async () => {
    const { registry, add, definitions, run } = world();
    add('plain');
    add('empty', { groups: [] });
    expect(definitions(['other'])).toEqual(['empty', 'plain']);
    expect(await run('plain', ['other'])).toBe('plain 跑了');
    expect(await run('plain', ['system'])).toContain('未找到');
    expect(registry.getAll().map(tool => tool.groups)).toEqual([['other'], ['other']]);
    expect(
      registry.getSummaries({ selection: { groups: ['other'], switches: {} } }).map(summary => summary.groups),
    ).toEqual([['other'], ['other']]);
  });

  it('其他是登记过的分组：有名字、概述与给模型的说明，默认开', () => {
    const other = world()
      .registry.getGroups()
      .find(group => group.name === 'other');
    expect(resolveText(other?.label as never, ['zh-CN'])).toBe('其他');
    expect(resolveText(other?.summary as never, ['zh-CN'])).toBe('插件没写分组的工具');
    expect(other?.description).toBeTruthy();
    expect(other?.byDefault).toBe(true);
  });

  it('权限守卫收到的分组也是它：权限组按 tool-group:other 能覆盖没写分组的工具', async () => {
    const { registry, add, run } = world();
    const seen: unknown[] = [];
    registry.setExecutionGuard(async ctx => {
      seen.push(ctx.toolGroups);
      return { ok: true };
    });
    add('plain');
    await run('plain', ['*']);
    expect(seen).toEqual([['other']]);
  });
});

describe('只为找工具的（lookup）随别的工具一起给', () => {
  it('不归分组；选上了别的工具时给，一个别的工具都没选上时不给、也不执行', async () => {
    const { registry, add, definitions, summaries, run } = world();
    add('zz_search', { lookup: true });
    add('sys_a', { groups: ['system'] });
    expect(registry.getAll().find(tool => tool.name === 'zz_search')?.groups).toEqual([]);
    expect(definitions(['system'])).toEqual(['sys_a', 'zz_search']);
    expect(summaries(['system'])).toEqual(['sys_a', 'zz_search']);
    expect(await run('zz_search', ['system'])).toBe('zz_search 跑了');
    expect(definitions([])).toEqual([]);
    expect(summaries([])).toEqual([]);
    expect(await run('zz_search', [])).toContain('未找到');
  });

  it('自己写了分组的照分组', () => {
    const { add, definitions } = world();
    add('zz_search', { lookup: true, groups: ['find'] });
    add('sys_a', { groups: ['system'] });
    expect(definitions(['system'])).toEqual(['sys_a']);
    expect(definitions(['system', 'find'])).toEqual(['sys_a', 'zz_search']);
  });

  it('单独开关照样管它：单独关掉的不给；单独开一个别的工具时它跟着给', () => {
    const { registry, add } = world();
    add('zz_search', { lookup: true });
    add('sys_a', { groups: ['system'] });
    const listed = (groups: string[], switches: Record<string, 'on' | 'off'>) =>
      registry.getDefinitions({ selection: { groups, switches } }).map(d => d.function.name);
    expect(listed(['system'], { zz_search: 'off' })).toEqual(['sys_a']);
    expect(listed([], { sys_a: 'on' })).toEqual(['zz_search', 'sys_a']);
    expect(listed([], { zz_search: 'on' })).toEqual([]);
  });
});

describe('默认开的分组', () => {
  it('不给 selection 时只列登记时声明了 byDefault 的分组里的；分组撤回后不再算', () => {
    const { registry, add, definitions, summaries } = world();
    add('plain');
    add('sys_a', { groups: ['system'] });
    add('media_a', { groups: ['media'] });
    registry.registerGroup({ name: 'system', label: '系统' }, 'zz-owner', 'zz-owner');
    const off = registry.registerGroup({ name: 'media', label: '媒体', byDefault: true }, 'zz-owner', 'zz-owner');
    expect(definitions()).toEqual(['media_a', 'plain']);
    expect(summaries()).toEqual(['media_a', 'plain']);
    off();
    expect(definitions()).toEqual(['plain']);
  });
});
