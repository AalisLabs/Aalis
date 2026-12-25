// ----- Agent 服务接口（完整定义）-----
//
// 提供 AgentService 完整契约 + agent:* 钩子声明。
//
// 第三方插件若要 augment HookContextMap 的 agent:* 键，需要把本包加入
// 依赖（或 import 一次 side-effect）以确保 TS 编译期看到 augmentation。

import type {} from '@aalis/api-contributions'; // declaration merging 锚点（下方 ContributionPointMap 增强）
import type {} from '@aalis/api-events'; // declaration merging 锚点（下方 EventMap 增强）
import type {} from '@aalis/api-hooks'; // declaration merging 锚点（下方 HookContextMap 增强）
import type { ChatResponse, LLMModel, ModelRef } from '@aalis/api-llm';
import type { ToolCallRequest, ToolDefinition } from '@aalis/api-tools';
import { defineService } from '@aalis/core';
import type { TextRef } from '@aalis/schema-i18n';
import type { IncomingMessage, Message, TurnRecord } from '@aalis/schema-message';

/**
 * Agent 服务 —— 对话编排引擎
 *
 * 负责接收用户消息并编排完整的对话流程：
 * 组装系统提示、加载历史、调用 LLM、执行工具调用循环、发出回复。
 *
 * 外部插件可以注册自己的 AgentService 来完全接管或扩展对话编排逻辑。实现者遵守以下约定，会话服务回看历史、标「未发出」
 * 依据它们：
 * - 落库的回复与工具结果在元数据里按 schema-message 登记的键（WellKnownMetadataKeys）记下回合与调用的 id、
 *   这一轮的模型与 token、她在这个平台上的身份；
 * - 房间里一轮只把最后一条回复交给平台，工具调用前的话和没过定稿校验的版本不发出。后者的时间线和推流规则见 `agent:reply:before` 的 `rejection`。
 * - 输入在进入一轮时经 message-archive 归档（archiveIncoming 带这一轮的回合 id 与进入方式，记成登记的键 TurnId、TurnEntry；
 *   经 arrive 一到就记下的只补那一条，不带回合）。下文的「归档」都指经 archiveIncoming 记下或补完；一到就记下的那一条之后被放掉、
 *   丢掉或拦下时照样留在历史里。每一轮在 agent:turn:after 之前写一条回合记录（登记的键 TurnRecord：结局、来源与截断点，截断点是
 *   这一轮第一条输入的位置与同一会话此前截断点中较晚的一个），记在最后落库的那条回复上，没有落库回复的一轮另落一条带回合 id、它与这一轮
 *   时间线的事件标记。会话服务按这两样还原时间线：不交回合时，输入不归进这一轮；不写回合记录时，历史里没有这一轮的结局与来源，压缩找不到
 *   截断点、不压一到就记下的话。读会话历史当这一轮的上文时跳过截断点之后一到就记下、还没补成最终样子的各条（schema-message 的
 *   afterCut：还在判定、排着或插进这一轮的话，插进来的作为输入交给模型）；那时已判完、补成了最终样子的照常在上文里。被停下或被
 *   打断的一轮在历史里已有这一轮的输入或工具调用时，参考实现在回合记录之前另落一条停下标记（schema-message 的 TurnStopped，被停下
 *   的有 abort 交来的 by 时写是谁，被打断的写原因），只给下一轮的模型看，会话服务不画它。
 * - 一轮被打断（结局 interrupted）：参考实现停下时（停机、重载、停用）还在跑的一轮，与模型请求抛出 api-llm 的 TransientError（重试
 *   用尽，或流式交出一块之后断开）的一轮。被停下（停止键、/stop、打断、禁言等，结局 aborted）与出错（别的错误，结局 error）都不算。
 *   断网的那一种往会话发一句「[被打断] 原因」（只转述的宿主通知那一轮不发），停下时的不发
 */
