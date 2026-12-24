import type { TokenUsageEvent } from '../../packages/api-agent/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import {
  type ChatModelRequest,
  type ChatResponse,
  type ChatStreamChunk,
  estimateTextTokens,
  LLMCapabilities,
  type LLMModel,
  llm,
} from '../../packages/api-llm/src/index.js';
import { compression, type MemoryService, memory } from '../../packages/api-memory/src/index.js';
import { App, type Logger, provide, services } from '../../packages/core/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import memorySummary from '../../packages/plugin-memory-summary/src/index.js';
import messageArchive from '../../packages/plugin-message-archive/src/index.js';
import type { Message, TurnRecord } from '../../packages/schema-message/src/index.js';
import { deferred } from '../helpers/deferred.js';
import { silentLogger } from '../helpers/silent-logger.js';
import { registerHubs } from './hubs.js';

/** 固定本地时间，用户行的预期值独立于生产代码的时间格式化 */
export const BASE_TIMESTAMP = new Date(2001, 0, 2, 3, 4).getTime();
export const userLine = (content: Message['content'], time = '03:04') => `用户: (2001/1/2 ${time}) ${content}`;

/**
 * 假摘要模型：记下每次请求，按 reply 回（缺省回 `SUMMARY-TEXT`，reply 抛错即这次调用失败）。
 * 未声明 maxOutputTokens 时，摘要插件取 4096 与窗口四分之一向下取整的较小值（缺省窗口 8192，实际为 2048）。
 * completionTokens 和 finishReason 分别给出输出用量和结束原因，stream 时 chatStream 先回一段正文，再在 done 块里交出这两项。
 */
export function fakeSummaryLLM(
  options: {
    contextLength?: number;
    maxOutputTokens?: number;
    reply?: (request: ChatModelRequest, index: number) => string | Promise<string>;
    completionTokens?: (request: ChatModelRequest, content: string) => number;
    finishReason?: (request: ChatModelRequest) => ChatResponse['finishReason'];
    stream?: boolean;
  } = {},
) {
  const requests: ChatModelRequest[] = [];
  const respond = async (request: ChatModelRequest): Promise<ChatResponse> => {
    requests.push(request);
    const content = await (options.reply?.(request, requests.length - 1) ?? 'SUMMARY-TEXT');
    const completionTokens = options.completionTokens?.(request, content);
    const finishReason = options.finishReason?.(request);
    if (completionTokens === undefined) return { content, finishReason };
    return { content, finishReason, usage: { promptTokens: 0, completionTokens, totalTokens: completionTokens } };
  };
  async function* chatStream(request: ChatModelRequest): AsyncIterable<ChatStreamChunk> {
    const { content, usage, finishReason } = await respond(request);
    yield { contentDelta: content ?? '' };
    yield { done: true, usage, finishReason };
  }
  const model: LLMModel = {
    id: 'fake',
    providerId: 'fake',
    contextLength: options.contextLength ?? 8192,
    maxOutputTokens: options.maxOutputTokens,
    capabilities: [LLMCapabilities.Chat, ...(options.stream ? [LLMCapabilities.Streaming] : [])],
    chat: respond,
    ...(options.stream ? { chatStream } : {}),
  };
  /** 第 index 次请求（负数从末尾数）的全部正文；没有这次请求时为空串 */
  const text = (index = -1) => (requests.at(index)?.messages ?? []).map(m => String(m.content ?? '')).join('\n');
  return { model, requests, text };
}

/** count 条对话，用户与助手轮流说 */
export const summaryHistory = (count: number): Message[] =>
  Array.from({ length: count }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `第 ${i} 条消息` }));

/** 往会话 s 里存 count 条对话 */
export async function seed(store: MemoryService, count: number): Promise<void> {
  for (const message of summaryHistory(count)) await store.saveMessage('s', message);
}

/** 摘要请求的系统提示 */
export const systemOf = (request: ChatModelRequest) => String(request.messages[0]?.content ?? '');

/** 提示词里写的摘要预算 */
export const budgetOf = (request: ChatModelRequest) => Number(/合计约 (\d+) tokens/.exec(systemOf(request))?.[1]);

/** 工作模板的各小节 */
export const WORK_TITLES = ['目标', '做过的决定', '改过的文件', '未完成的事'];

/** 估出来恰好 tokens 的摘要，各小节照 titles，第一节里写上 mark */
export function sizedSummary(tokens: number, mark: string, titles = WORK_TITLES): string {
  const [first, ...rest] = titles.map(title => `【${title}】\n`);
  const text = (fill: string) => `${first}${mark}${fill}\n${rest.join('无\n')}无`;
  // 一个「长」1.5 token，夹在汉字之间的一个 a 是 1 token
  let fill = '长'.repeat(Math.floor((tokens - estimateTextTokens(text(''))) / 1.5));
  if (estimateTextTokens(text(fill)) < tokens) fill = `a${fill}`;
  if (estimateTextTokens(text(fill)) !== tokens) throw new Error('凑不出这个长度');
  return text(fill);
}

/** 这次请求是请模型把一份摘要缩短 */
export const shortening = (request: ChatModelRequest) => systemOf(request).includes('把它缩短');

