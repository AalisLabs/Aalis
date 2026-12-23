import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {} from '../../packages/api-agent/src/index.js';
import { type HookContextMap, hooks } from '../../packages/api-hooks/src/index.js';
import { type PersonaService, persona } from '../../packages/api-persona/src/index.js';
import { App, services } from '../../packages/core/src/index.js';
import personaPlugin from '../../packages/plugin-persona/src/index.js';
import storageLocal from '../../packages/plugin-storage-local/src/index.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { HUB_PLUGINS } from '../fixtures/hubs.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 人设插件的四项按会话设置（人设、额外提示、不用结构化输出、客户端渲染 JSON）：字段写在人设插件的 configSchema 上，人设
// 服务按调用方给的会话（{ sessionId, platform }）经读取器自己解析，不再由调用方传值。客户端渲染 JSON 有三档：按角色卡、开、关。
// 回复的结构化解析（agent:reply:before）、回复经不经结构化输出与注入哪些上一轮的状态同样按会话取。会话的设置由会话设置的替身给。
// ════════════════════════════════════════════════════════════

/** 带结构化输出的卡，clientSide 为卡上的「客户端渲染 JSON」，states 为回复之外的字段 */
const formatCard = (name: string, { clientSide, states = [] }: { clientSide?: boolean; states?: string[] } = {}) =>
  [
    `name: ${name}`,
    'description: d',
    `prompt: ${name} 正文`,
    ...(clientSide === undefined ? [] : [`clientSideJsonRendering: ${clientSide}`]),
    'outputFormat:',
    '  message:',
    '    description: 回复',
    '    reply: true',
    ...states.flatMap(state => [`  ${state}:`, '    description: d']),
    '',
  ].join('\n');

let base: string | undefined;
let app: App | undefined;
afterEach(async () => {
  await app?.stop();
  app = undefined;
  if (base) rmSync(base, { recursive: true, force: true });
  base = undefined;
});

async function boot(sessions: Record<string, Record<string, unknown>>, config: Record<string, unknown> = {}) {
  base = mkdtempSync(join(tmpdir(), 'aalis-persona-fields-'));
  const dir = join(base, 'self', 'persona');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'default.yaml'), formatCard('主卡'));
  writeFileSync(join(dir, 'client.yaml'), formatCard('客户端卡', { clientSide: true }));
  writeFileSync(join(dir, 'both.yaml'), formatCard('两项状态的卡', { states: ['mood', 'place'] }));
  writeFileSync(join(dir, 'mood.yaml'), formatCard('一项状态的卡', { states: ['energy', 'mood'] }));
  writeFileSync(join(dir, 'answer.yaml'), formatCard('回复字段叫别的名字的卡').replace('  message:', '  answer:'));
  writeFileSync(join(dir, 'bare.yaml'), ['name: 无格式卡', 'description: d', 'prompt: 无格式卡 正文', ''].join('\n'));
  app = new App({ logger: silentLogger() });
  provideHostPaths(app, base);
  await Promise.all([
    ...HUB_PLUGINS.map(definition => app!.plugins.register(definition)),
    app.plugins.register(sessionValuesPlugin(sessions)),
    app.plugins.register(storageLocal),
  ]);
  // 存储已发布再登记 persona：它激活完各张卡都已载入
  await app.plugins.register(personaPlugin, { timeInjection: false, ...config });
  expect(app.plugins.getPlugin(personaPlugin.name)?.state).toBe('active');
  const host = app.bind({ services, hooks });
  const svc = host.services.use.get(persona) as PersonaService;
  /** 解开一版回复，函数照 agent 的做法向人设服务取；回并好的数据：agent 拿到的正文与要不要重试 */
  const reply = async (sessionId: string, content: string, read = svc.getReplyReader?.({ sessionId })) => {
    const data: HookContextMap['agent:reply:before'] = { content, sessionId };
    return Object.assign(data, read?.(content));
  };
  /** 在这个会话的一轮里跑 */
  const inTurn = (sessionId: string, run: () => Promise<void>) => {
    const message = { content: '<话>', sessionId, platform: 'webui' };
    return host.hooks.use.run('agent:turn:before', { turnId: 't', sessionId, inputs: [{ message }] }, run);
  };
  /** 在一轮里取易变上下文，回其中「上一轮的状态」的各项，没有这一段时回 undefined */
  const lastState = async (sessionId: string) => {
    let text = '';
    await inTurn(sessionId, async () => {
      text = svc.getVolatilePrompt?.({ sessionId, platform: 'webui' }) ?? '';
    });
    const section = text.split('# 你上一轮的状态\n')[1];
    return section?.split('\n').filter(line => /^\w+: /.test(line));
  };
  /** 清 persona 类型的状态（`/clear -t persona`），不给会话即全部会话 */
  const clear = async (sessionId?: string) => {
    const data: HookContextMap['memory:clear'] = {
      scope: sessionId === undefined ? 'all' : 'session',
      types: ['persona'],
      sessionId,
      results: [],
    };
    await host.hooks.use.run('memory:clear', data, async () => {});
    expect(data.results).toMatchObject([{ type: 'persona', success: true }]);
  };
  return { svc, reply, inTurn, lastState, clear };
}