export interface AgentService {
  /**
   * 交一条入站消息；返回时这条输入已落定（所在的一轮结束，或它被放掉、被丢掉）。按调用的先后交进自己的通道：交进通道之前只在会话
   * 被按住（清消息历史、删会话）时让出，按住期间到的放开之后按调用的先后交进。网关据此调了就让同一会话后到的往下交。进了自己的通道
   * 时在消息上标交接完的时刻（schema-message 的 handedOver）。入口记下这个会话的代号
   * （api-session-manager 的 generationOf），交给自己的通道之前（按住期间等着的放开之后）判删没删过（deletedSince），删过的是会话
   * 删除之前的一代：放掉、不归档。等着的时候又清了一次消息历史、清成了的（会话记录上的 historyClearedAt 变了）同样放掉、不归档；来时正在
   * 清的是清空期间到的，照常处理。
   *
   * 自己停下（停机、重载、停用）时还没进一轮的交回 'returned'，人说的话与宿主注入（带 source）都是，由网关等 agent 回来再交同一条。
   * 交回之前照到的样子记进聊天记录（消息存档的 recordArrival，同一到就记的话；记过、还在的不另记），记失败的照样交回，再交时补那一条；
   * 没有再交的（停机）留在历史里。清消息历史（{@link clearing}）时已在通道里、还没进一轮的宿主注入也交回 'returned'、不记：清成了没有由网关判，
   * 清成了的放掉，没清成的再交；人说的话这时不交回。等按住的放开时连排着的一起叫停了（{@link abort} 的 queued）的，放开之后都交回
   * 'returned'、不记：由网关放掉、记进历史，网关那里没叫停的再交
   */
  handleMessage(message: IncomingMessage): Promise<'returned' | undefined>;
  /**
   * 一条入站消息到了：网关在指令相位之后、判定要不要回之前交来，等它返回再往下走。群里（有聊天窗口的会话）不带来源的话在这里
   * 记进聊天记录（消息存档的 recordArrival，记下的时间戳写在消息的 recordedAt 上），之后这条输入在哪一步落定都只补那一条、不另记
   * （那一条已被删掉的，如清了消息历史，进了一轮时在它到的位置另记，没进一轮的不写回来），聊天记录因此按到的先后排；别的照旧在进了一轮或被放掉时记。会话被按住
   * （清消息历史、删会话）期间到的等放开再记，放开时会话已换了一代（删除开始了）的、等着的时候又清成了一次的不记。清消息历史在清之前等这里正在
   * 写的写完。
   * 参考实现另记下这条到了：之后交进通道时，在跑的一轮开出之前就到了的不算这一轮开出之后才到的话（会话的新消息进来的方式只对后者
   * 起作用）
   */
  arrive(message: IncomingMessage): Promise<void>;
  /**
   * 停下这个会话在跑的一轮。turnId 给了而对不上（那一轮已经结束或换成了新一轮）时什么也不停；queued 为真时连同排队与待插入、
   * 还没进一轮的输入一起放掉（不开轮，在这个会话在跑的一轮收尾时归档，不带回合 id，归档完这一轮才落定），否则它们照常开下一轮；还没交给它的
   * 由网关的 abort（api-gateway）放掉，等按住的放开、还没进自己通道的交回给网关，连排着的一起叫停的一方两样都调；reason 只写进回合结束
   * 那一行日志，不进界面与回合结局。by 是停下这一轮的那一个人（平台与账号）；不给即没有具体的人（停机、清历史、删会话、禁言，或发出的
   * 不是恰好一个人等）。返回是否停下了在跑的一轮，调用方据此分辨「turnId 对不上」
   */
  abort(
    sessionId: string,
    options?: { turnId?: string; queued?: boolean; reason?: string; by?: { platform: string; userId: string } },
  ): boolean;
  /**
   * 清这些会话（不给即全部会话）的消息历史时由发起清理的一方调，clear 是整条清理（memory:clear 链连同默认动作；会话管理删会话时
   * 交来的先删各级子会话、叫停会话名下的事（api-session-manager 的 session:holdings）、发 session:deleted，再跑这条链）：先停下在跑的
   * 一轮、放掉排着与待插入的输入，等在跑的一轮落定再跑 clear；从停下到 clear 结束按住这些会话，这期间到的输入等它结束再处理（不
   * 开轮，不会回了话又被清掉）。放掉的宿主注入交回给网关（见 handleMessage）；人说的话清成了不归档，没清成的（会话记录上清空的时刻
   * historyClearedAt 没变）照 abort 放掉的归档、不开轮，归档完才放开那个会话。停下与按住都在各家清理之外，不看它们在清理链上的位置。实现者自己登记的 session:holdings 的 stop 与
   * session:deleted 监听在这次按住之内被调用，不能等按住放开。实现者自己停下途中调不到它：各会话还要写进历史的收尾经会话管理的
   * betweenClears，之后的清空等它写完再清。reason 同 abort 的，只写进回合结束那一行日志
   */
  clearing(sessionIds: readonly string[] | undefined, clear: () => Promise<unknown>, reason?: string): Promise<void>;
  /**
   * 这个会话某一刻空闲时落定：调用之前交来的输入都落定了，没有在跑的一轮、排着与待插入的，也没有按住期间交来、还没交进通道的（叫停放掉的不算）。
   * 网关让排队的指令等它
   */
  idle(sessionId: string): Promise<void>;