/** 请求里交给摘要模型的这一块对话（不含提示语与已有摘要） */
export const conversationOf = (request: ChatModelRequest) => {
  const content = String(request.messages.at(-1)?.content ?? '');
  const first = '请为以下对话生成摘要：\n';
  if (content.startsWith(first)) return content.slice(first.length);
  const marker = '输出完整的新摘要：\n';
  const at = content.indexOf(marker);
  if (at < 0) throw new Error('找不到对话起点');
  return content.slice(at + marker.length);
};

/** 一次请求的输入按比估算多三分之一算，加上它的输出上限 */
export const requestTokens = (request: ChatModelRequest) =>
  (4 / 3) * request.messages.reduce((sum, m) => sum + estimateTextTokens(String(m.content ?? '')), 0) +
  (request.maxTokens ?? 0);

/**
 * 装好 memory-inmemory、message-archive 与 memory-summary、挂上桩 LLM，返回这次 App 的 memory、memory-summary 提供的
 * 压缩服务与宿主门面。给了 logger 时日志交给它
 */
export async function setupSummary(
  config: Record<string, unknown> = {},
  model: LLMModel = fakeSummaryLLM().model,
  logger: Logger = silentLogger(),
) {
  const app = new App({ logger });
  await registerHubs(app);
  const host = app.bind({ provide, services, hooks, events });
  await app.plugins.register(memoryInMemory);
  await app.plugins.register(messageArchive, { debugLogs: false });
  host.provide.use(llm, model);
  await app.plugins.register(memorySummary, config);
  // 激活闸：required 依赖（memory / llm）缺席时插件停在 pending 且不报错，
  // 后面的断言会红在无关的细节上、掩盖真实原因，故在此显式点名。
  if (app.plugins.getPlugin('@aalis/plugin-memory-summary')?.state !== 'active')
    throw new Error('plugin-memory-summary 未激活');
  const store = host.services.use.get(memory);
  if (!store) throw new Error('memory 服务未就绪');
  const compressor = host.services.use.get(compression);
  if (!compressor) throw new Error('compression 服务未就绪');
  return { app, host, memory: store, compression: compressor };
}

/** 判定用到的量；没给的取窗口 1000、裁剪预算 1000（默认压缩线 0.8 下有效阈值为 800）、会话条数 0 */
interface TurnAmounts {
  used: number;
  compressible: number;
  /** 这次调用的回复，缺省 0 */
  reply?: number;
  contextWindow?: number;
  tokenBudget?: number;
  historyMessages?: number;
  /** 这一轮的历史条数上限，缺省 0（不按条数） */
  historyLimit?: number;
}

/** 一条用量事件：没被硬裁剪，可压缩部分全记在历史一项；不给 turnId 即 token:request 的快照 */
export function usageEvent(
  sessionId: string,
  {
    used,
    compressible,
    reply = 0,
    contextWindow = 1000,
    tokenBudget = 1000,
    historyMessages = 0,
    historyLimit = 0,
  }: TurnAmounts,
  extra: { turnId?: string; platform?: string } = {},
): TokenUsageEvent {
  return {
    sessionId,
    turnId: extra.turnId,
    platform: extra.platform ?? 'webui',
    contextWindow,
    maxTokens: 100,
    tokenBudget,
    used,
    usageRatio: used / contextWindow,
    trimmed: false,
    untrimmedHistory: compressible,
    reply,
    historyMessages,
    historyLimit,
    breakdown: {
      system: 0,
      persona: 0,
      memorySummary: 0,
      memoryVector: 0,
      skills: 0,
      platform: 0,
      systemOther: 0,
      history: compressible,
      toolResults: 0,
      toolDefs: 0,
      reservedForReply: 100,
    },
    parts: [],
  };
}

type Host = Pick<Awaited<ReturnType<typeof setupSummary>>['host'], 'events' | 'hooks'>;
interface TurnOptions {
  platform?: string;
  outcome?: TurnRecord['outcome'];
}
let turns = 0;

/**
 * 开始一轮：与 agent 相同，整轮跑在 agent:turn:before 的 next 里。end 时给了用量先发这一轮最后一次调用的用量
 * （带这一轮的 turnId），再跑 agent:turn:after，等这一轮结束
 */
export function startTurn(host: Host, sessionId: string, options: TurnOptions = {}) {
  const turnId = `turn-${++turns}`;
  const platform = options.platform ?? 'webui';
  const inputs = [{ message: { content: '', sessionId, platform } }];
  const { promise: ending, resolve: finish } = deferred<TurnAmounts | undefined>();
  const running = host.hooks.use.run('agent:turn:before', { turnId, sessionId, inputs }, async () => {
    const amounts = await ending;
    if (amounts) await host.events.use.emit('token:usage', usageEvent(sessionId, amounts, { turnId, platform }));
    await host.hooks.use.run('agent:turn:after', {
      inputs,
      reply: '',
      outcome: options.outcome ?? 'replied',
      sessionId,
      turnId,
    });
  });
  return {
    turnId,
    async end(amounts?: TurnAmounts): Promise<void> {
      finish(amounts);
      await running;
    },
  };
}

/** 一轮从开始到结束 */
export function endTurn(host: Host, sessionId: string, amounts?: TurnAmounts, options?: TurnOptions): Promise<void> {
  return startTurn(host, sessionId, options).end(amounts);
}
