import { events } from '../../packages/api-events/src/index.js';
import type {
  ChatModelRequest,
  ChatResponse,
  ChatStreamChunk,
  LLMCapability,
  LLMModel,
} from '../../packages/api-llm/src/index.js';
import { LLMCapabilities, llm, metered } from '../../packages/api-llm/src/index.js';
import { definePlugin, provide } from '../../packages/core/src/index.js';

/**
 * Mock LLM 插件（fixture）
 *
 * 提供可编程的 `LLMModel`（per-model entry），用于不联网的集成测试。与第一方服务商一样套上 metered：响应带 usage 的调用发
 * `llm:usage`。
 *
 * 这份 mock 曾 `implements LLMService` —— 那个接口在 service-granularity 重构后就不存在了，
 * 于是 implements 子句等于**零约束**：mock 缺 `contextLength`，而 agent 用它算 tokenBudget
 * （`contextLength - maxOutputTokens - safetyMargin`），实测整条端到端链路跑在 NaN 预算上、
 * 压力分桶恒为 0，裁剪/截断这条历史上出过事的路径在集成测试里等于零覆盖，还看着是绿的。
 * `test/` 目录当时无人 typecheck，所以三年也没人发现。现由 tsconfig.test.json 钉住。
 *
 * 用法：
 *   const recorder: ChatModelRequest[] = [];
 *   const responses: ChatResponse[] = [{ content: 'hi' }];
 *   await app.plugins.register(createMockLLMPlugin({ responses, recorder }));
 */

export interface MockLLMOptions {
  /**
   * 预设响应：数组按调用顺序消费，用尽后重复使用最后一项；函数按请求给出响应。同一个模型还会被别的插件调用
   * （会话标题等）、调用的先后取决于时序时用函数
   */
  responses?: ChatResponse[] | ((request: ChatModelRequest) => ChatResponse);
  /** 每次 chat 的请求都会被 push 进来 */
  recorder?: ChatModelRequest[];
  /** 模拟延迟（毫秒） */
  latencyMs?: number;
  /** chat() 应该抛出的错误（一次性） */
  throwOnce?: Error;
  /** 只为这些序号的工具调用报生成进度；缺省全报 */
  progress?: (index: number) => boolean;
  /** 上下文长度，缺省 8192 */
  contextLength?: number;
  /** 流式的正文流出第一块后，等它回的 Promise 落定再流下去（回 undefined 不停）：用例借此看回复流到一半时的界面 */
  hold?: (request: ChatModelRequest) => Promise<void> | undefined;
  /** 登记视觉能力（agent 据此判断主模型能不能亲眼看图），缺省不登记 */
  vision?: boolean;
  /** 为假时不登记对话能力：模型服务在，agent 却解析不出能对话的模型；缺省登记 */
  chat?: boolean;
}

export class MockLLMService implements LLMModel {
  private readonly opts: {
    latencyMs: number;
    throwOnce?: Error;
    recorder?: ChatModelRequest[];
    responses: NonNullable<MockLLMOptions['responses']>;
    progress: NonNullable<MockLLMOptions['progress']>;
    hold?: MockLLMOptions['hold'];
  };
  private cursor = 0;

  readonly id = 'mock-model';
  readonly providerId = '@aalis/test-fixture-mock-llm';
  /** 上下文长度。**agent 的 tokenBudget 直接依赖它**，缺了会让预算变 NaN。 */
  readonly contextLength: number;
  /** provider 建议的最大输出 token */
  readonly maxOutputTokens = 1024;
  /** 能力元数据（与真实 provider 一致，挂在 model handle 实例上供 resolveLLMModel/listLLMModels 读取）。 */
  readonly capabilities: LLMCapability[];

  constructor(options: MockLLMOptions = {}) {
    this.contextLength = options.contextLength ?? 8192;
    this.capabilities = [
      ...(options.chat === false ? [] : [LLMCapabilities.Chat]),
      LLMCapabilities.ToolCalling,
      LLMCapabilities.Streaming,
      ...(options.vision ? [LLMCapabilities.Vision] : []),
    ];
    this.opts = {
      responses: options.responses ?? [{ content: 'mock response' }],
      recorder: options.recorder,
      latencyMs: options.latencyMs ?? 0,
      throwOnce: options.throwOnce,
      progress: options.progress ?? (() => true),
      hold: options.hold,
    };
  }

  private nextResponse(request: ChatModelRequest): ChatResponse {
    const { responses } = this.opts;
    if (typeof responses === 'function') return responses(request);
    const idx = Math.min(this.cursor, responses.length - 1);
    this.cursor++;
    return responses[idx];
  }

  private record(request: ChatModelRequest) {
    this.opts.recorder?.push(request);
    if (this.opts.throwOnce) {
      const err = this.opts.throwOnce;
      this.opts.throwOnce = undefined;
      throw err;
    }
  }

  async chat(request: ChatModelRequest): Promise<ChatResponse> {
    this.record(request);
    if (this.opts.latencyMs > 0) await new Promise(r => setTimeout(r, this.opts.latencyMs));
    return this.nextResponse(request);
  }

  async *chatStream(request: ChatModelRequest): AsyncIterable<ChatStreamChunk> {
    this.record(request);
    const resp = this.nextResponse(request);
    if (resp.reasoningContent) yield { reasoningDelta: resp.reasoningContent };
    const text = resp.content ?? '';
    for (let i = 0; i < text.length; i += 4) {
      if (this.opts.latencyMs > 0) await new Promise(r => setTimeout(r, this.opts.latencyMs));
      yield { contentDelta: text.slice(i, i + 4) };
      if (i === 0) await this.opts.hold?.(request);
    }
    // 与真实 provider 一样，生成工具调用的参数时按调用的序号报进度（这里每个调用报两次：刚有名字、参数生成完）
    for (const [index, call] of (resp.toolCalls ?? []).entries()) {
      if (!this.opts.progress(index)) continue;
      const { name, arguments: args } = call.function;
      yield { toolCallProgress: { index, name, charsAccumulated: 0 } };
      yield { toolCallProgress: { index, name, charsAccumulated: args.length } };
    }
    // 与真实 provider 的流契约对齐（ollama/openai 均把最终 toolCalls 挂在 done chunk 上，
    // agent 的 consumeStream 也只从 done chunk 读取）；单独 yield {toolCalls} 会被丢弃。replay 与结束原因同样随 done 给出
    yield {
      done: true,
      usage: resp.usage,
      ...(resp.toolCalls ? { toolCalls: resp.toolCalls } : {}),
      ...(resp.replay ? { replay: resp.replay } : {}),
      ...(resp.finishReason ? { finishReason: resp.finishReason } : {}),
    };
  }
}

export function createMockLLMPlugin(options: MockLLMOptions = {}) {
  const service = new MockLLMService(options);
  return definePlugin({
    name: '@aalis/test-fixture-mock-llm',
    uses: { provide, events },
    apply({ provide, events }) {
      // 能力挂在 handle 自身的 `capabilities` 字段上，不是 provide 的选项
      provide.use(llm, metered(service, events.use), { entryId: `${service.providerId}/${service.id}` });
    },
  });
}
