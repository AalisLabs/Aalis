import { afterEach, describe, expect, it, vi } from 'vitest';
import { type I18nService, i18n } from '../../packages/api-i18n/src/index.js';
import type { ChatModelRequest, ChatResponse, LLMModel } from '../../packages/api-llm/src/index.js';
import type { MediaService } from '../../packages/api-media/src/index.js';
import type { ProcessService } from '../../packages/api-process/src/index.js';
import type { StorageService } from '../../packages/api-storage/src/index.js';
import { App, type ServiceSelection } from '../../packages/core/src/index.js';
import { type ExpandedForward, forwardedChat } from '../../packages/plugin-adapter-onebot/src/forward.js';
import { createForwardExpander, type ForwardConfig } from '../../packages/plugin-adapter-onebot/src/forward-expand.js';
import onebotPlugin from '../../packages/plugin-adapter-onebot/src/index.js';
import i18nPlugin from '../../packages/plugin-i18n/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { withForwards } from '../../packages/schema-message/src/index.js';
import { forwardMemory, noForwardMedia, summaryConfig, textNode } from '../fixtures/forward-store.js';
import { provideHostLanguage } from '../fixtures/host-language.js';
import { provideEvents } from '../fixtures/hubs.js';
import { noNetwork } from '../fixtures/no-network.js';
import { fixedRef } from '../fixtures/service-ref.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 一段转发交出给模型的展开（信封）与给界面的事实，两样出自同一份事实。摘要不可用时，信封与事实的文字退化为截断的原文。信封随
// 消息归档、进 agent 上下文与 Laya 的请求，截断必须代理安全：截在 emoji 中间留下的孤代理会让严格的 JSON 解析器或分词器拒收。
// 「摘要：」「人未列出」「已截断」这些给模型的字只在信封里，不进事实。
// ════════════════════════════════════════════════════════════

const expanded = (fullText: string): ExpandedForward => ({
  id: 'f1',
  count: 1,
  participants: ['甲(10001)'],
  fullText,
  ends: [fullText.length],
  truncatedDepth: false,
  truncatedNodes: false,
  nested: [],
});

const SUFFIX = '\n…（已截断，原文保留在缓存中）';

