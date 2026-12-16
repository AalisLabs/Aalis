import { describe, expect, it, vi } from 'vitest';
import { llm } from '../../packages/api-llm/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { type RegisteredTool, tools } from '../../packages/api-tools/src/index.js';
import { App, provide, services } from '../../packages/core/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import userProfile from '../../packages/plugin-user-profile/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// user_profile_lookup：按 user_key，或按 platform + user_id 查一个用户的档案。
// ════════════════════════════════════════════════════════════

const TS = Date.UTC(2026, 0, 15, 8, 0, 0);

async function setup() {
  const app = new App({ logger: silentLogger() });
  await registerHubs(app);
  const host = app.bind({ provide, memory });
  host.provide.use(llm, { chat: async () => ({ content: '' }) } as never);
  const registered = new Map<string, Omit<RegisteredTool, 'pluginName'>>();
  const groupDescriptions: string[] = [];
  host.provide.use(tools, {
    register: (tool: Omit<RegisteredTool, 'pluginName'>) => {
      registered.set(tool.definition.function.name, tool);
      return () => {};
    },
    registerGroup: (group: { description: string }) => {
      groupDescriptions.push(group.description);
      return () => {};
    },
  } as never);
  await app.plugins.register(memoryInMemory, {});
  await app.plugins.register(userProfile, { extractEveryNMessages: 0 });
  if (app.plugins.getPlugin(userProfile.name)?.state !== 'active') throw new Error('user-profile 未激活');
  await host.memory.use.saveMetadata('user:profile', 'onebot:u1', {
    facts: [
      { id: 'f001', text: '喜欢养猫', category: '兴趣爱好', temporality: 'permanent', observedAt: TS, updatedAt: TS },
    ],
    relationScore: 12.5,
    interactionCount: 7,
    lastInteractionAt: TS,
    updatedAt: TS,
  });
  const lookup = registered.get('user_profile_lookup');
  if (!lookup) throw new Error('user_profile_lookup 未登记');
  const call = async (args: Record<string, unknown>) => JSON.parse(String(await lookup.handler(args, {} as never)));
  return { lookup, call, groupDescriptions, mem: app.bind({ services }).services.use.get(memory)!, app };
}

describe('plugin-user-profile: user_profile_lookup', () => {
  it('工具与分组的说明不写死机器人的名字（人设改名后模型读到的称呼照样一致）', async () => {
    const { lookup, groupDescriptions } = await setup();
    expect(groupDescriptions).toHaveLength(1);
    expect([lookup.definition.function.description, ...groupDescriptions].join('\n')).not.toContain('Aalis');
  });

  it('参数只有 user_key、platform、user_id 三个', async () => {
    const { lookup } = await setup();
    const parameters = lookup.definition.function.parameters as { properties: Record<string, unknown> };
    expect(Object.keys(parameters.properties)).toEqual(['user_key', 'platform', 'user_id']);
  });

  it('user_key 与组合参数都能查档案，同时给出时优先用去除首尾空白的 user_key', async () => {
    const { call } = await setup();
    const expected = {
      ok: true,
      userKey: 'onebot:u1',
      found: true,
      factCount: 1,
      relationScore: 12.5,
      interactionCount: 7,
      lastInteractionAt: TS,
      facts: expect.stringContaining('喜欢养猫'),
      relationSummary: '关系强度：12.5/100；累计互动：7 次。',
    };
    expect(await call({ user_key: 'onebot:u1' })).toEqual(expected);
    expect(await call({ user_key: ' onebot:u1 ', platform: 'onebot', user_id: 'u2' })).toEqual(expected);
    expect(await call({ platform: 'onebot', user_id: 'u1' })).toEqual(expected);
  });

  it('没给 user_key 也没给 platform + user_id：报错，不查任何档案', async () => {
    const { call } = await setup();
    for (const args of [{}, { platform: 'onebot' }, { self: true }]) {
      expect(await call(args), JSON.stringify(args)).toEqual({
        ok: false,
        error: '需提供 user_key 或 (platform + user_id)。',
      });
    }
  });
});

it('查询档案时区分读取失败和查无档案', async () => {
  const { app, call, mem } = await setup();
  try {
    vi.spyOn(mem, 'getMetadata').mockRejectedValueOnce(new Error('不可用'));
    expect(await call({ user_key: 'onebot:u1' })).toMatchObject({ ok: false, error: expect.stringContaining('读取') });
    expect(await call({ user_key: 'onebot:none' })).toMatchObject({ ok: true, found: false });
  } finally {
    await app.stop();
  }
});

it('查询只统计并展示有效事实，只剩过期近况时返回未找到', async () => {
  const { app, call, mem } = await setup();
  try {
    const expired = { id: 'f1', text: '出差中', temporality: 'temporary', observedAt: 1, updatedAt: 1 };
    const active = { id: 'f2', text: '喜欢猫', temporality: 'permanent', observedAt: 1, updatedAt: 1 };
    const lookup = () => call({ user_key: 'onebot:u1' });
    const second = { ...active, id: 'f3', text: '喜欢狗' };
    const job = { ...active, id: 'f4', category: '职业身份', text: '教师' };
    await mem.saveMetadata('user:profile', 'onebot:u1', { facts: [expired, active, second, job] });
    const result = await lookup();
    expect(result).toMatchObject({ found: true, factCount: 3 });
    for (const fact of [active, second, job]) expect(result.facts).toContain(fact.text);
    expect(result.facts).not.toContain('出差中');
    await mem.saveMetadata('user:profile', 'onebot:u1', { facts: [expired] });
    expect(await lookup()).toMatchObject({ ok: true, found: false });
  } finally {
    await app.stop();
  }
});
