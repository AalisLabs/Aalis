// 本插件自己的原文字典：配置项与给人看的报错（经 agent 进会话、作插件失败原因）
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  baseUrlInvalid: 'baseUrl 不是有效的 URL，需写成完整地址，如 https://api.openai.com/v1',
  baseUrlQuery: 'baseUrl 不能带查询串或片段（? 或 # 之后的部分）：插件在它后面拼接路径',
  baseUrlCredentials: 'baseUrl 不能带用户名或密码（user:pass@），密钥请填在 apiKey',
  withCause: '{error} ← {detail}',
  hintAuth: '密钥无效或没有权限',
  hintPayment: '余额不足或需要付费',
  hintNotFound: '模型或地址不对',
  hintRateLimit: '请求过多或额度不足',
  hintUpstream: '上游服务故障',
  apiError: '{provider} API 错误 ({status})',
  apiErrorHint: '{provider} API 错误 ({status})：{hint}',
  upstreamMessage: '上游说明：{message}',
  seeLogs: '详情见日志',
  thinkingRejected:
    '这次请求按思考档位「{level}」发了思考字段：模型 {model} 不收思考字段时，在单模型能力覆盖里给它写不含 thinking 的能力；只是不认这个值时，改思考档位，或换思考档位的写法',
  apiKeyDescription: 'OpenAI API 密钥（本地服务可留空）',
  baseUrlLabel: 'API 地址',
  baseUrlDescription:
    '写到版本段为止，如 https://api.openai.com/v1；插件在后面拼 /chat/completions 与 /models。也可填其他兼容服务的地址。',
  customModelsLabel: '自定义模型',
  customModelsDescription:
    '手动添加的模型名称（每行一个或逗号分隔）。用于补充自动发现列表中未出现的模型。与自动发现重复时会提示去重。',
  discoverModelsLabel: '自动发现模型',
  discoverModelsDescription:
    '启动时向服务查询可用模型，之后可在 WebUI 刷新。服务不提供模型列表时关闭，这时只用自定义模型（必填），也不能刷新。',
  modelCapabilitiesLabel: '单模型能力覆盖',
  modelCapabilitiesDescription:
    '逐个模型指定能力。没写的模型能力为 chat、tool_calling、streaming、thinking，写了的为这里写的；都另加上适配器默认能力。不收思考字段的模型写成不含 thinking 的，就不发思考字段；能看图的模型要写上 vision。\n格式：<modelId>: <cap1>,<cap2>,...，每行一条。如：gpt-4o: chat,tool_calling,streaming,vision\n可用能力：chat / tool_calling / vision / streaming / thinking 等。',
  providerCapabilitiesLabel: '适配器默认能力',
  providerCapabilitiesDescription: '给所有模型额外加上的能力，逗号分隔。例：chat,tool_calling,streaming',
  timeoutLabel: '停顿超时（秒）',
  timeoutDescription:
    '多久收不到新的生成内容算超时，持续输出不算；不流式的请求要在这段时间内收到完整回复。模型不输出思考内容或输入很长时宜调大。0 为不限。',
  temperatureLabel: '温度',
  temperatureDescription:
    '0-2，越高越随机。不填就不发温度，后台任务在请求里自带的温度也不发，一律按端点自己的默认；填了之后，自带温度的请求按它自带的发，其余按这里的。OpenAI 官方的推理模型只收默认温度，要空着。',
  maxTokensLabel: '最大 Token',
  maxTokensDescription: '单次回复最大生成 token 数，须为正整数，否则实例转为出错',
  maxTokensParamLabel: '输出上限的字段',
  maxTokensParamDescription:
    '「最大 Token」写进哪个字段。多数兼容端点认 max_tokens；OpenAI 官方的推理模型只认 max_completion_tokens。',
  contextLengthLabel: '上下文长度',
  contextLengthDescription: '模型上下文窗口大小',
  thinkingParamLabel: '思考档位的写法',
  thinkingParamEffort: 'reasoning_effort：档位原样发（OpenAI 官方与多数兼容端点）',
  thinkingParamThinking:
    'thinking.type：off 关、on 开，其余值开启思考并作为 reasoning_effort 发（DeepSeek 风格的端点或中转）',
  thinkingParamDescription:
    '思考档位怎么写进请求。换写法时把思考档位、默认档位与后台调用档位一起改：thinking.type 写法常用 off, on，默认 on，后台 off。',
  thinkingLevelsLabel: '思考档位',
  thinkingLevelsDescription:
    '逗号分隔，由浅到深，写的是发给端点的值，按「思考档位的写法」写进请求。会话设置的「深度思考」从这里选。空着表示不能调档，请求不带思考字段。',
  thinkingDefaultLabel: '默认档位',
  thinkingDefaultDescription:
    '会话设置的「深度思考」没设、或设的那一档不在思考档位里时用这一档；须是思考档位里的一个，否则实例转为出错。思考档位空着时不用。',
  thinkingBackgroundLabel: '后台调用档位',
  thinkingBackgroundDescription:
    '摘要、会话标题、信息提取、识图这类后台的机械任务用这一档；须是思考档位里的一个，否则实例转为出错。思考档位空着时不用。',
  requestTimeout: 'LLM 请求超时：{seconds} 秒内没有收到新的生成内容，可在配置里调大 timeout',
  pluginClosed: 'LLM 插件已停用或重载，这次请求没有发出',
  pluginStopped: 'LLM 插件已停用或重载，这次请求中途停下',
  unreachable: 'LLM 连不上服务：检查 baseUrl 与网络，详情见日志',
  connectionLost: 'LLM 与模型服务的连接中途断开，详情见日志',
  notJson: 'LLM 应答不是 JSON ({status})；详情见日志',
  discoveryNotJson: '响应不是 JSON: {excerpt}',
  discoveryNotList: '响应不是模型列表（需要 data 数组，每项带字符串 id）：{excerpt}',
  discoveryFailed: '模型发现失败 {url}: {error}',
  emptyChoices: 'LLM 返回了空的 choices',
  emptyBody: 'LLM API 返回了空的响应体，无法进行流式读取',
  imagesUnavailable: '图片全部获取失败（共 {count} 张），拒绝降级为纯文本请求',
  apiKeyRequired: '使用 OpenAI 官方 API 时必填',
  customModelsRequired: '关闭 discoverModels 时必填',
  noModelsDiscoveryFailed:
    '取不到模型列表，没有可注册的模型：检查 apiKey、baseUrl 与网络后重载本插件，或在 customModels 里写明要用的模型。原因：{error}',
  noModels: '已连接 {baseUrl}，但未发现任何可用模型；可在 customModels 里写明要用的模型',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({ ns: '@aalis/plugin-llm-openai', language: 'zh-CN', source: SOURCE, locales: { en } });
