// 本插件自己的原文字典：显示名与配置项，发到会话里的「[系统]」「[错误]」「[被打断]」与 LLM 解析失败的说明，用量拆分表的分项名，
// 按会话字段的称呼与说明，/stop 与 /bg 的说明与回复，删会话时列出的会话名下在跑的回合的称呼，/model 与 /persona 的说明与分页
// 回复，回复没过定稿校验的原因，没装识图插件时这一轮的图看不了、读不出的说明（写给模型，用原文）
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  displayName: '默认 Agent',
  systemPromptLabel: '行为准则提示词',
  systemPromptDescription: '定义 Agent 的行为准则。当人设插件存在时，身份描述由人设提供，此处仅作为行为指令追加。',
  memoryTokenBudgetLabel: '注入内容的额度（占模型窗口的比例）',
  memoryTokenBudgetDescription:
    '裁掉历史后仍超预算时，如果注入的系统消息（技能、摘要、记忆等）的估算 token 总量超过模型窗口的这一比例（0 到 1），代理会按比例截短各块。每块至少保留 200 字符，不足的保留全文，合计可能超过该比例。整份请求仍超预算时，代理才开始删块。',
  promptBuildTimeoutMsLabel: '提示词贡献构建超时 (ms)',
  promptBuildTimeoutMsDescription: '组装提示词时等每一块内容的上限，超时的那块本轮不加入，其余照常。0 表示不设限。',
  toolResultMaxRatioLabel: '工具结果最大比例',
  toolResultMaxRatioDescription:
    '单条工具结果（按 token 估）占上下文窗口的最大比例 (0~1)，超出则截断。例如 0.15 表示 15%',
  trimThresholdRatioLabel: '裁剪触发比例',
  trimThresholdRatioDescription:
    '裁剪预算占上下文窗口的比例，再扣去最大输出、安全余量与本次工具定义。默认 1.0 用满窗口，调低可提前裁剪。压缩时机在会话设置的「自动压缩线」与「历史条数上限」里调。',
  systemNotice: '[系统] {why}',
  contextFull: '本轮输入与工具调用裁剪后仍超出模型窗口（{limit} token），无法继续请求。',
  outputUsedUp:
    '模型写到输出上限，回复还没写完，多半是思考用掉了大半。可以再试一次；常这样就把思考档位调低，或调大这个模型的「最大 Token」（至多用到「上下文长度」的四分之一，不够时连它一起调大；上限由服务商报的，调了没用）',
  outputFiltered: '这次回复被模型服务商的内容审查拦下了。换个说法再试，或换一个模型',
  cutOff: '（已在长度上限处截断）',
  filteredOff: '（已被服务商的内容审查截断）',
  turnError: '[错误] {error}',
  turnInterrupted: '[被打断] {error}',
  agentStopped: '处理消息的插件停下了',
  modelStopped: '模型插件停用或重载了',
  llmNone: '未找到任何具备 chat 能力的模型 —— 启用着的模型提供者都没有能对话的模型。',
  llmNotFound: '配置指向的模型不存在：{wanted}。当前可用：{models, list}{more}。',
  llmMore: ' 等 {count, number} 个（用指令 model 查看全部）',
  llmUnresolved:
    '模型解析失败：能力过滤后有 {count, number} 个可用 entry，但解析时一个都没取到（服务可能正在装卸中，稍后重试）。',
  partHistory: '历史消息',
  partToolResults: '工具结果',
  partToolDefs: '工具定义',
  partPersona: '人设',
  partMemorySummary: '对话摘要',
  partMemoryVector: '向量记忆',
  partSkills: '技能',
  partPlatform: '平台提示',
  partSystemOther: '其余系统提示',
  llmLabel: '模型',
  llmDescription:
    '这个会话用的对话模型。没设时跟随服务偏好：先看给本插件设的偏好，再看全局偏好，都没有时用第一个可用的对话模型',
  llmUnset: '跟随服务偏好',
  thinkLabel: '深度思考',
  thinkDescription: '可选的档位随所用的模型；没设或当前模型没有这一档时按模型的默认档',
  thinkUnset: '按模型的默认档',
  whileBusyLabel: '新消息进来的方式',
  whileBusyDescription:
    '一轮在跑时新来的话怎么进。处理时追加：插进这一轮，下一次调用模型时带上；结束后追加：等这一轮结束再开下一轮；打断：停下这一轮（同停止键，没说完的话不留），新来的话开下一轮，这个会话里谁的话都能打断。定时任务、通知这类不是人说的话不受这一项影响，照旧排队；它们开的一轮也不被打断，新来的话等它结束',
  whileBusyJoin: '处理时追加',
  whileBusyQueue: '结束后追加',
  whileBusyInterrupt: '打断',
  maxToolIterationsLabel: '最大工具迭代',
  maxToolIterationsDescription: '一轮里工具调用循环的最大次数；没设即不限，卡在工具调用里的一轮只能手动停下',
  maxToolIterationsUnset: '不限',
  historyLimitLabel: '历史条数上限',
  historyLimitDescription:
    '发给模型的会话历史最多这么多条，超过时丢掉最早的一半（会话历史本身保留）；装了摘要插件时，到这个条数就压缩。0 表示不按条数，只按自动压缩线压缩',
  stopDescription: '停下本会话在跑的一轮；排着的消息照常开下一轮。这一轮里说过话的人和 owner 能停',
  stopped: '已停下这一轮',
  stopIdle: '没有在跑的一轮',
  stopDenied: '只有这一轮里说过话的人和 owner 能停',
  bgDescription:
    '把在跑的工具调用转到后台；只转这一轮里在前台跑、可以转到后台的，这一轮接着走。同一步里后面还排着几条时，转走一条，下一条才开始，要转它就再发一次。这一轮里说过话的人和 owner 能用',
  bgMoved: '已把 {count, number} 个工具调用转到后台',
  bgNone: '没有在前台跑、可以转到后台的工具调用',
  bgDenied: '只有这一轮里说过话的人和 owner 能把工具调用转到后台',
  holdingsLabel: '在跑的回合',
  modelDescription: '列出/搜索可用对话模型。分页显示，-p 翻页',
  personaDescription: '列出/搜索可用人设（分页，-p 翻页）',
  pageOptionDescription: '页码（默认 1）',
  modelsLabel: '可用模型',
  personasLabel: '可用人设',
  pagedNoMatch: '无匹配「{keyword}」的{label}',
  pagedNone: '（无{label}）',
  pagedHeader: '{label}（共 {count, number}，第 {page, number}/{pages, number} 页）：',
  pagedHeaderMatching: '{label}（含「{keyword}」共 {count, number}，第 {page, number}/{pages, number} 页）：',
  pagedHint: '—— 翻页：{command} -p {next}　搜索：{command} <关键词>',
  pagedHintMatching: '—— 翻页：{command} {keyword} -p {next}',
  imagesUnviewable:
    '[附了 {count, number} 张图，看不了：这一轮的主模型没有登记看图能力，也没装识图插件；它能看图的话，在提供它的插件的「单模型能力覆盖」里把它的能力写全、带上 vision；不能、或那里没有这一栏，就装上「多模态媒体识别」并选一个识图模型]',
  imagesUnreadable: '[有 {count, number} 张图读不出来，没交给你]',
  toolCallsWithoutCalls: '回复以工具调用结束，却没带调用',
  retryToolCallRejected: '格式重试的回复带有工具调用',
  reportOnlyRejected: '只转述宿主结果的一轮，回复调了工具、是空的或漏了宿主给的链接',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({ ns: '@aalis/plugin-agent', language: 'zh-CN', source: SOURCE, locales: { en } });
