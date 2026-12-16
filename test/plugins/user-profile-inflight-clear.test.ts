import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type CommandBuilder,
  type CommandHandler,
  type CommandService,
  commands,
} from '../../packages/api-commands/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { type HookContextMap, hooks } from '../../packages/api-hooks/src/index.js';
import { llm } from '../../packages/api-llm/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { App, provide, services } from '../../packages/core/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import userProfile from '../../packages/plugin-user-profile/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { accepted } from '../helpers/accepted.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 事实提取是「读快照 → 调 LLM（几秒到几十秒）→ 合并写回」。
// 合并曾以调用前的快照为基底：LLM 调用期间执行的 /clear、/profile.forget
// 回执报成功，LLM 返回后清掉的内容整份写回。
// 合并基底须是 LLM 返回后重读的结果，快照里有、重读后已不在的事实不得借 update 复活。
// ════════════════════════════════════════════════════════════

const SESSION = 'onebot:g1';
const PROFILE_NS = 'user:profile';

/** u1 说的一句：存进会话历史，再作归档事件里记下的那一条 */
const said = (content: string) => ({
  role: 'user' as const,
  content,
  timestamp: 1,
  metadata: { userId: 'u1', platform: 'onebot' },
});

/** 桩 commands 服务：只收集 action，按指令名直接调用 */
function captureCommands() {
  const handlers = new Map<string, CommandHandler>();
  const service = {
    command(name: string): CommandBuilder {
      const builder: CommandBuilder = {
        option: () => builder,
        argument: () => builder,
        usage: () => builder,
        example: () => builder,
        action(handler) {
          handlers.set(name.trim().split(/\s+/)[0], handler);
          return builder;
        },
      };
      return builder;
    },
    unregister() {},
  } as unknown as CommandService;
  return {
    service,
    async run(name: string, ...args: unknown[]): Promise<unknown> {
      const handler = handlers.get(name);
      if (!handler) throw new Error(`指令未注册：${name}`);
      return handler(
        {
          session: {
            sessionId: SESSION,
            platform: 'onebot',
            userId: 'admin-1',
            people: [{ platform: 'onebot', userId: 'admin-1' }],
            raw: '',
          },
          options: {},
        },
        ...args,
      );
    },
  };
}

/** LLM 桩：进入后挂起，直到 release()；返回固定的 JSON 输出 */
function gatedChat(reply: unknown) {
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>(r => (release = r));
  const enteredP = new Promise<void>(r => (entered = r));
  const chat = vi.fn(async () => {
    entered();
    await gate;
    return { content: JSON.stringify(reply) };
  });
  return { chat, entered: enteredP, release: () => release() };
}

const apps: App[] = [];

afterEach(async () => {
  for (const a of apps.splice(0)) await a.stop();
});

async function setup(config: Record<string, unknown>, reply: unknown) {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, events, hooks, services });
  const llmStub = gatedChat(reply);
  host.provide.use(llm, { id: 'stub-model', capabilities: ['chat'], chat: llmStub.chat } as never);
  const cmd = captureCommands();
  host.provide.use(commands, cmd.service);
  await app.plugins.register(memoryInMemory, {});
  const mem = host.services.use.get(memory);
  if (!mem) throw new Error('memory 服务未就绪');
  await app.plugins.register(userProfile, {
    extractEveryNMessages: 0,
    relationIncrementWitness: 0,
    ...config,
  });
  if (app.plugins.getPlugin(userProfile.name)?.state !== 'active') throw new Error('user-profile 未激活');
  const inbound = (archivedMessage: ReturnType<typeof said>) =>
    host.events.use.emit('inbound:message:archived', {
      sessionId: SESSION,
      incoming: { userId: 'u1', platform: 'onebot' },
      archivedMessage,
    } as never);
  const clearAll = async () => {
    const data: HookContextMap['memory:clear'] = {
      scope: 'all',
      types: ['user-profile'],
      sessionId: SESSION,
      results: [],
    };
    await host.hooks.use.run('memory:clear', data, async () => {});
    return data.results;
  };
  return { app, host, mem, cmd, llm: llmStub, inbound, clearAll };
}

const factTexts = (doc: Record<string, unknown> | undefined) =>
  ((doc?.facts as Array<{ text: string }> | undefined) ?? []).map(f => f.text);

