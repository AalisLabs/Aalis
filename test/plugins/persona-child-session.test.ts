import { afterEach, describe, expect, it, vi } from 'vitest';
import { type HookContextMap, hooks } from '../../packages/api-hooks/src/index.js';
import { type PersonaService, persona } from '../../packages/api-persona/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { App, provide, services } from '../../packages/core/src/index.js';
import personaPlugin from '../../packages/plugin-persona/src/index.js';
import { modelContent } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 子会话（有父会话的会话）不带人设：系统提示里没有人设卡、会话级额外提示与结构化输出说明，易变上下文里没有上一轮状态，回复不经
// 结构化输出（不做结构化解析、不存状态）；时间与会话环境照旧。根会话照旧。会话管理是替身：child 的父会话是 root。易变上下文里的
// 当前时间按进程的时区写。
// ════════════════════════════════════════════════════════════

const CARD = [
  'name: 主卡',
  'description: <卡的描述>',
  'prompt: <卡的正文>',
  'outputFormat:',
  '  message:',
  '    description: 回复',
  '    reply: true',
  '  mood:',
  '    description: 心情',
  '',
].join('\n');

let app: App | undefined;
afterEach(async () => {
  await app?.stop();
  app = undefined;
});

async function boot() {
  app = new App({ logger: silentLogger() });
  await registerHubs(app);
  const host = app.bind({ provide, services, hooks });
  host.provide.use(storage, memoryStorage(new Map([['self:/persona/default.yaml', CARD]])));
  const sessions: Record<string, { id: string; parentId?: string }> = {
    root: { id: 'root' },
    child: { id: 'child', parentId: 'root' },
  };
  host.provide.use(sessionManager, { getSession: (id: string) => sessions[id] } as never);
  const extra = { systemPromptExtra: '<额外提示>' };
  await app.plugins.register(sessionValuesPlugin({ root: extra, child: extra }));
  await app.plugins.register(personaPlugin, { statePersistence: true, timeInjection: true });
  const svc = host.services.use.get(persona) as PersonaService;
  const reply = async (sessionId: string, content: string) => {
    const data: HookContextMap['agent:reply:before'] = { content, sessionId, platform: 'webui', attempt: 0 };
    await host.hooks.use.run('agent:reply:before', data);
    return data;
  };
  /** 在一轮里取易变上下文（会话环境按这一轮的会话） */
  const volatile = async (sessionId: string) => {
    let text = '';
    const message = { content: '<话>', sessionId, platform: 'webui' };
    await host.hooks.use.run('agent:turn:before', { turnId: 't', sessionId, inputs: [{ message }] }, async () => {
      text = svc.getVolatilePrompt?.({ sessionId, platform: 'webui' }) ?? '';
    });
    return text;
  };
  return { svc, reply, volatile };
}

describe('子会话不带人设', () => {
  it('系统提示：子会话里没有人设卡、额外提示与结构化输出说明，根会话照旧有', async () => {
    const { svc } = await boot();
    const root = svc.getSystemPrompt({ sessionId: 'root' });
    expect(root).toContain('<卡的正文>');
    expect(root).toContain('<额外提示>');
    expect(root).toContain('"message"');
    expect(svc.getSystemPrompt({ sessionId: 'child' })).toBe('');
  });

  it('子会话的回复不经结构化输出，根会话照旧经', async () => {
    const { svc } = await boot();
    expect(svc.hasStructuredOutput?.({ sessionId: 'child' })).toBe(false);
    expect(svc.hasStructuredOutput?.({ sessionId: 'root' })).toBe(true);
  });

  it('回复：子会话不做结构化解析、不存状态，易变上下文里没有上一轮状态，时间与会话环境照旧', async () => {
    const { reply, volatile } = await boot();
    const json = '{"message":"你好","mood":"<心情>"}';

    const child = await reply('child', json);
    expect(child.content, '子会话的回复原样交出').toBe(json);
    expect(child.rejection).toBeUndefined();
    expect((await reply('child', '纯文本')).rejection, '纯文本不判不合格').toBeUndefined();
    const childVolatile = await volatile('child');
    expect(childVolatile).toContain('当前时间');
    expect(childVolatile).toContain('# 当前会话环境');
    expect(childVolatile).not.toContain('上一轮的状态');

    expect((await reply('root', json)).content).toBe('你好');
    expect(await volatile('root')).toContain('mood: <心情>');
  });
});

describe('字段只适用于 owner 会话与房间', () => {
  it('四项的 appliesTo 不含子会话：子会话的设置行里不列，建子会话时不写下', () => {
    const schema = personaPlugin.configSchema as unknown as Record<string, { session?: { appliesTo?: string[] } }>;
    for (const key of ['persona', 'systemPromptExtra', 'disableOutputFormat', 'clientSideJsonRendering']) {
      expect(schema[key].session?.appliesTo, key).toEqual(['owner', 'room']);
    }
  });
});

describe('当前时间', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it.each([
    ['Asia/Tokyo', '2026/12/22周二 13:30:00（Asia/Tokyo GMT+9）', '(12/22 13:30) 在吗'],
    ['America/New_York', '2026/12/21周一 23:30:00（America/New_York GMT-5）', '(12/21 23:30) 在吗'],
  ])('按进程的时区写，与历史里每句话前的时间标注是同一个时刻：TZ 为 %s', async (tz, time, labelled) => {
    vi.stubEnv('TZ', tz);
    const now = Date.parse('2026-12-22T04:30:00Z');
    vi.useFakeTimers({ toFake: ['Date'], now });
    const { volatile } = await boot();
    expect(await volatile('root')).toContain(`当前时间：${time}`);
    expect(modelContent({ role: 'user', content: '在吗', timestamp: now }, now)).toBe(labelled);
  });
});