describe('forwardedChat：信封与给界面的事实', () => {
  it('截断边界落在 emoji 中间：整字符丢弃，不留孤代理', () => {
    const envelope = forwardedChat(expanded(`${'a'.repeat(599)}😀之后`), null).content;
    expect(envelope).not.toMatch(/\p{Cs}/u);
    expect(envelope).toContain(`${'a'.repeat(599)}${SUFFIX}`);
  });

  it('不超过上限原样放入；超过时按上限截断并注明', () => {
    expect(forwardedChat(expanded('短原文'), null).content).toBe(
      '<forward id="f1" count=1 participants="甲(10001)">\n短原文\n</forward>',
    );
    const full = forwardedChat(expanded('x'.repeat(600)), null);
    expect(full.content).toBe(`<forward id="f1" count=1 participants="甲(10001)">\n${'x'.repeat(600)}\n</forward>`);
    expect(full.facts).toEqual({ count: 1, participants: ['甲(10001)'], text: 'x'.repeat(600) });
    expect(forwardedChat(expanded('x'.repeat(601)), null).content).toContain(`${'x'.repeat(600)}${SUFFIX}\n</forward>`);
  });

  it.each([
    ['地址', 580],
    ['描述', 592],
    ['种类', 597],
    ['种类的第一个字', 598],
    ['开头的括号', 599],
    ['最后的括号', 600 - '[图片: 一只猫 | ref:attachments:/zz/a.png'.length],
  ])('截断边界落在附件引用里（%s）：这条引用整条不要，前面的照留', (_where, before) => {
    const head = '[图片 | ref:attachments:/zz/0.png]'.padEnd(before, 'x');
    const chat = forwardedChat(expanded(`${head}[图片: 一只猫 | ref:attachments:/zz/a.png] 之后`), null);
    expect(chat.facts?.text).toBe(head);
    expect(chat.content).toContain(`${head}${SUFFIX}`);
  });

  it.each([
    ['短的', '在吗\n[文件太大了发不出来，晚点再说'],
    ['正好到上限', `${'x'.repeat(590)}[图片1和2都好看`.padEnd(600, '。')],
  ])('没截断、最后一句里手打的「[文件」「[图片」没有右括号（%s）：原样放入，不标截断', (_length, text) => {
    const chat = forwardedChat(expanded(text), null);
    expect(chat.facts).toEqual({ count: 1, participants: ['甲(10001)'], text });
    expect(chat.content).toContain(`\n${text}\n</forward>`);
  });

  it('同一行里手打的「[文件」不算引用：切点落在后面的引用里，只去掉那一条', () => {
    const head = '在吗\n[文件清单如下：'.padEnd(590, 'x');
    const chat = forwardedChat(expanded(`${head}[图片 | ref:attachments:/zz/a.png] 之后`), null);
    expect(chat.facts?.text).toBe(head);
  });

  it('附件引用在切点之后：照 600 字截', () => {
    const text = `${'x'.repeat(610)}[图片 | ref:attachments:/zz/a.png]`;
    expect(forwardedChat(expanded(text), null).facts?.text).toBe('x'.repeat(600));
  });

  it('切点正好在一条引用的后面：这条引用照留', () => {
    const image = '[图片: 一只猫 | ref:attachments:/zz/a.png]';
    const head = `${'x'.repeat(600 - image.length)}${image}`;
    expect(forwardedChat(expanded(`${head}${image}`), null).facts?.text).toBe(head);
  });

  it('更早的一行里没写完的「[文件」不算：后面的行照留', () => {
    const text = `[文件清单\n${'x'.repeat(700)}`;
    expect(forwardedChat(expanded(text), null).facts?.text).toBe(text.slice(0, 600));
  });

  it('事实：条数、参与者与原文；原文超过上限时是截断处之前的那段并标出截断', () => {
    const short = forwardedChat(expanded('短原文'), null);
    expect(short.id).toBe('f1');
    expect(short.facts).toEqual({ count: 1, participants: ['甲(10001)'], text: '短原文' });
    expect(forwardedChat(expanded('x'.repeat(601)), null).facts).toEqual({
      count: 1,
      participants: ['甲(10001)'],
      text: 'x'.repeat(600),
      cutOff: true,
    });
  });

  it('有摘要：信封正文写「摘要：」加摘要，事实的文字只是摘要，原文再长也不标截断', () => {
    const chat = forwardedChat(expanded('原文'.repeat(400)), '说了三件事');
    expect(chat.content).toBe('<forward id="f1" count=1 participants="甲(10001)">\n摘要：说了三件事\n</forward>');
    expect(chat.facts).toEqual({ count: 1, participants: ['甲(10001)'], text: '说了三件事' });
  });

  it('参与者多于 8 个：信封头一行末尾照旧写没列出的人数，事实另记人数', () => {
    const names = Array.from({ length: 8 }, (_, i) => `p${i}(${i})`);
    const chat = forwardedChat({ ...expanded('原文'), count: 11, participants: names, unlisted: 3 }, null);
    expect(chat.content.split('\n')[0]).toBe(
      `<forward id="f1" count=11 participants="${names.join(', ')}, ...(+3 人未列出)">`,
    );
    expect(chat.facts).toEqual({ count: 11, participants: names, unlisted: 3, text: '原文' });
  });
});

// ════════════════════════════════════════════════════════════
// 摘要不另设输出上限，用模型自己的：思考算在上限里的模型，写死的小上限会被思考用光。摘要模型因上限停下（finishReason
// 'length'）时，信封里的摘要末尾标出「已在长度上限处截断」，被服务商的内容审查拦在半路（'content_filter'）的写明是审查截断，
// 按 host 读者的语言（与摘要的输出语言同一读者）；带标记的摘要进转发缓存。摘要模型用替身，记下收到的请求
// ════════════════════════════════════════════════════════════

const logger = silentLogger();

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/**
 * 展开一条转发：实现端对 get_forward_msg 回 reply，摘要替身回 finishReason（给的是函数时按请求现算回复）；返回交出的各项、拼回的
 * 信封、摘要请求与缓存里的条目；cfg 并进展开配置，model 是替身模型另带的字段
 */