  /**
   * 把这个会话本会话层的对话模型设成 model（写进会话设置）：子代理插件给子会话指定模型时，在建好之后、发首条消息之前调。
   * 会话设置不在或写入被拒时抛错
   */
  assignModel(sessionId: string, model: ModelRef): Promise<void>;

  /**
   * 接着这个会话的上下文问一句：用这个会话最近一次发给模型的请求（模型、消息、工具定义原样，工具结果的图片除外）接上那次的回复，末尾接一条用户消息，
   * 这一次不许调工具，返回模型的回复。最近一次请求用不上时（还没发过、重启过、之后会话的历史结构变了、会话的模型换了）按下一轮的
   * 组法现组一份（同 token:request 的快照），这时只有开头能命中缓存。末尾那条用户消息由 compose 按这次请求写出。不记用量事件
   * （token:usage）。模型失败、在输出上限处停下照实交回 finishReason，由调用方判
   */
  followUp(sessionId: string, ask: FollowUpAsk): Promise<FollowUpReply>;
}

/** {@link AgentService.followUp} 要问的一句 */
export interface FollowUpAsk {
  /**
   * 写出末尾那条用户消息与这次请求的输出上限。history 是这次请求里出自会话存档的消息（带时间戳，含那次的回复，按出现次序）；
   * model 是这次用的模型；room 是末尾这条消息与输出上限合计至多能占的 token：模型窗口减去这次请求其余部分（消息与工具定义）。
   * density 是没量过的内容每个估算的 token 按几个算（1 到 1.5）：末尾这条占多少按 api-llm 的 estimateTextTokens 乘它算。合计
   * 超过 room 的，模型服务会拒绝。
   * 返回的 maxTokens 不得超过模型的 maxOutputTokens（没有时 4096）与窗口四分之一中较小的，超过时 followUp 拒绝、不调模型。抛错时
   * followUp 以它拒绝、不调模型
   */
  compose(context: { history: readonly Message[]; model: LLMModel; room: number; density: number }): {
    prompt: string;
    maxTokens: number;
  };
  /** 用途，记账用（如「摘要」） */
  purpose: string;
  signal?: AbortSignal;
  /** 思考档：缺省用模型的后台调用档位 */
  think?: string;
}

/** {@link AgentService.followUp} 的回复 */
export interface FollowUpReply {
  content: string;
  finishReason?: ChatResponse['finishReason'];
}