describe('字段声明', () => {
  it('四项写在人设插件的 configSchema 上，可按会话覆盖', () => {
    const schema = personaPlugin.configSchema as unknown as Record<string, Record<string, unknown>>;
    expect(schema.persona).toMatchObject({
      type: 'select',
      dynamicOptions: 'persona',
      allowCustom: true,
      default: 'default',
      session: { prominence: 'common', order: 10, minLevel: 1 },
    });
    expect(schema.systemPromptExtra).toMatchObject({
      type: 'textarea',
      default: '',
      session: { prominence: 'common', order: 40 },
    });
    expect(schema.disableOutputFormat).toMatchObject({
      type: 'boolean',
      default: false,
      session: { prominence: 'advanced' },
    });
    expect(schema.clientSideJsonRendering).toMatchObject({
      type: 'select',
      default: 'card',
      session: { prominence: 'advanced' },
    });
    expect((schema.clientSideJsonRendering.options as Array<{ value: string }>).map(o => o.value)).toEqual([
      'card',
      'on',
      'off',
    ]);
    for (const key of ['systemPromptExtra', 'disableOutputFormat', 'clientSideJsonRendering']) {
      expect((schema[key].session as { minLevel?: number }).minLevel, `${key} 只有 owner 能改`).toBeUndefined();
    }
  });
});

