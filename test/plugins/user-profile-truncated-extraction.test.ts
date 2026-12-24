import { afterEach, describe, expect, it, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { type ChatModelRequest, type ChatResponse, llm } from '../../packages/api-llm/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import userProfile from '../../packages/plugin-user-profile/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { settle } from '../fixtures/user-profile.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 事实提取被输出上限截断（模型插件报 finishReason 'length'）时不收下：JSON 看着完整也当解析失败，走已有的重试；正文为空
// 的同样按解析失败重试（提示词要求总回 JSON，没有事实也回三个空数组），有内容却没有 add、update、remove 任何一项的也是（修补库
// 从顶层数组里取出的是其中一项），各项拆成几个 JSON 对象的也是（修补库只取最后一个）；重试的提示写明是截断（不是合法 JSON 时写明不合法，不猜原因）；重试仍被截断就跳过这一批。提取与重试都不另设输出上限，用模型自己的：思考算在上限里的模型，写死的小上限会被
// 思考用光。提取模型用替身，按次序回给定的回复，或按请求现算
// ════════════════════════════════════════════════════════════

const SESSION = 'onebot:g1';
const PROFILE_NS = 'user:profile';
const LIKES_CATS = JSON.stringify({
  add: [{ text: '喜欢猫', category: '偏好', temporality: 'permanent', sourceQuote: '我喜欢猫' }],
  update: [],
  remove: [],
});
const EMPTY = '{"add":[],"update":[],"remove":[]}';

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/**
 * 跑一轮提取：替身按次序回 replies（用完了回最后一条），给的是函数时按请求现算；model 是替身模型另带的字段。返回它收到的请求与
 * 写下的事实
 */
async function extract(replies: ChatResponse[] | ((request: ChatModelRequest) => ChatResponse), model: object = {}) {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, events, memory });
  const requests: ChatModelRequest[] = [];
  const chat = vi.fn(async (request: ChatModelRequest) => {
    requests.push(request);
    return typeof replies === 'function' ? replies(request) : replies[Math.min(requests.length, replies.length) - 1];
  });
  host.provide.use(llm, { id: 'stub-model', capabilities: ['chat'], ...model, chat } as never);
  await app.plugins.register(memoryInMemory);
  await app.plugins.register(userProfile, { extractEveryNMessages: 1, relationIncrementWitness: 0 });
  const said = {
    role: 'user',
    content: '我喜欢猫',
    timestamp: 1,
    metadata: { userId: 'u1', platform: 'onebot' },
  } as const;
  await host.memory.use.saveMessage(SESSION, said);
  await host.events.use.emit('inbound:message:archived', {
    sessionId: SESSION,
    incoming: { userId: 'u1', platform: 'onebot' },
    archivedMessage: said,
  } as never);
  return {
    requests,
    chat,
    facts: async () => {
      const profile = await host.memory.use.getMetadata(PROFILE_NS, 'onebot:u1');
      return ((profile?.facts as Array<{ text: string }> | undefined) ?? []).map(f => f.text);
    },
  };
}