/**
 * 一轮里的一条输入。archived 是这条归档进会话历史的那一条，在 agent:turn:before 的默认动作里归档之后才有；没有归档的输入
 * （空闲开话题的提示、归档失败）一直没有
 */
export interface TurnInput {
  readonly message: IncomingMessage;
  archived?: Message;
}

// ----- Agent 域钩子声明（通过 declaration merging 注入 @aalis/api-hooks 的 HookContextMap）-----

declare module '@aalis/api-hooks' {
  interface HookContextMap {
    /**
     * 每条输入至多一次（逐条处理），在它交给 agent 的通道之后：会话空闲时开轮的那一条在 agent:turn:before 的默认动作里跑，是
     * 这一轮的第一步；待插入与排队的交给通道时就跑，处理完才进一轮（由排着的输入开的一轮，第一步等这一批处理完）。还没开始
     * 处理就被拦下的一轮、或被清消息历史与删会话作废的，不再处理。next 之前可以改写这条（如把图片转成文字、解析文件），换成别的
     * 对象时用它的展开拷贝：消息上的普通属性（一到就记下的 recordedAt、交接完的 handedOver 等）哪种拷贝都带着；媒体服务记在消息
     * 对象上的这一次识别只有展开拷贝带着，结构化克隆、JSON 拷贝算另一条消息，再识别一遍（api-media 的 processMessage）。之后
     * 这条按交回的那个对象认（进一轮、插入、归档）。不调 next 即丢弃这条：从所在的一轮、待插入或排队里撤出，不归档。默认动作只把
     * 这条记成处理完，放行即返回
     */
    'agent:input:before': {
      message: IncomingMessage;
      /**
       * agent 这次激活的中止信号：agent 停用、重启、停机时断开，中间件替这条做的识别、下载、解析随之停下（不再等的照常放行，
       * 这条照常往下交）；这一轮被停下时不断开，处理照样做完
       */
      signal: AbortSignal;
    };
    /**
     * 一轮开出时。turnId 是 agent 在回合开始时生成的回合 id，这一轮的流式片段、工具调用、用量与回合结束都带同一个；inputs 是
     * 这一轮的输入，同一轮的输入会话与来源相同（来源取 inputs[0].message.source）。默认动作是这一轮的全部：第一步等开轮这一批
     * 逐条处理完（agent:input:before），再按先后归档、跑这一轮。会话空闲时开的一轮，开轮那一条到这一步才开始处理：中间件放行
     * 之前看到的是还没处理的那一条，不调 next 即不处理它；由排着的输入开的一轮，这一批交给通道时就已开始处理，中间件可能看到
     * 已经处理完的，不调 next 也不撤回已经做的处理。放行之前各项都还没有 archived；读历史时一到就记下的已在其中，别的还没有。inputs 是活的：开轮这一批
     * 处理完时各项换成处理后的那一条、被丢掉的撤出，插进来的输入在送进模型之前追加到末尾；这一批都被丢掉时这一轮不调模型、
     * 不归档，同被拦下。不调 next 即这一轮不跑：输入不归档、不发 agent:turn:after，agent 照发流结束标记（前端据此收起加载）
     */
    'agent:turn:before': { turnId: string; sessionId: string; inputs: readonly TurnInput[] };
    /**
     * 一轮 agent 处理结束时触发，回复已发出或这一轮已静默、被停下、被打断、出错。这一轮在 agent:turn:before 被拦下时不触发。
     * 结局为 replied 时最终回复已写进会话历史（存档写入失败时除外：记一条警告，回复照发）：它在最后一次模型调用之后落库，
     * 不在那次用量的 historyMessages 里；其余结局不落库最终回复
     */
    'agent:turn:after': {
      /** 这一轮的输入，与 agent:turn:before 的同一份 */
      inputs: readonly TurnInput[];
      reply: string;
      outcome: TurnRecord['outcome'];
      /**
       * 结局为 error 或 interrupted 时的一句原因（会话记下它，界面上出错、被打断的会话据此写原因）；其余结局不带。可以是文字对象
       * （@aalis/schema-i18n），给人看的经出口渲染，给模型或写日志的取 toSource
       */
      error?: string | TextRef;
      sessionId: string;
      turnId: string;
    };
    'agent:tool:before': { name: string; args: Record<string, unknown>; toolCallContext: ToolCallRequest };
    /**
     * 一次工具调用执行完：result 可以改写（回给模型、落库的都是改写后的）。metadata 是这次工具结果落库时 tool 消息的元数据，
     * 中间件写进去的键随结果落库，供回看历史的一方还原这次调用的结局（如会话服务记下的审批结算、发进房间的消息已被收下）；
     * 回合与调用的 id（登记的键 TurnId、CallId）由 agent 写，中间件不写这两个键
     */
    'agent:tool:after': {
      name: string;
      result: string;
      toolCallContext: ToolCallRequest;
      metadata: Record<string, unknown>;
    };
    /**
     * 一版回复定稿之前。回复经结构化输出时，content 是模型交出的整串信封，默认动作用人设服务随系统提示给的函数（api-persona 的
     * getReplyReader）解开它：中间件在 next 之前看到的是信封，之后是解开的结果
     */
    'agent:reply:before': {
      content: string;
      archiveContent?: string;
      /**
       * 回复的可见正文（用户实际看到的文本）。缺省时 agent 以 `content` 为可见正文；`content` 不是
       * 可见正文时应填写，如人设的客户端渲染模式下 `content` 保留整串 JSON 交给前端解码。
       * 与落库内容不同时，agent 把它写进 assistant 消息的 metadata（键为 schema-message 的
       * `WellKnownMetadataKeys.VisibleContent`）。
       */
      visibleContent?: string;
      sessionId: string;
      platform?: string;
      /**
       * 这一版回复不合格（如结构化输出解不开）：一句给人看的原因（可以是文字对象）。agent 把它记进时间线（schema-message
       * 的 ContentSegment rejected）并推一条流式消息。只转述宿主通知时，agent 不为不合格的那一版记 rejected，也不推流。
       * 重试过的次数（attempt）不到 `maxRetries` 时，agent 带上 retryFeedback 请模型重写，到了就丢掉正文，这一轮不回复
       */
      rejection?: string | TextRef;
      /** 重试时附给模型的反馈（系统消息）：失败原因与修复要求。只在写了 rejection、还要重试时用 */
      retryFeedback?: string;
      /**
       * 当前已重试的次数（首次进入 hook 时为 0；agent 每次重试后递增）。
       * 中间件用此判断「这是第几次解析这一轮的回复」。
       */
      attempt?: number;
      /**
       * 最多重试几次：第一版判不合格时由解开它的函数或中间件写，agent 据此决定循环次数。缺省视为 0（不重试）
       */
      maxRetries?: number;
    };
    'agent:llm:before': {
      messages: Message[];
      tools: ToolDefinition[];
      /**
       * 这一轮的主模型能亲眼看图（agent 按模型服务登记的能力填，与工具上下文的 acceptsImages 同一个值）：
       * 媒体等按它决定当轮附件交原图还是交描述
       */
      acceptsImages: boolean;
      sessionId?: string;
      platform?: string;
      /**
       * 本回合入站消息的系统侧来源标识；真人消息缺省。
       * 与 IncomingMessage.source 同义，供钩子区分内部注入与真人回合。
       */
      source?: IncomingMessage['source'];
      /** 这一轮的中止信号：这一轮被停下时，钩子里替它做的下载、抽帧等随之停下，抛中止原因；不在回合里的干跑不带 */
      signal?: AbortSignal;
      /**
       * 干跑标记表示在回合外组装快照，可用于 token:request 估算或 followUp 重建模型请求。
       * 昂贵/有副作用的注入者(向量检索、档案加载)据此跳过——代价是快照略微
       * 低估这些块的体积,真实回合的统计不受影响。
       */
      dryRun?: boolean;
    };
    'agent:llm:after': { response: ChatResponse; messages: Message[] };
  }
}