async function expand(
  finishReason: ChatResponse['finishReason'] | ((request: ChatModelRequest) => ChatResponse),
  i18nSelection: ServiceSelection<I18nService>,
  cfg: Partial<ForwardConfig> = {},
  reply: unknown = { messages: [textNode('甲', 'hello'), textNode('乙', 'hi')] },
  model: object = {},
) {
  const requests: ChatModelRequest[] = [];
  const stub = {
    capabilities: ['chat'],
    ...model,
    chat: async (request: ChatModelRequest) => {
      requests.push(request);
      return typeof finishReason === 'function' ? finishReason(request) : { content: '甲和乙在打招呼', finishReason };
    },
  };
  const memory = forwardMemory();
  const expander = createForwardExpander<null>({
    logger,
    memory: fixedRef(memory),
    media: fixedRef<MediaService>(undefined),
    llm: fixedRef(stub as unknown as LLMModel),
    i18n: i18nSelection,
    storage: {} as StorageService,
    processService: fixedRef<ProcessService>(undefined),
    network: noNetwork,
    forwardCfg: { ...summaryConfig, ...cfg },
    attachmentMaxBytes: 1024,
    signal: new AbortController().signal,
    fileUrl: async () => '',
    sendAction: async () => reply,
  });
  const id = `F-${typeof finishReason === 'function' ? 'computed' : finishReason}`;
  const forwards = await expander.expandForwards(null, [{ type: 'forward', data: { id } }], 's', noForwardMedia);
  const envelope = withForwards(`<forward id="${id}">[合并转发消息]</forward>`, forwards);
  const record = await memory.getMetadata('onebot:forward', `s ${id}`);
  const kept = await expander.read(null, id, 's', noForwardMedia, new AbortController().signal);
  return { envelope, forwards, kept, record, requests };
}

describe('合并转发摘要没写完就停下', () => {
  it('摘要输入上限为零时保留全部原文', async () => {
    const { requests } = await expand('stop', fixedRef<I18nService>(undefined), { summaryInputLimit: 0 }, [
      textNode('甲', '全文'),
    ]);
    expect(requests[0].messages[1].content).toContain('1. 甲(1): 全文');
  });

  it('摘要输入按码点取原文，完整保留边界上的扩展汉字', async () => {
    const prefix = `${'一'.repeat(39 - '1. 甲(1): '.length)}𠀀`;
    const { requests } = await expand('stop', fixedRef<I18nService>(undefined), { summaryInputLimit: 40 }, [
      textNode('甲', `${prefix}尾`),
    ]);
    expect(requests[0].messages[1].content).toContain(`${prefix}\n…（原文已截断）`);
  });

  it('配置项 summaryMaxChars 叫「摘要最大字符数」（上限按字符数算）', () => {
    const { forward } = onebotPlugin.configSchema as unknown as {
      forward: { fields: { summaryMaxChars: { label: unknown } } };
    };
    expect(toSource(forward.fields.summaryMaxChars.label)).toBe('摘要最大字符数');
  });

  it.each([
    ['length', '甲和乙在打招呼（已在长度上限处截断）'],
    ['content_filter', '甲和乙在打招呼（已被服务商的内容审查截断）'],
  ] as const)('报 %s：信封与记下的摘要末尾带标记', async (finishReason, summary) => {
    const { envelope, kept } = await expand(finishReason, fixedRef<I18nService>(undefined));
    expect(envelope).toContain(`${summary}\n</forward>`);
    expect(kept.summary).toBe(summary);
  });

  it('思考算在输出上限里的模型：不另设上限，按模型自己的上限，思考用掉几千 token 照样写得出摘要', async () => {
    // 替身照服务商的算法：上限取请求的 maxTokens，没给时取模型的 maxOutputTokens；先想 THOUGHT 个 token，上限不比它大时正文
    // 为空、报 length。摘要目标字数取得大，上限随它算的做法同样被思考用光
    const MODEL_CAP = 8192;
    const THOUGHT = 3000;
    const { envelope, requests } = await expand(
      request =>
        (request.maxTokens ?? MODEL_CAP) <= THOUGHT
          ? { content: '', finishReason: 'length' }
          : { content: '甲和乙在打招呼', finishReason: 'stop' },
      fixedRef<I18nService>(undefined),
      { summaryMaxChars: 1000 },
      undefined,
      {
        capabilities: ['chat', 'thinking'],
        maxOutputTokens: MODEL_CAP,
        thinking: { levels: [{ id: 'low', label: '低' }], default: 'low', background: 'low' },
      },
    );
    expect(envelope).toContain('摘要：甲和乙在打招呼\n</forward>');
    expect(requests.map(request => request.maxTokens)).toEqual([undefined]);
  });

  it('报 stop：不带标记', async () => {
    const { envelope } = await expand('stop', fixedRef<I18nService>(undefined));
    expect(envelope).toContain('甲和乙在打招呼\n</forward>');
  });

  it.each([
    ['length', '(cut off at the length limit)'],
    ['content_filter', '(cut off by the provider’s content filter)'],
  ] as const)('全局层设 en、报 %s：标记按 host 读者的语言', async (finishReason, note) => {
    const app = new App({ logger: silentLogger() });
    provideEvents(app);
    apps.push(app);
    provideHostLanguage(app, ['en']);
    await app.plugins.register(i18nPlugin);
    const { envelope } = await expand(finishReason, app.bind({ i18n }).i18n);
    expect(envelope).toContain(`甲和乙在打招呼 ${note}\n</forward>`);
  });
});