describe('plugin-user-profile: 截断的提取不收', () => {
  it('对照：结束原因是 stop 时照收，只调一次', async () => {
    const run = await extract([{ content: LIKES_CATS, finishReason: 'stop' }]);
    await vi.waitFor(async () => expect(await run.facts()).toEqual(['喜欢猫']));
    expect(run.chat).toHaveBeenCalledTimes(1);
  });

  it('报了 length：JSON 完整也不收，重试一次、提示写明被截断', async () => {
    const run = await extract([
      { content: LIKES_CATS, finishReason: 'length' },
      { content: EMPTY, finishReason: 'stop' },
    ]);
    await settle(run.chat, 2);
    expect(await run.facts()).toEqual([]);
    expect(String(run.requests[1].messages.at(-1)?.content)).toContain('在长度上限处被截断');
  });

  it('正文为空、报了 length：重试一次，提示按截断写', async () => {
    const run = await extract([
      { content: '', finishReason: 'length' },
      { content: LIKES_CATS, finishReason: 'stop' },
    ]);
    await vi.waitFor(async () => expect(await run.facts()).toEqual(['喜欢猫']));
    expect(run.chat).toHaveBeenCalledTimes(2);
    expect(String(run.requests[1].messages.at(-1)?.content)).toContain('在长度上限处被截断');
  });

  it('正文为空、报 stop：提示词要求总回 JSON，空回复按解析失败重试一次、提示写明不是合法的 JSON 对象', async () => {
    const run = await extract([
      { content: '', finishReason: 'stop' },
      { content: LIKES_CATS, finishReason: 'stop' },
    ]);
    await vi.waitFor(async () => expect(await run.facts()).toEqual(['喜欢猫']));
    expect(run.chat).toHaveBeenCalledTimes(2);
    expect(String(run.requests[1].messages.at(-1)?.content)).toContain('不是合法的 JSON 对象');
  });

  it('回的不是合法 JSON（报 stop）：重试提示写明不是合法的 JSON 对象，不猜原因', async () => {
    const run = await extract([
      { content: '我不会输出 JSON', finishReason: 'stop' },
      { content: EMPTY, finishReason: 'stop' },
    ]);
    await settle(run.chat, 2);
    const retry = String(run.requests[1].messages.at(-1)?.content);
    expect(retry).toContain('不是合法的 JSON 对象');
    expect(retry).not.toContain('很可能');
  });

  it.each([
    ['顶层是事实的数组', JSON.stringify(JSON.parse(LIKES_CATS).add)],
    ['事实放在别的键下', JSON.stringify({ facts: JSON.parse(LIKES_CATS).add })],
  ])('%s，add、update、remove 一个都没有：不当成没有事实，重试一次、提示写明缺这三项', async (_, content) => {
    const run = await extract([
      { content, finishReason: 'stop' },
      { content: LIKES_CATS, finishReason: 'stop' },
    ]);
    await vi.waitFor(async () => expect(await run.facts()).toEqual(['喜欢猫']));
    expect(run.chat).toHaveBeenCalledTimes(2);
    expect(String(run.requests[1].messages.at(-1)?.content)).toContain('里没有 add、update、remove 中的任何一项');
  });

  it.each([
    ['各项各成一个对象', '{"add":[]}\n{"update":[]}\n{"remove":[]}'],
    ['按话题写成两份', `${LIKES_CATS}\n${EMPTY}`],
    ['两份写进一个数组', `[${LIKES_CATS},${EMPTY}]`],
  ])('%s：不只收最后一个，重试一次、提示写明不止一个', async (_, content) => {
    const run = await extract([
      { content, finishReason: 'stop' },
      { content: LIKES_CATS, finishReason: 'stop' },
    ]);
    await vi.waitFor(async () => expect(await run.facts()).toEqual(['喜欢猫']));
    expect(run.chat).toHaveBeenCalledTimes(2);
    expect(String(run.requests[1].messages.at(-1)?.content)).toContain('里不止一个 JSON 对象');
  });

  it('回空对象：没有事实，不重试', async () => {
    const run = await extract([{ content: '{}', finishReason: 'stop' }]);
    await settle(run.chat, 1);
    expect(await run.facts()).toEqual([]);
  });

  it('思考算在输出上限里的模型：提取与重试都不另设上限，按模型自己的上限，思考用掉上千 token 照样写得出正文', async () => {
    // 替身照服务商的算法：上限取请求的 maxTokens，没给时取模型的 maxOutputTokens；先想 THOUGHT 个 token，上限不比它大时正文
    // 为空、报 length。第一次回的不是 JSON，逼出一次重试
    const MODEL_CAP = 8192;
    const THOUGHT = 1000;
    let calls = 0;
    const run = await extract(
      request => {
        calls++;
        if ((request.maxTokens ?? MODEL_CAP) <= THOUGHT) return { content: '', finishReason: 'length' };
        return calls === 1
          ? { content: '我想想', finishReason: 'stop' }
          : { content: LIKES_CATS, finishReason: 'stop' };
      },
      {
        capabilities: ['chat', 'thinking'],
        maxOutputTokens: MODEL_CAP,
        thinking: { levels: [{ id: 'low', label: '低' }], default: 'low', background: 'low' },
      },
    );
    await settle(run.chat, 2);
    expect(await run.facts()).toEqual(['喜欢猫']);
    expect(run.requests.map(request => request.maxTokens)).toEqual([undefined, undefined]);
  });

  it('重试仍报 length：跳过这一批，重试给的事实也不收', async () => {
    const run = await extract([
      { content: LIKES_CATS, finishReason: 'length' },
      { content: LIKES_CATS, finishReason: 'length' },
    ]);
    await settle(run.chat, 2);
    expect(await run.facts()).toEqual([]);
  });
});