// ----- agent:prompt 贡献点（通过 declaration merging 注入 @aalis/api-contributions 的 ContributionPointMap）-----

/**
 * 提示词锚位——组装器的槽位词汇表（封闭联合，新增锚位是纯增量的类型变更）：
 *
 * - `identity`：紧贴首条 system（persona）之后。你是谁 / 对话者是谁
 *   （行为准则等低频变动的身份材料）。
 * - `knowledge`：头部 system 区末尾（第一条历史或本轮块之前，历史
 *   为空时同样在本轮诸块之前），先于 context。可用能力与操作知识
 *   （技能清单、已激活技能正文）。
 * - `context`：头部 system 区末尾，居 knowledge 之后。**会话级稳定**的对话
 *   上下文（会话摘要）。
 * - `turn-context`：本轮的输入之后——**按当前轮取材**的背景材料（向量检索记忆、
 *   跨会话片段、发言者档案/关系、文件清单）。本轮的输入是真人的话，没有时是指令块
 *   （委派任务、宿主通知、空闲开话题的提示，即 injector 属于 schema-message 的
 *   DIRECTIVE_KINDS 的块）。回合外的快照没有本轮的输入，落尾（材料不依附于输入——这点
 *   与 turn-hint 的弃置不同）。历史里的 user 消息不是本轮的，不作落点。
 * - `turn-hint`：本轮开头的最后，居 turn-context 与 agent 说明本轮输入的各块（易变块、
 *   「对谁说的」等）之后，再往后才是本轮的工具调用。仅与当前这一轮相关的即时提示（群聊
 *   时间线提醒、特殊事件说明）。没有本轮的输入时该槽弃置。有输入插进来时，这个锚位的贡献
 *   按插进来的那几条另 build 一次，排在它们之后；先前的不动。
 *
 * 后两个锚位的内容说到本轮的输入时，输入在它们上面，不在下面。
 *
 * ## context 与 turn-context 的分界：内容每轮变不变
 *
 * 相邻两次请求的开头逐字相同的一段越长，模型服务的前缀缓存能复用的越多。历史（只往后加、定期压缩）
 * 是请求里最大的稳定块，本轮的输入下一轮就是历史的末尾；把「按当前消息检索」的材料放在它们**之前**，
 * 它们就不在相同的一段里。
 * 故约定：**每轮必变/换发言人即变的材料放 turn-context（输入后），
 * 会话级稳定、偶发才变的放 identity/knowledge/context（历史前）**。
 *
 * 同槽内多块按全局键码元序排布——**顺序确定但无语义**，契约要求同槽贡献
 * 互不依赖先后；若两块内容有顺序依赖，它们应属于同一个贡献（build 返回
 * 数组，块间保序）。
 */