describe('plugin-user-profile: LLM 调用期间的清除不被合并写回撤销', () => {
  it('提取期间清空档案，未知编号的改写与新增一起按正文去重，只写入新事实', async () => {
    const { mem, llm, inbound, clearAll } = await setup(
      { extractEveryNMessages: 1 },
      {
        update: [
          { id: '未知一', text: '喜欢猫', sourceQuote: '我喜欢猫' },
          { id: '未知二', text: '喜欢鸟', sourceQuote: '我喜欢鸟' },
        ],
        add: [
          { text: '喜欢狗', sourceQuote: '我喜欢狗' },
          { text: '喜欢鸟', sourceQuote: '我喜欢鸟' },
        ],
      },
    );
    const line = said('我喜欢猫，我喜欢狗，我喜欢鸟');
    await mem.saveMessage(SESSION, line);
    const read = () => mem.getMetadata(PROFILE_NS, 'onebot:u1');
    await mem.saveMetadata(PROFILE_NS, 'onebot:u1', {
      facts: [{ id: 'f', text: '喜欢猫', temporality: 'permanent', observedAt: 1, updatedAt: 1 }],
    });
    await inbound(line);
    await llm.entered;
    await clearAll();
    expect(await read()).toBeUndefined();
    llm.release();
    await vi.waitFor(async () => expect(factTexts(await read())).toEqual(['喜欢鸟', '喜欢狗']));
  });

  it('事实提取挂起期间 /clear all：旧事实、关系分、互动次数不回来', async () => {
    const { mem, llm, inbound, clearAll } = await setup(
      { extractEveryNMessages: 1 },
      { add: [{ text: '喜欢猫', category: '兴趣爱好', temporality: 'permanent', sourceQuote: '我喜欢猫' }] },
    );
    const line = said('我喜欢猫');
    await mem.saveMessage(SESSION, line);
    await mem.saveMetadata(PROFILE_NS, 'onebot:u1', {
      facts: [{ id: 'fold', text: '旧事实', temporality: 'permanent', observedAt: 1, updatedAt: 1 }],
      relationScore: 88,
      interactionCount: 50,
      updatedAt: 1,
    });

    await inbound(line);
    await llm.entered;
    // 同一事件里的旁观计数先落定，再清
    await vi.waitFor(async () => expect((await mem.getMetadata(PROFILE_NS, 'onebot:u1'))?.interactionCount).toBe(51));
    const results = await clearAll();
    expect(results[0]).toMatchObject({ source: 'user-profile', success: true });
    expect(await mem.getMetadata(PROFILE_NS, 'onebot:u1')).toBeUndefined();

    llm.release();
    await vi.waitFor(async () => expect(factTexts(await mem.getMetadata(PROFILE_NS, 'onebot:u1'))).toContain('喜欢猫'));
    const doc = await mem.getMetadata(PROFILE_NS, 'onebot:u1');
    expect(factTexts(doc), '清空前的事实不得写回').toEqual(['喜欢猫']);
    expect(doc?.relationScore).toBe(0);
    expect(doc?.interactionCount).toBe(0);
  });

  it('事实提取挂起期间 /profile.forget：更新与重复新增都不能恢复被删事实，保留其余事实与新事实', async () => {
    const { mem, cmd, llm, inbound } = await setup(
      { extractEveryNMessages: 1 },
      {
        update: [{ id: 'f1', text: '喜欢猫', category: '兴趣爱好', temporality: 'permanent', sourceQuote: '我喜欢猫' }],
        add: [
          { text: '喜欢猫', sourceQuote: '我喜欢猫' },
          { text: '喜欢狗', sourceQuote: '我喜欢狗' },
        ],
      },
    );
    const line = said('我喜欢猫，我喜欢狗');
    await mem.saveMessage(SESSION, line);
    await mem.saveMetadata(PROFILE_NS, 'onebot:u1', {
      facts: [
        { id: 'f1', text: '喜欢猫', temporality: 'permanent', observedAt: 1, updatedAt: 1 },
        { id: 'f2', text: '事实二', temporality: 'permanent', observedAt: 2, updatedAt: 2 },
      ],
      updatedAt: 1,
    });

    await inbound(line);
    await llm.entered;
    await vi.waitFor(async () => expect((await mem.getMetadata(PROFILE_NS, 'onebot:u1'))?.interactionCount).toBe(1));
    expect(toSource(await cmd.run('profile.forget', 'onebot:u1', 'f1'))).toContain('已删除');

    llm.release();
    await vi.waitFor(async () => expect(factTexts(await mem.getMetadata(PROFILE_NS, 'onebot:u1'))).toContain('喜欢狗'));
    expect(factTexts(await mem.getMetadata(PROFILE_NS, 'onebot:u1'))).toEqual(['事实二', '喜欢狗']);
  });

  it('同批更新后正文可再新增，更新保留编号，未知编号按新增处理并按类别补时效', async () => {
    const { mem, llm, inbound } = await setup(
      { extractEveryNMessages: 1 },
      {
        update: [
          { id: 'f1', text: '喜欢猫', sourceQuote: '我喜欢猫' },
          { id: 'zz-made-up', text: '喜欢鸟', category: '兴趣爱好', sourceQuote: '我喜欢鸟' },
        ],
        add: [{ text: '喜欢鱼', category: '兴趣爱好', temporality: 'permanent', sourceQuote: '我喜欢鱼' }],
      },
    );
    const line = said('我喜欢猫，我喜欢鸟，我喜欢鱼');
    await mem.saveMessage(SESSION, line);
    await mem.saveMetadata(PROFILE_NS, 'onebot:u1', {
      facts: [{ id: 'f1', text: '喜欢鱼', temporality: 'permanent', observedAt: 1, updatedAt: 1 }],
      updatedAt: 1,
    });

    await inbound(line);
    await llm.entered;
    llm.release();
    await vi.waitFor(async () => expect(factTexts(await mem.getMetadata(PROFILE_NS, 'onebot:u1'))).toContain('喜欢猫'));
    expect((await mem.getMetadata(PROFILE_NS, 'onebot:u1'))?.facts).toMatchObject([
      { id: 'f1', text: '喜欢猫', observedAt: 1 },
      { text: '喜欢鸟', temporality: 'permanent' },
      { text: '喜欢鱼' },
    ]);
  });

  it('对照：合并后超过 maxFactsPerUser，按 updatedAt 淘汰最久未更新的', async () => {
    const { mem, llm, inbound } = await setup(
      { extractEveryNMessages: 1, maxFactsPerUser: 5 },
      { add: [{ text: '喜欢鱼', category: '兴趣爱好', temporality: 'permanent', sourceQuote: '我喜欢鱼' }] },
    );
    const line = said('我喜欢鱼');
    await mem.saveMessage(SESSION, line);
    const seeded = ['事实一', '事实二', '事实三', '事实四', '事实五'];
    await mem.saveMetadata(PROFILE_NS, 'onebot:u1', {
      facts: seeded.map((text, i) => ({ id: `f${i}`, text, temporality: 'permanent', observedAt: i, updatedAt: i })),
      updatedAt: 1,
    });

    await inbound(line);
    await llm.entered;
    llm.release();
    await vi.waitFor(async () => expect(factTexts(await mem.getMetadata(PROFILE_NS, 'onebot:u1'))).toContain('喜欢鱼'));
    expect(factTexts(await mem.getMetadata(PROFILE_NS, 'onebot:u1'))).toEqual([...seeded.slice(1), '喜欢鱼']);
  });
});