// ════════════════════════════════════════════════════════════
// 摘要请求里的参与人与给模型的信封同一写法（前 8 个，多的写没列出的人数）。顶层转发什么也没展开出来（实现端回成功，数据却为空
// 或没有节点）与拉取失败同一条规则：不带给界面的事实、不记下展开、不拿那一行去调摘要，信封照常写出那一行
// ════════════════════════════════════════════════════════════

describe('合并转发的摘要请求与什么也没展开出来的转发', () => {
  it('摘要的请求写明会话与用途，等它的时间算在这一次展开里', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const startedAt = Date.now();
      const { forwards, requests } = await expand(() => {
        vi.setSystemTime(startedAt + 48_000);
        return { content: '甲和乙在打招呼', finishReason: 'stop' };
      }, fixedRef<I18nService>(undefined));
      expect(requests).toEqual([expect.objectContaining({ sessionId: 's', purpose: '转发摘要' })]);
      expect(forwards[0].expansion).toEqual({ startedAt, endedAt: startedAt + 48_000 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('参与者多于 8 个：摘要请求照旧写前 8 个与没列出的人数', async () => {
    const people = Array.from({ length: 10 }, (_, i) => ({
      type: 'node',
      data: { nickname: `p${i}`, user_id: String(i + 1), content: [{ type: 'text', data: { text: '在' } }] },
    }));
    const { requests } = await expand('stop', fixedRef<I18nService>(undefined), {}, { messages: people });
    const listed = people.slice(0, 8).map((_, i) => `p${i}(${i + 1})`);
    expect(String(requests[0].messages[1].content)).toContain(`主要参与人：${listed.join(', ')}, ...(+2 人未列出)。`);
  });

  it.each([
    ['数据为空', null, '拉取失败'],
    ['没有节点列表', { unknown: true }, '内容为空'],
    ['没有节点', { messages: [] }, '内容为空'],
  ])('实现端回成功但%s：不带事实、只记收件（没有展开结果）、不调摘要，信封写出那一行', async (_, reply, line) => {
    const { forwards, requests, record } = await expand('stop', fixedRef<I18nService>(undefined), {}, reply);
    expect(forwards).toEqual([
      {
        id: 'F-stop',
        content: `<forward id="F-stop" count=0 participants="">\n0. 系统: [嵌套合并转发 id=F-stop ${line}]\n</forward>`,
        expansion: { startedAt: expect.any(Number), endedAt: expect.any(Number) },
      },
    ]);
    expect(record).toEqual({ id: 'F-stop', sessionId: 's' });
    expect(requests).toEqual([]);
  });
});