export type PromptAnchor = 'identity' | 'knowledge' | 'context' | 'turn-context' | 'turn-hint';

/**
 * build 的只读视图——贡献者能看到的全部信息。
 *
 * 贡献者不掌握控制流：看不到同批新产出，快照保留无需重建的贡献，不能改写 messages，
 * 不能影响排布；只能决定"这一轮交不交料、交什么"。
 *
 * `messages` 是组装开始时的浅拷贝快照：build 之间并行执行，禁止（也无法
 * 经由本数组）改写真实消息序列；消息对象本身未深拷贝，不要变更其字段。
 */
export interface PromptContributionView {
  readonly sessionId?: string;
  readonly platform?: string;
  /**
   * 这一轮的输入（与 agent:turn:before 的同一份，已归档的带 archived）；`turn-hint` 按插进来的几条另 build 时只有那几条；回合外的
   * 快照为空
   */
  readonly inputs: readonly TurnInput[];
  /** 本贡献构建超时或所属回合取消时中止；应传至底层请求，并在异步步骤之间检查。 */
  readonly signal?: AbortSignal;
  /**
   * 干跑标记表示在回合外组装快照，可用于 token:request 估算或 followUp 重建模型请求。
   * 昂贵/有副作用的构建（向量检索、档案加载）据此返回 null 跳过——代价是
   * 快照略微低估这些块的体积，真实回合的统计不受影响。
   */
  readonly dryRun: boolean;
  /**
   * 这一次调用的模型的上下文窗口（token，模型服务登记的 contextLength），按窗口比例定量的贡献据它算。参考实现在真实回合与
   * token:request 的快照里都填
   */
  readonly contextWindow?: number;
  /**
   * 这一轮给模型的工具名。模型不会用工具、会话没选上任何工具、只转述通知的一轮为空。叫她调某个工具的贡献，这里没有它就不写
   */
  readonly tools: ReadonlySet<string>;
  readonly messages: readonly Message[];
}