it('删除会话后丢弃正在提取的事实', async () => {
  const { host, mem, inbound, llm } = await setup(
    { extractEveryNMessages: 1 },
    { add: [{ text: '喜欢猫', temporality: 'permanent', sourceQuote: '我喜欢猫' }] },
  );
  const message = said('我喜欢猫');
  await mem.saveMessage(SESSION, message);
  await inbound(message);
  await llm.entered;
  await host.events.use.emit('session:deleted', SESSION);
  llm.release();
  await new Promise(resolve => setImmediate(resolve));
  expect(factTexts(await mem.getMetadata(PROFILE_NS, 'onebot:u1'))).toEqual([]);
});

it.each([
  ['update', true],
  ['remove', true],
  ['add', true],
  ['add', false],
] as const)('失效的操作与重复新增不写回档案（%s，提取期间清空 %s）', async (kind, clear) => {
  const { mem, llm, inbound, clearAll } = await setup(
    { extractEveryNMessages: 1 },
    {
      [kind]: [{ id: 'f1', text: '喜欢猫', temporality: 'permanent', sourceQuote: '我喜欢猫' }],
    },
  );
  const read = () => mem.getMetadata(PROFILE_NS, 'onebot:u1');
  const message = said('我喜欢猫');
  await mem.saveMessage(SESSION, message);
  await mem.saveMetadata(PROFILE_NS, 'onebot:u1', {
    facts: [{ id: 'f1', text: '喜欢猫', temporality: 'permanent', observedAt: 1, updatedAt: 1 }],
    updatedAt: 1,
  });
  await inbound(message);
  await llm.entered;
  await vi.waitFor(async () => expect((await read())?.interactionCount).toBe(1));
  if (clear) await clearAll();
  const before = await read();
  const save = vi.spyOn(mem, 'saveMetadata');
  llm.release();
  await new Promise(resolve => setImmediate(resolve));
  if (clear) expect(before).toBeUndefined();
  expect(await read()).toEqual(before);
  expect(save).not.toHaveBeenCalled();
});

it('提取模型在停用开始后返回，停用结束时新事实已经落库', async () => {
  const { app, mem, llm, inbound } = await setup(
    { extractEveryNMessages: 1 },
    { add: [{ text: '喜欢猫', sourceQuote: '我喜欢猫' }] },
  );
  const message = said('我喜欢猫');
  await mem.saveMessage(SESSION, message);
  await inbound(message);
  await llm.entered;
  const disabled = accepted(app.plugins.disable(userProfile.name)).then(() => mem.getMetadata(PROFILE_NS, 'onebot:u1'));
  await new Promise(resolve => setImmediate(resolve));
  llm.release();
  expect(factTexts(await disabled)).toEqual(['喜欢猫']);
});