describe('人设服务按会话解析', () => {
  it('人设、额外提示与不用结构化输出按调用方给的会话取，别的会话照旧', async () => {
    const { svc, reply } = await boot({
      card: { persona: 'client' },
      extra: { systemPromptExtra: '  只用英文回答。  ' },
      plain: { disableOutputFormat: true },
    });
    expect(svc.getPersonaName({ sessionId: 'card' })).toBe('客户端卡');
    expect(svc.getPersonaName({ sessionId: 'other' })).toBe('主卡');
    expect(svc.getSystemPrompt({ sessionId: 'extra' })).toContain('主卡 正文\n\n只用英文回答。');
    expect(svc.getSystemPrompt({ sessionId: 'other' })).not.toContain('只用英文回答');
    expect(svc.getSystemPrompt({ sessionId: 'plain' })).not.toContain('"message"');
    expect(svc.getSystemPrompt({ sessionId: 'other' })).toContain('"message"');
    // 回复钩子同样按会话：不用结构化输出的会话不按格式解析，纯文本照旧交出、不判不合格
    const plain = await reply('plain', '你好');
    expect(plain.content).toBe('你好');
    expect(plain.rejection).toBeUndefined();
    expect((await reply('other', '你好')).rejection).toBeDefined();
  });

  it('回复经不经结构化输出按会话答：卡有输出格式、这个会话没关掉的经；关掉的、卡没有输出格式的不经', async () => {
    const { svc } = await boot({ plain: { disableOutputFormat: true }, bare: { persona: 'bare' } });
    expect(svc.getReplyReader?.({ sessionId: 'other' })).toBeDefined();
    expect(svc.getReplyReader?.({ sessionId: 'plain' })).toBeUndefined();
    expect(svc.getReplyReader?.({ sessionId: 'bare' })).toBeUndefined();
  });

  const envelope = '{"message":"你好"}';
  it.each([
    ['从有格式的换成没有的', { persona: 'default' }, { persona: 'bare' }, envelope, envelope],
    ['从没有格式的换成有的', { persona: 'bare' }, { persona: 'default' }, '你好', '你好'],
    ['换成回复字段叫别的名字的', { persona: 'default' }, { persona: 'answer' }, envelope, envelope],
    ['换成客户端渲染的', { persona: 'default' }, { persona: 'client' }, envelope, envelope],
    ['把客户端渲染改成开', {}, { clientSideJsonRendering: 'on' }, envelope, envelope],
  ])('取了解开的函数之后换了卡、改了设置（%s），插件重载过也一样：仍按取的那一刻的格式解，再取的按新的', async (_name, before, after, content, next) => {
    const sessions: Record<string, Record<string, unknown>> = { s: before };
    const { svc, reply } = await boot(sessions);
    const read = svc.getReplyReader?.({ sessionId: 's' });
    const check = async () => {
      expect({ content, ...read?.(content) }.content).toBe('你好');
    };
    sessions.s = after;
    await check();
    await app!.plugins.reload(personaPlugin.name);
    await check();
    const reloaded = app!.bind({ services }).services.use.get(persona) as PersonaService;
    expect((await reply('s', envelope, reloaded.getReplyReader?.({ sessionId: 's' }))).content).toBe(next);
  });

  it('客户端渲染 JSON 三档：按角色卡、开、关', async () => {
    const { reply } = await boot({
      cardOn: { persona: 'client' },
      cardOff: { persona: 'client', clientSideJsonRendering: 'off' },
      forcedOn: { clientSideJsonRendering: 'on' },
    });
    const json = '{"message":"你好"}';
    expect((await reply('cardOn', json)).content, '按角色卡：卡上开，整串 JSON 留给客户端').toBe(json);
    expect((await reply('plainCard', json)).content, '按角色卡：卡上没写，取出回复字段').toBe('你好');
    expect((await reply('cardOff', json)).content, '关：取出回复字段').toBe('你好');
    expect((await reply('forcedOn', json)).content, '开：整串 JSON 留给客户端').toBe(json);
  });

  it('上一轮的状态按会话此刻的输出格式注入：没有格式就不注入，有格式只写它声明的字段；存着的那份不动', async () => {
    const sessions: Record<string, Record<string, unknown>> = { s: { persona: 'both' } };
    const { reply, lastState } = await boot(sessions, { statePersistence: true });
    await reply('s', '{"message":"好","mood":"开心","place":"家里"}');
    const saved = ['mood: 开心', 'place: 家里'];
    expect(await lastState('s')).toEqual(saved);
    expect(await lastState('other'), '别的会话没有').toBeUndefined();

    sessions.s = { persona: 'bare' };
    expect(await lastState('s'), '卡没有输出格式').toBeUndefined();
    sessions.s = { persona: 'both', disableOutputFormat: true };
    expect(await lastState('s'), '不用结构化输出').toBeUndefined();
    sessions.s = { persona: 'mood' };
    expect(await lastState('s'), '只写这张卡声明的').toEqual(['mood: 开心']);
    sessions.s = { persona: 'default' };
    expect(await lastState('s'), '这张卡一项也没声明').toBeUndefined();
    sessions.s = { persona: 'both' };
    expect(await lastState('s')).toEqual(saved);
  });
});

describe('清空角色状态', () => {
  const said = (mood: string) => JSON.stringify({ message: '好', mood, place: '家里' });

  it.each([
    ['这个会话的', 's'],
    ['全部会话的', undefined],
  ])('一轮进行中清%s：这一轮收尾时交出的状态不再存，下一轮的照常存', async (_, target) => {
    const { svc, reply, lastState, clear } = await boot({ s: { persona: 'both' } }, { statePersistence: true });
    await reply('s', said('开心'));
    const running = svc.getReplyReader?.({ sessionId: 's' });
    await clear(target);
    expect((await reply('s', said('生气'), running)).content, '回复照常解开').toBe('好');
    expect(await lastState('s')).toBeUndefined();

    await reply('s', said('平静'));
    expect(await lastState('s')).toEqual(['mood: 平静', 'place: 家里']);
  });

  it('还没存过状态的会话，第一轮进行中清：这一轮的状态同样不存', async () => {
    const { svc, reply, lastState, clear } = await boot({ s: { persona: 'both' } }, { statePersistence: true });
    const running = svc.getReplyReader?.({ sessionId: 's' });
    await clear('s');
    await reply('s', said('生气'), running);
    expect(await lastState('s')).toBeUndefined();
  });

  it('清别的会话不影响这一轮：几版回复都存，留最后一版的', async () => {
    const { svc, reply, lastState, clear } = await boot({ s: { persona: 'both' } }, { statePersistence: true });
    const running = svc.getReplyReader?.({ sessionId: 's' });
    await reply('s', said('开心'), running);
    await clear('other');
    await reply('s', said('生气'), running);
    expect(await lastState('s')).toEqual(['mood: 生气', 'place: 家里']);
  });
});