/**
 * `agent:prompt` 贡献点的 spec——经 `contributions.contribute('agent:prompt', spec)` 注册
 * （描述符来自 @aalis/api-contributions）。
 *
 * - `id`：局部幂等键（如 'context'、`activation:${skillName}`），登记时由贡献点绑定层
 *   冠以本激活 id 前缀成全局键 `${激活 id}/${id}`；全局键即物化块的 `metadata.injector`
 *   （token 统计 / 裁剪 / 幂等识别的归属标识）。
 * - `build`：每次组装提示词时由组装器调用（含工具循环各轮，已物化且未声明 rebuildEachCall 的贡献
 *   按全局键跳过）。参考实现也跳过本轮已超时的贡献。返回 null 表示本次不交料，返回数组表示
 *   多块，块间保序、共用同一全局键。**抛错只导致本贡献缺席，不影响他人、
 *   不中断流程**（与 hooks 的上溯中断相反，这是设计意图）。
 */
export interface PromptContribution {
  id: string;
  anchor: PromptAnchor;
  /** 每次组装先撤下该贡献的块，再按当前登记与会话状态构建。用于回合中会失效的内容。 */
  rebuildEachCall?: true;
  build(view: PromptContributionView): string | readonly string[] | null | Promise<string | readonly string[] | null>;
}

declare module '@aalis/api-contributions' {
  interface ContributionPointMap {
    'agent:prompt': PromptContribution;
  }
}

// ----- token:usage 事件契约 -----

/** token:usage 事件的 11 桶 prompt 构成明细（单位：token 数） */
export interface TokenUsageBreakdown {
  system: number;
  persona: number;
  memorySummary: number;
  memoryVector: number;
  skills: number;
  platform: number;
  systemOther: number;
  /** systemOther 的按注入者明细(injector 标签 → tokens),诊断预算争抢用 */
  injectors?: Record<string, number>;
  history: number;
  toolResults: number;
  toolDefs: number;
  reservedForReply: number;
}

/**
 * 用量拆分表的一项：显示名由产出方给（可以是文字对象，出口按读者语言渲染），界面按 {@link TokenUsageEvent.parts} 的次序画行、
 * 不认分项的键。injectors 按原始注入者标签统计，提示贡献块用全局键「插件实例 id/局部 id」，内置块可用单独的标签。
 */
export interface TokenUsagePart {
  label: string | TextRef;
  tokens: number;
  injectors?: Record<string, number>;
}

/**
 * 一次模型调用的输入用量：agent 在每次调用模型之后发一次（首次调用、工具循环里的每次调用、格式重试），调用抛错的那次不发；
 * 回应 token:request 时按会话现组一份消息列表发快照，不调用模型。
 *
 * used 是这次调用的输入 token：取模型服务返回的 promptTokens，没有返回、为 0 或小得明显不实时（以及快照）是按发出的消息与工具定义
 * 算出的估计。
 * breakdown 与 parts 是同一份输入按来源的拆分：各来源占多少按估算，再折算到 used，各项之和与 used 只差取整的零头。breakdown 是按
 * 固定桶的数，供程序判断；parts 是同一份数按显示的次序排好、带显示名的拆分表（不含为回复预留的 maxTokens），供界面照画。
 *
 * 消费方拿它做会话的用量条目、回合结束时判定自动压缩、AI 自检工具。
 */
export interface TokenUsageEvent {
  sessionId: string;
  /** 所在回合的 id；回应 token:request 的快照不在任何回合里，缺省。按用量触发动作的消费方据此排除快照 */
  turnId?: string;
  platform: string;
  contextWindow: number;
  maxTokens: number;
  /** 裁剪预算，照 contextWindow 算的整份：裁短了重发才收下的也报它，裁没裁过看 trimmed */
  tokenBudget: number;
  used: number;
  usageRatio: number;
  /** 这次调用经过了硬裁剪：组装后的整份放不进 tokenBudget（不一定真裁掉了内容），或模型没有收下、裁短了重发 */
  trimmed: boolean;
  /**
   * 没经过硬裁剪的消息列表里，历史与工具结果占的 token，与 used 同一口径（breakdown 的 history、toolResults 两项按发出的列表算）：
   * 裁掉的部分仍在会话历史里，全量压缩能把它们一并压掉
   */
  untrimmedHistory: number;
  /** 这次调用的回复（正文、思考与工具调用）放进之后的输入里占的 token：按 used 对估算的比例折算，每个估算的 token 至多算 1.5；快照为 0 */
  reply: number;
  /**
   * 会话历史的条数：这一轮开头会话的活跃历史条数（含这一轮开轮的输入，也含条数线之外、没发给模型的部分），加本回合到这次
   * 调用为止追加的工具调用与结果（插进来的输入、随它们带上的夹在中间的话与它们一样按追加计，这一轮读历史时已在其中的不重复计）。只数对话消息，事件标记（schema-message 的 CONTROL_KINDS）
   * 不算，与 api-memory 的 countHistory 同一口径。与硬裁剪无关；快照只有活跃历史条数
   */
  historyMessages: number;
  /** 这一轮的历史条数上限（会话设置「历史条数上限」，0 为不按条数）：摘要插件按它判定按条数压缩 */
  historyLimit: number;
  breakdown: TokenUsageBreakdown;
  parts: TokenUsagePart[];
}

declare module '@aalis/api-events' {
  interface EventMap {
    'token:usage': [usage: TokenUsageEvent];
    /**
     * 请求 agent 重发某会话的最新 token:usage 快照。
     * 发射方：会话服务（订阅时还没有这个会话的用量；会话历史的结构变了之后，即压缩做完、清掉消息历史与 history:changed；房间不填，
     * 其余填连接或那次用量的入口平台）。
     * platform 是调用方的入口平台，没有出生平台的会话（WebUI 的会话等）的快照按它选档；缺省时 agent 对
     * IM 房间按会话管理记下的出生平台（子会话取根会话的）、其余按 'webui' 兜底。
     */
    'token:request': [req: { sessionId: string; platform?: string }];
    /**
     * 这个会话排着与待插入的输入里逐条处理完的，按入队先后。一条列进去之后一直列到它归档、被放掉或被丢掉：从排着或
     * 待插入进了一轮的照样列着，归档了才移走（一到就记下的在历史里与这里同时出现，补完那一条才移走）。列表变了时发。发射方：agent 的提供者
     */
    'agent:queue': [state: { sessionId: string; waiting: readonly IncomingMessage[] }];
  }
}

// ===== 服务描述符 =====

export const agent = defineService<AgentService>('agent');
